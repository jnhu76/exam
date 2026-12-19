import postgres from "postgres";

/**
 * Database timeout budget (#1109) — the bounded-failure contract for every
 * query dispatched through a {@link createPostgresDatabase} connection.
 *
 * postgres.js 3.4.9 removed the v2 `query_timeout`/`queue_timeout` options
 * and its `closed()` handler silently reconnects forever on a code-less
 * close during the initial connect. Four failure families therefore hang
 * queries indefinitely with no driver-level knob:
 *
 *   1. connect refusal with transient coding (proxy/overlay topologies
 *      retry with growing backoff — minutes-scale worst case)
 *   2. code-less closes during the initial connect (accept+FIN: infinite
 *      silent reconnect, no error ever reaches the waiting query)
 *   3. frozen servers (pause): sockets stay open, no bytes flow, the
 *      server cannot even receive a cancel
 *   4. pool exhaustion: dispatch queues behind occupied connections forever
 *
 * The single mechanism that deterministically bounds ALL four families is
 * the client-side query deadline below: every QUERY AWAIT of the driver
 * facade — a query's `then`/`catch`/`finally` (ONE race per query, shared
 * by every handler chain), the builder chains that return the pending
 * query (`simple`/`describe`/`raw`/`values`/`execute`/`forEach`/
 * `readable`/`writable` — 3.4.9 removed the stream API, so readable and
 * writable are simple-mode query aliases — and the callback `cursor`),
 * `unsafe`, `file`, and `begin` (the WHOLE transaction callback body
 * rides ONE deadline, so an unbounded body cannot reopen the hang
 * families inside `begin`) — races the dispatch against
 * {@link DatabaseQueryDeadlineError}. Everything that is NOT a query
 * await passes through RAW: fragment-helper calls (`sql(value)` →
 * Identifier/Builder, which keep the driver's throwing not-tagged guard),
 * the bare `cursor()` async iterator, and `forEach` row callbacks (they
 * run as rows arrive on the real query, before any await); no production
 * query path uses them (Drizzle dispatches via tagged templates,
 * `unsafe` and `begin` only).
 *
 * Accepted residuals of the deadline: the driver-side dispatch keeps
 * running after the caller was released — an orphaned statement is reaped
 * by the `statement_timeout` startup parameter once the server is
 * reachable (a paused server reaps nothing until it resumes), and a
 * TRANSACTION may still COMMIT server-side after its caller saw the
 * deadline rejection (auth-touchpoint transactions are CAS-idempotent, so
 * a retry converges). A healthy multi-statement transaction whose total
 * wall time exceeds the budget is rejected — retryable, and the
 * fail-safe side: bounding only the acquisition would leave the body
 * unbounded.
 */

/**
 * Rejects every deadline-bounded await with this error (#1109). The message
 * is authored in-repo (no driver text, no SQL) and the class identity is the
 * classification key for failure mapping upstream — never match on message.
 */
export class DatabaseQueryDeadlineError extends Error {
  /** The deadline that fired, in milliseconds. */
  readonly deadlineMs: number;

  constructor(deadlineMs: number) {
    super(`Database query deadline exceeded (${deadlineMs}ms)`);
    this.name = "DatabaseQueryDeadlineError";
    this.deadlineMs = deadlineMs;
  }
}

/**
 * PostgreSQL SQLSTATE classes and driver/OS codes that mean "the database
 * dependency is unavailable or broken at runtime" — the operational outage
 * family. Anything else (constraint conflicts 23505/40001/40P01, data
 * integrity 23503, validation 22xxx/42-except-42P01) is domain semantics
 * or a defect, never a dependency outage.
 */
const OPERATIONAL_SQLSTATE_CLASSES: readonly RegExp[] = [
  // 08xxx connection_exception (connection_does_not_exist, unable_to_connect...)
  /^08/,
  // 57xxx operator_intervention (query_canceled/57014, admin_shutdown/57P01,
  // crash_shutdown/57P02, cannot_connect_now/57P03)
  /^57/,
];

const OPERATIONAL_SQLSTATE_CODES: ReadonlySet<string> = new Set([
  // Resource-exhaustion family: too_many_connections, configuration_limit,
  // disk_full (these surface during outage spikes, not as domain outcomes).
  "53000",
  "53100",
  "53200",
  "53300",
  "53400",
  // A missing relation at runtime means the deployed schema is broken or the
  // storage backing the dependency is damaged — dependency-unavailable, not
  // a client error (#1109 failure matrix, 42P01 loader row).
  "42P01",
]);

/** OS-level socket failure codes a TCP connect/read/write can surface. */
const OS_SOCKET_ERROR_CODES: ReadonlySet<string> = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "EPIPE",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
]);

/** postgres.js connection-layer error codes (Errors.connection). */
const DRIVER_CONNECTION_ERROR_CODES: ReadonlySet<string> = new Set([
  "CONNECTION_CLOSED",
  "CONNECT_TIMEOUT",
  // Emitted when the pool is destroyed (sql.end()/terminate) with queries
  // still in flight — the dependency is gone at runtime; a client-side
  // lifecycle kill is never a domain signal.
  "CONNECTION_DESTROYED",
]);

const MAX_CAUSE_DEPTH = 10;

/**
 * Recognizes a database operational failure (#1109 classification authority
 * for the auth boundary). Structured codes only — never message text (same
 * discipline as the API error handler's D0.6 invariant). Walks `cause`
 * chains (Drizzle wraps driver errors) cycle- and depth-safe.
 */
export function isDatabaseOperationalFailure(err: unknown): boolean {
  let current: unknown = err;
  const visited = new Set<unknown>();
  let depth = 0;
  while (current && typeof current === "object" && !visited.has(current)) {
    visited.add(current);
    if (current instanceof DatabaseQueryDeadlineError) return true;
    const candidate = current as { code?: unknown; cause?: unknown };
    if (typeof candidate.code === "string") {
      const code = candidate.code;
      if (
        OS_SOCKET_ERROR_CODES.has(code) ||
        DRIVER_CONNECTION_ERROR_CODES.has(code) ||
        OPERATIONAL_SQLSTATE_CODES.has(code) ||
        OPERATIONAL_SQLSTATE_CLASSES.some((re) => re.test(code))
      ) {
        return true;
      }
    }
    if (depth++ >= MAX_CAUSE_DEPTH) return false;
    current = candidate.cause;
  }
  return false;
}

/**
 * Bounds a query's await against the deadline. The race clears its timer the
 * moment the query settles; an unref'd timer never holds the process open.
 * When the deadline wins, the underlying query keeps running driver-side
 * (accepted residual — `statement_timeout` reaps it once the server is
 * reachable again).
 */
function raceWithDeadline<T>(
  query: Promise<T>,
  deadlineMs: number,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new DatabaseQueryDeadlineError(deadlineMs)),
      deadlineMs,
    );
    // A deadline firing is never a reason to keep the event loop alive.
    timer.unref?.();
  });
  const raced = Promise.race([query, deadline]).finally(() => {
    if (timer) clearTimeout(timer);
  });
  // INVARIANT: a deadline rejection is always "handled". Subscribers that
  // await the raced result still receive it; a race whose result was
  // dropped by its creator (fire-and-forget background work — audit drains,
  // scanners — racing a frozen DB) must not escalate into an unhandled
  // rejection. Before the deadline existed such work simply hung forever,
  // so the rejection surface is new, not a regression of the work itself.
  raced.catch(() => undefined);
  return raced;
}

/**
 * Whether a postgres.js call result is a query await (the
 * `Query extends Promise` dispatch object) — the only shape the deadline
 * wrapper accepts. Fragment helpers are excluded BY CONSTRUCTION:
 * Identifier/Parameter/Builder natively extend the driver's throwing
 * NotTagged guard, so their `then` is a guard, never an await.
 */
function isThenable(value: unknown): value is object {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

/**
 * Wraps a pending postgres.js query (the `Query extends Promise` dispatch
 * object) so that every AWAIT races the deadline while the object stays
 * composition-safe: builder accessors (`values`, `raw`, `simple`,
 * `describe`, `execute`, `forEach`, the simple-mode `readable`/`writable`
 * aliases, callback `cursor`) re-wrap their query result, everything else
 * passes through with functions bound to the real query, and nothing is
 * submitted until the caller awaits (postgres.js submits lazily on `then`
 * — eager submission would reorder statements and pool acquisition, see
 * #550's instrumentation note). `cancel` stays a passthrough of the real
 * query.
 */
function withQueryDeadline<T extends object>(query: T, deadlineMs: number): T {
  // Builder methods that return the pending query itself (thenable chains
  // to await). `readable`/`writable` stay here on purpose: postgres.js
  // 3.4.9 removed the stream API (`.stream()` throws "renamed to
  // .forEach"; the `streaming` flag is never read), so they are simple-mode
  // query aliases whose await must be bounded like any query. The bare
  // `cursor()` (async-iterator form) is absent on purpose — it is not a
  // query await, and its iterator object must pass through untouched.
  const CHAINED_BUILDERS = new Set([
    "simple",
    "describe",
    "readable",
    "writable",
    "raw",
    "values",
    "execute",
    "forEach",
    "cursor",
  ]);
  // INVARIANT: ONE deadline race per wrapped query. Every handler chain
  // (await + explicit `.catch`, Promise combinators, multiple `.then`
  // calls) shares the single lazily-created race — never a timer per
  // then/catch/finally call.
  let raced: Promise<unknown> | undefined;
  return new Proxy(query, {
    get(target, prop) {
      if (prop === "then" || prop === "catch" || prop === "finally") {
        // INVARIANT: the deadline race starts when the handler is CALLED
        // (i.e. the caller actually awaits), never at property ACCESS —
        // feature-detection reads (`typeof q.then === "function"`) must not
        // submit the lazy query or arm a timer (see #550's eager-submission
        // note). The RACE subscribes on the raw query (its own then() submits
        // it), and the caller's callbacks ride the raced plain Promise —
        // applying the query's overridden then to a foreign receiver would
        // break its `this.handle()` submission contract.
        return (...args: unknown[]) => {
          raced ??= raceWithDeadline(
            target as unknown as Promise<unknown>,
            deadlineMs,
          );
          const method = Reflect.get(raced, prop) as (
            ...args: unknown[]
          ) => unknown;
          return method.apply(raced, args);
        };
      }
      if (typeof prop === "string" && CHAINED_BUILDERS.has(prop)) {
        const method = Reflect.get(target, prop);
        if (typeof method === "function") {
          return (...args: unknown[]) => {
            const result = method.apply(target, args);
            // Only the query-shaped result rides the deadline: the
            // callback-cursor form returns the pending query (thenable),
            // while the bare cursor() returns a plain iterator object —
            // wrapping a non-query would fabricate a thenable.
            return isThenable(result)
              ? withQueryDeadline(result, deadlineMs)
              : result;
          };
        }
      }
      const value = Reflect.get(target, prop);
      // Functions pass through bound to the real query: postgres.js
      // members write instance state (`cancel`, `cursor`, `forEach` set
      // fields on `this`), so bare extractions (`const { cancel } = q`)
      // and method calls must never smuggle the Proxy in as `this`.
      return typeof value === "function"
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}

/** Deadline-bounded members of the driver facade. */
const DEADLINE_BOUND_MEMBERS = new Set(["unsafe", "file"]);

/**
 * Wraps the driver facade so every query dispatch and transaction entry is
 * deadline-bounded. Transaction callbacks receive a deadline-bounded client
 * too (the reserved connection inside `begin` would otherwise be an
 * unbounded hole), and the `begin` promise itself is bounded — pool-queue
 * waits before the callback runs are part of the same budget. Everything
 * else (`end`, `reserve`, `listen`, `options`, ...) is a passthrough, and
 * later monkeypatching of a wrapped member (e.g. capacity-research
 * instrumentation) is picked up because members are resolved dynamically
 * per call.
 */
export function withSqlDeadline(
  sql: postgres.Sql,
  deadlineMs: number,
): postgres.Sql {
  return new Proxy(sql, {
    apply(target, thisArg, args) {
      const result = Reflect.apply(
        target as unknown as (...args: unknown[]) => unknown,
        thisArg,
        args,
      );
      // Only tagged-template calls dispatch queries. postgres.js turns
      // every other call shape into a fragment helper — a bare string
      // becomes an Identifier, anything else a Builder (whose only
      // thenable members are the driver's throwing not-tagged guard).
      // Wrapping those would fabricate a thenable that disarms the guard
      // and arms a deadline timer on a non-query; fragments pass through
      // RAW and stay embeddable as composition values.
      const [strings] = args as [{ raw?: unknown }?];
      // `Array.isArray(strings?.raw)` — not `typeof strings === "object"`
      // alone — so a mistyped `sql(null)` reaches the driver's own Builder
      // handling instead of a TypeError here (typeof null === "object").
      const tagged = Array.isArray(strings?.raw);
      return (
        tagged ? withQueryDeadline(result as object, deadlineMs) : result
      ) as postgres.PendingQuery<postgres.MaybeRow[]>;
    },
    get(target, prop) {
      if (prop === "begin") {
        // The callback body rides ONE deadline (pool wait + connect + every
        // statement in it) — see the module doclet for the residual and the
        // fail-safe rationale.
        const begin = Reflect.get(target, prop) as (
          ...args: unknown[]
        ) => Promise<unknown>;
        return (...args: unknown[]) => {
          const fnIndex = args.findIndex((a) => typeof a === "function");
          if (fnIndex === -1) {
            return raceWithDeadline(begin.apply(target, args), deadlineMs);
          }
          const callback = args[fnIndex] as (tx: postgres.Sql) => unknown;
          const boundedArgs = [...args];
          boundedArgs[fnIndex] = (tx: postgres.Sql) =>
            callback(withSqlDeadline(tx, deadlineMs));
          return raceWithDeadline(begin.apply(target, boundedArgs), deadlineMs);
        };
      }
      if (typeof prop === "string" && DEADLINE_BOUND_MEMBERS.has(prop)) {
        const method = Reflect.get(target, prop);
        if (typeof method === "function") {
          return (...args: unknown[]) =>
            withQueryDeadline(method.apply(target, args) as object, deadlineMs);
        }
      }
      return Reflect.get(target, prop);
    },
  }) as postgres.Sql;
}
