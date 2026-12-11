import { sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type {
  AttemptTimingPolicySnapshot,
  Permission,
  Role,
} from "@exam/domain";
import type { schema } from "./schema/pg.js";

/** Drizzle database type bound to the application schema. */
export type Database = PostgresJsDatabase<typeof schema>;

declare const transactionDatabaseBrand: unique symbol;

/**
 * Database handle proven to belong to the active transaction callback.
 * Only {@link executeInTransaction} creates this branded view.
 */
export type TransactionDatabase = Database & {
  readonly [transactionDatabaseBrand]: true;
};

/**
 * Minimal context for repository and audit operations scoped to one
 * organization (ADR-030 D9.3).
 *
 * `auditActorId` is ALREADY projected at the authentication boundary:
 * `users.id` (or a closed synthetic system id) for account/system actions,
 * `candidate:<candidateId>` for roster credential actions. Readers never
 * infer a principal kind from the context, so no repository needs a
 * `candidate_session` discriminant.
 *
 * The field is optional in the TYPE so an account `RequestContext` (which
 * carries the same projection as its non-empty `actorId`) remains assignable
 * to repository parameters; every roster producer supplies it explicitly and
 * the single audit projection (`resolveAuditActor`) falls back to `actorId`
 * only for account contexts. It never resolves to an empty id.
 */
export interface TenantContext {
  organizationId: string;
  auditActorId?: string;
  targetOrganizationId?: string;
}

/** Context for repository operations at the platform level (cross-tenant). */
export interface PlatformContext {
  actorId: string;
  role: Role;
  permissions: Permission[];
  targetOrganizationId?: string;
}

/** Context for authentication-related lookups that do not require tenant scoping. */
export interface AuthLookupContext {
  purpose: "auth_lookup";
}

/** Discriminated union of all valid repository contexts. */
export type RepoContext = TenantContext | PlatformContext | AuthLookupContext;

/** Type guard that narrows `ctx` to {@link TenantContext} when `organizationId` is present. */
export function isTenantContext(ctx: RepoContext): ctx is TenantContext {
  return (
    "organizationId" in ctx &&
    typeof (ctx as TenantContext).organizationId === "string"
  );
}

/** Type guard that narrows `ctx` to {@link PlatformContext} when no `organizationId` is present. */
export function isPlatformContext(ctx: RepoContext): ctx is PlatformContext {
  return !("organizationId" in ctx) && "actorId" in ctx;
}

/** Safely converts a value to a finite number, returning `fallback` if the result is not finite. */
export function pgNum(val: unknown, fallback = 0): number {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

/** Projects the four explicit attempt snapshot columns into the domain value. */
export function projectAttemptTimingPolicySnapshot(input: {
  interruptionPolicySnapshotVersion: number;
  interruptionTimePolicySnapshot:
    | "strict"
    | "bounded_grace"
    | "operator_incident";
  interruptionGracePerIncidentSecondsSnapshot: number | null;
  interruptionGracePerAttemptSecondsSnapshot: number | null;
}): AttemptTimingPolicySnapshot {
  return {
    schemaVersion: 1,
    policy: input.interruptionTimePolicySnapshot,
    perIncidentCapSeconds: input.interruptionGracePerIncidentSecondsSnapshot,
    perAttemptAggregateCapSeconds:
      input.interruptionGracePerAttemptSecondsSnapshot,
  };
}

/** PostgreSQL retryable error codes (transient concurrency failures only). */
const RETRYABLE_ERROR_CODES = new Set([
  "40001", // serialization_failure
  "40P01", // deadlock_detected
]);

/** Max retry attempts for retryable transaction failures. */
const MAX_RETRIES = 3;

/**
 * Minimal pino-compatible warn surface for transaction-retry observability.
 * Structural only — Fastify's root logger satisfies it, so `packages/db`
 * never depends on Fastify.
 *
 * INVARIANT (synchronous sink): `warn` MUST return synchronously and MUST
 * NOT return a thenable. The retry loop never awaits it, and this module
 * deliberately installs no `.catch` shim: an async adapter is an
 * out-of-contract wiring (possible unhandled rejection is the caller's
 * defect, not a supported mode — #1006 D4).
 *
 * INVARIANT (best-effort): a synchronous throw is swallowed at the single
 * emit point; observability failures never abort a retry, change its
 * backoff, or alter the transaction result.
 */
export interface TransactionRetryLogger {
  warn(obj: Record<string, unknown>, msg: string): void;
}

/**
 * Closed set of business operations allowed to attach retry correlation.
 * An operation is added only together with an approved observability
 * contract; the union is the whole vocabulary (currently answer save,
 * #1006). Deliberately not a free-form string: correlation must not become a
 * general-purpose operation registry.
 */
export type TransactionCorrelationOperation = "attempt.answer.save";

/**
 * Caller-supplied correlation for the `transaction retry` WARN (#1006).
 *
 * Closed shape — exactly these optional keys; unknown keys do not exist by
 * construction. Identity ownership stays with the CALLER: `packages/db`
 * neither mints ids nor reads ambient request state, so concurrent requests
 * can never share correlation. `requestId` must be the server-minted
 * `request.id` (ADR-025), `attemptId` the authorized business attempt and
 * `organizationId` the trusted server-side boundary.
 *
 * High-cardinality identities are log-line correlation fields only — never
 * metric labels, map keys or aggregation dimensions.
 */
export interface TransactionCorrelation {
  requestId?: string;
  attemptId?: string;
  organizationId?: string;
  operation?: TransactionCorrelationOperation;
}

/**
 * Options for {@link executeInTransaction}.
 *
 * `isolationLevel` replaces the former third POSITIONAL parameter with one
 * closed object shape, so there is exactly one way to configure a call and
 * a fourth bare parameter never becomes possible (#1006).
 */
export interface ExecuteInTransactionOptions {
  isolationLevel?: "read committed" | "repeatable read";
  /**
   * Bounded wait (milliseconds) for lock acquisitions inside this one
   * transaction, applied as a transaction-scoped `SET LOCAL lock_timeout`
   * before the callback's first statement. `undefined` (the default) keeps
   * PostgreSQL's unbounded lock wait — the semantics every existing caller
   * (e.g. the candidate submit/save paths) keeps by construction, because
   * the option is OPT-IN per call.
   *
   * PROTOCOL (#1071): on expiry PostgreSQL raises 55P03 (lock_not_available)
   * and the whole transaction aborts — 55P03 is deliberately NOT in
   * RETRYABLE_ERROR_CODES (a timed-out transaction must never be retried
   * inside the same executor pass; the caller's own unit-of-work error
   * handling owns the retry decision, e.g. the deadline scanner counts the
   * candidate as a per-candidate failure and the next tick retries it).
   *
   * `SET LOCAL` scope is exactly this transaction (reset at commit/rollback),
   * and it is re-applied on every retry pass, so pool sessions outside the
   * transaction are never affected.
   */
  lockTimeoutMs?: number;
  /**
   * Optional explicit correlation stamped on every retry WARN. Omit it when
   * the call site has no trusted identity: emits stay correlation-free
   * rather than fabricating one.
   */
  correlation?: TransactionCorrelation;
}

// Module-scoped so every executeInTransaction call site reports retries
// without per-call plumbing; the API process wires its Fastify logger once
// at db-plugin install. Silent by default so scripts and tests stay quiet.
// Correlation is NOT module state (#1006): it travels per call so concurrent
// requests never share ambient identity.
let transactionRetryLogger: TransactionRetryLogger | null = null;

/** Wires the process-wide retry logger (or `null` to silence). */
export function setTransactionRetryLogger(
  logger: TransactionRetryLogger | null,
): void {
  transactionRetryLogger = logger;
}

/**
 * True when the error — or any error in its `cause` chain, because Drizzle
 * wraps the underlying PostgreSQL error — carries the given PostgreSQL
 * error code (e.g. `23505` unique_violation). Uses a `visited` Set to guard
 * against circular `cause` references.
 */
export function hasPostgresErrorCode(err: unknown, code: string): boolean {
  let current: unknown = err;
  const visited = new Set<unknown>();
  while (current && !visited.has(current)) {
    visited.add(current);
    if (
      typeof current === "object" &&
      current !== null &&
      "code" in current &&
      (current as { code: unknown }).code === code
    ) {
      return true;
    }
    if (typeof current === "object" && current !== null && "cause" in current) {
      current = (current as { cause: unknown }).cause;
    } else {
      break;
    }
  }
  return false;
}

/**
 * Checks if an error represents a retryable transaction concurrency error.
 * Walks the error chain (Drizzle wraps the underlying Postgres error).
 */
function isRetryableError(err: unknown): boolean {
  return [...RETRYABLE_ERROR_CODES].some((code) =>
    hasPostgresErrorCode(err, code),
  );
}

/**
 * Executes the provided function inside a Drizzle database transaction
 * with automatic retry for concurrency failures.
 *
 * The transaction defaults to REPEATABLE READ isolation to ensure
 * consistent behavior across all environments regardless of database
 * defaults. Under REPEATABLE READ, concurrent transactions that modify
 * the same row trigger serialization_failure (40001) which is retried.
 *
 * Some callers (e.g., the attempt-start race) use READ COMMITTED because
 * REPEATABLE READ does not see rows INSERTed by a concurrent transaction
 * even after commit, which breaks the double-click idempotency pattern
 * (the second transaction must find the existing attempt). In READ COMMITTED,
 * each query sees the latest committed data, so `FOR UPDATE` on the attempt
 * table finds the row created by the concurrent transaction. The same
 * snapshot-freshness physics drives the admin exam transition executor
 * (H-08): its unresolved-attempt guard runs after the first-statement Exam
 * row lock WAIT, and only a READ COMMITTED statement observes attempts
 * committed by the transaction it waited on.
 *
 * Retries automatically when the transaction fails with:
 * - 40001: serialization_failure (REPEATABLE READ concurrent update)
 * - 40P01: deadlock_detected
 *
 * Note: unique_violation (23505) is NOT retried globally — most unique
 * violations are permanent conflicts (duplicate email, username, etc.)
 * and retrying them wastes resources.
 *
 * @param db - Database instance.
 * @param fn - Async function that receives a transactional `Database` handle.
 * @param options - Closed options object: `isolationLevel` (default
 *   "repeatable read"), optional `correlation` stamped on retry WARNs, and
 *   optional `lockTimeoutMs` bounding this transaction's lock waits (#1071).
 * @returns The value returned by `fn`.
 */
export async function executeInTransaction<T>(
  db: Database,
  fn: (tx: TransactionDatabase) => Promise<T>,
  options: ExecuteInTransactionOptions = {},
): Promise<T> {
  const {
    isolationLevel = "repeatable read",
    correlation,
    lockTimeoutMs,
  } = options;
  if (
    lockTimeoutMs !== undefined &&
    (!Number.isInteger(lockTimeoutMs) || lockTimeoutMs <= 0)
  ) {
    throw new TypeError(
      `lockTimeoutMs must be a positive integer number of milliseconds, got ${lockTimeoutMs}`,
    );
  }
  let lastError: unknown;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (attempt > 0) {
      // Exponential backoff: 20ms, 40ms, 80ms
      await new Promise((resolve) =>
        setTimeout(resolve, 20 * 2 ** (attempt - 1)),
      );
    }
    try {
      return await db.transaction(
        async (tx) => {
          if (lockTimeoutMs !== undefined) {
            // PROTOCOL: the FIRST statement of the transaction, so every
            // subsequent lock wait inside the callback is bounded. Utility
            // statements cannot take bind parameters; the value is a
            // validated integer interpolated into a quoted literal
            // (`3000ms` unquoted is a 42601 syntax error — the unit-suffixed
            // form must be a string literal), so this is injection-free.
            await tx.execute(
              sql.raw(`SET LOCAL lock_timeout = '${lockTimeoutMs}ms'`),
            );
          }
          return fn(tx as unknown as TransactionDatabase);
        },
        { isolationLevel },
      );
    } catch (err) {
      lastError = err;
      if (attempt === MAX_RETRIES || !isRetryableError(err)) {
        throw err;
      }
      // #800 PR-B: a request's retry attempts were previously invisible —
      // "retry exhausted" and "unique violation" both collapsed into
      // 409/500 with nothing to distinguish them. The SQLSTATE comes from
      // the same cause-chain walk the classification used; retry count,
      // backoff, isolation, and commit semantics are unchanged.
      try {
        transactionRetryLogger?.warn(
          {
            attempt: attempt + 1,
            sqlstate: [...RETRYABLE_ERROR_CODES].find((code) =>
              hasPostgresErrorCode(err, code),
            ),
            // Closed object; omitted entirely when the caller has no identity
            // so no ambient/fabricated correlation can ever appear.
            ...(correlation ? { correlation } : {}),
          },
          "transaction retry",
        );
      } catch {
        // OBSERVABILITY_MUST_NOT_AFFECT_RETRY (#1006 D4): a synchronous logger
        // failure must not abort the retry, alter the backoff, or change which
        // error finally escapes the loop.
      }
    }
  }

  throw lastError;
}
