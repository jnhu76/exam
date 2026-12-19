/**
 * Database timeout-budget contract (#1109) — real-PostgreSQL owners for the
 * four unbounded-hang families and pure-unit owners for the operational
 * failure recognizer.
 *
 * postgres.js 3.4.9 has NO query/queue timeout option (v3 removed them) and
 * its `closed()` handler silently reconnects forever on a code-less close
 * during the initial connect, so pause-frozen sockets, accept+FIN dead
 * services and exhausted pool queues all hang queries indefinitely. The
 * budget mechanism under test is the client-side query deadline enforced at
 * the `createPostgresDatabase` boundary (`queryDeadlineMs`), the driver-level
 * `connect_timeout` (`connectTimeoutMs`) and the server-side session
 * `statement_timeout` startup parameter (`statementTimeoutMs`). All three are
 * opt-in options: undefined preserves driver as-built behavior (the test
 * harness and bootstrap scripts keep their current semantics; the production
 * API wiring passes bounded values from runtime config).
 *
 * Fault injections:
 *   - pause proxy: in-process TCP proxy that freezes byte flow after a
 *     healthy baseline (simulates `docker compose pause db`)
 *   - accept+FIN: a listener that closes every connection immediately
 *     (code-less close → driver's infinite initial-connect reconnect)
 *   - pool exhaustion: the pool's only connection is parked in pg_sleep
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import net from "node:net";
import { sql as drizzleSql } from "drizzle-orm";
import { createDatabase, type DatabaseConnection } from "./database.js";
import {
  DatabaseQueryDeadlineError,
  isDatabaseOperationalFailure,
} from "./postgresBudget.js";
import { startTcpPauseProxy } from "./testHelpers/tcpPauseProxy.js";
import { getIsolatedTestDb } from "./testDb.js";
import { isTestDbIsolationEnabled } from "./testIsolation.js";

/** Small deadline budgets keep the fault tests sub-second. */
const BUDGET_MS = 400;
const BUDGET_SLACK_MS = 300;

describe("createPostgresDatabase timeout budget (real PostgreSQL)", () => {
  let iso: Awaited<ReturnType<typeof getIsolatedTestDb>>;

  beforeAll(async () => {
    iso = await getIsolatedTestDb("dbbudget");
  }, 120_000);

  afterAll(async () => {
    await iso.cleanup();
  }, 60_000);

  it("maps connectTimeoutMs to the driver's seconds-based connect_timeout", async () => {
    const conn = await createDatabase(iso.databaseUrl!, undefined, {
      connectTimeoutMs: 5000,
    });
    try {
      expect(conn.sql.options.connect_timeout).toBe(5);
    } finally {
      await conn.sql.end({ timeout: 1 }).catch(() => {});
    }
  }, 30_000);

  it("maps statementTimeoutMs to the session startup parameter (ms string)", async () => {
    const conn = await createDatabase(iso.databaseUrl!, undefined, {
      statementTimeoutMs: 500,
    });
    try {
      expect(conn.sql.options.connection.statement_timeout).toBe("500");
    } finally {
      await conn.sql.end({ timeout: 1 }).catch(() => {});
    }
  }, 30_000);

  it("omits the statement_timeout startup parameter when statementTimeoutMs is 0", async () => {
    const conn = await createDatabase(iso.databaseUrl!, undefined, {
      statementTimeoutMs: 0,
    });
    try {
      expect(conn.sql.options.connection.statement_timeout).toBeUndefined();
    } finally {
      await conn.sql.end({ timeout: 1 }).catch(() => {});
    }
  }, 30_000);

  it("enforces the query deadline on a pause-frozen connection (pause family)", async () => {
    const u = new URL(iso.databaseUrl!);
    const proxy = startTcpPauseProxy(u.hostname, Number(u.port || 5432));
    const port = await proxy.listen();
    const conn = await createDatabase(
      iso.databaseUrl!.replace(`@${u.host}`, `@127.0.0.1:${port}`),
      undefined,
      { queryDeadlineMs: BUDGET_MS },
    );
    try {
      // Baseline through the flowing proxy proves the deadline is not what
      // answers healthy traffic.
      const healthy = await conn.sql`SELECT 1 AS ok`;
      expect(healthy.length).toBe(1);
      proxy.freeze();
      const t0 = Date.now();
      await expect(conn.sql`SELECT pg_sleep(5)`).rejects.toBeInstanceOf(
        DatabaseQueryDeadlineError,
      );
      const elapsed = Date.now() - t0;
      expect(elapsed).toBeGreaterThanOrEqual(BUDGET_MS - 50);
      expect(elapsed).toBeLessThan(BUDGET_MS + BUDGET_SLACK_MS);
    } finally {
      proxy.resume();
      await conn.sql.end({ timeout: 1 }).catch(() => {});
      proxy.close();
    }
  }, 30_000);

  it("enforces the query deadline against the driver's infinite initial-connect reconnect (accept+FIN family)", async () => {
    // A code-less close during the initial connect makes the driver reconnect
    // forever without surfacing any error to the waiting query; only the
    // client-side deadline can bound this family.
    const greeter = net.createServer((socket) => socket.end());
    await new Promise<void>((resolve) =>
      greeter.listen(0, "127.0.0.1", resolve),
    );
    const address = greeter.address();
    if (address === null || typeof address === "string") {
      throw new Error("accept+FIN server did not bind");
    }
    const conn = await createDatabase(
      `postgresql://exam:exam@127.0.0.1:${address.port}/exam_test`,
      undefined,
      { queryDeadlineMs: BUDGET_MS },
    );
    try {
      const t0 = Date.now();
      await expect(conn.sql`SELECT 1`).rejects.toBeInstanceOf(
        DatabaseQueryDeadlineError,
      );
      const elapsed = Date.now() - t0;
      expect(elapsed).toBeGreaterThanOrEqual(BUDGET_MS - 50);
      expect(elapsed).toBeLessThan(BUDGET_MS + BUDGET_SLACK_MS);
    } finally {
      await conn.sql.end({ timeout: 1 }).catch(() => {});
      greeter.close();
    }
  }, 30_000);

  it("enforces the query deadline against an exhausted pool queue (pool family)", async () => {
    const conn = await createDatabase(iso.databaseUrl!, undefined, {
      max: 1,
      queryDeadlineMs: BUDGET_MS,
    });
    try {
      // Warm the pool, then take its ONLY connection out of circulation via
      // reserve() — a deadline-UNBOUNDED passthrough — so the victim query
      // queues indefinitely with no competing timer (deterministic).
      await conn.sql`SELECT 1`;
      const reserved = await conn.sql.reserve();
      try {
        const t0 = Date.now();
        await expect(conn.sql`SELECT 1`).rejects.toBeInstanceOf(
          DatabaseQueryDeadlineError,
        );
        const elapsed = Date.now() - t0;
        expect(elapsed).toBeGreaterThanOrEqual(BUDGET_MS - 50);
        expect(elapsed).toBeLessThan(BUDGET_MS + BUDGET_SLACK_MS);
      } finally {
        reserved.release();
      }
    } finally {
      await conn.sql.end({ timeout: 1 }).catch(() => {});
    }
  }, 30_000);

  it("bounds statements inside a transaction callback (begin family)", async () => {
    const conn = await createDatabase(iso.databaseUrl!, undefined, {
      queryDeadlineMs: BUDGET_MS,
    });
    try {
      const t0 = Date.now();
      await expect(
        conn.db.transaction(async (tx) => {
          await tx.execute(drizzleSql`SELECT pg_sleep(5)`);
        }),
      ).rejects.toBeInstanceOf(DatabaseQueryDeadlineError);
      const elapsed = Date.now() - t0;
      expect(elapsed).toBeLessThan(BUDGET_MS + BUDGET_SLACK_MS);
    } finally {
      await conn.sql.end({ timeout: 1 }).catch(() => {});
    }
  }, 30_000);

  it("applies statement_timeout server-side (statement family → SQLSTATE 57014)", async () => {
    const conn = await createDatabase(iso.databaseUrl!, undefined, {
      statementTimeoutMs: 500,
    });
    try {
      const t0 = Date.now();
      await expect(conn.sql`SELECT pg_sleep(2)`).rejects.toMatchObject({
        code: "57014",
      });
      const elapsed = Date.now() - t0;
      expect(elapsed).toBeGreaterThanOrEqual(400);
      expect(elapsed).toBeLessThan(1500);
    } finally {
      await conn.sql.end({ timeout: 1 }).catch(() => {});
    }
  }, 30_000);

  it("keeps healthy traffic and value composition intact under the deadline wrapper", async () => {
    const conn = await createDatabase(iso.databaseUrl!, undefined, {
      queryDeadlineMs: BUDGET_MS,
    });
    try {
      // Drizzle path (session → client.unsafe(...)) resolves without a
      // deadline error; the result shape is drizzle's contract (covered by
      // every repository test) — this asserts only delivery.
      await conn.db.execute(drizzleSql`SELECT 1 + 1 AS two`);
      // Driver values() path through the wrapper.
      const raw = await conn.sql`SELECT 2 + 2 AS four`.values();
      expect(raw.length).toBe(1);
      // Embedded fragment composition stays lazy and correct.
      const fragment = conn.sql`2 + 3`;
      const composed = await conn.sql`SELECT ${fragment} AS five`;
      expect(composed[0]!.five).toBe(5);
    } finally {
      await conn.sql.end({ timeout: 1 }).catch(() => {});
    }
  }, 30_000);

  it("passes fragment-helper calls through raw — only tagged-template dispatches ride the deadline", async () => {
    const conn = await createDatabase(iso.databaseUrl!, undefined, {
      queryDeadlineMs: BUDGET_MS,
    });
    try {
      // postgres.js turns every non-template facade call into a fragment
      // helper: a bare string becomes an Identifier, anything else a
      // Builder. Every fragment class natively extends the driver's
      // NotTagged guard, so `then` exists RAW too — the distinguishing
      // behavior is that the RAW guard fires SYNCHRONOUSLY on the then()
      // call, while a wrapped fragment would swallow it into a fabricated
      // deadline promise (and arm a timer on a non-query).
      const facade = conn.sql as unknown as {
        (fragment: string): { then: (a: unknown, b: unknown) => void };
        (value: unknown): { then: (a: unknown, b: unknown) => void };
      };
      const identifier = facade("some_column");
      expect(() =>
        identifier.then(
          () => {},
          () => {},
        ),
      ).toThrow("Query not called as a tagged template literal");
      const builder = facade({ a: 1 });
      expect(() =>
        builder.then(
          () => {},
          () => {},
        ),
      ).toThrow("Query not called as a tagged template literal");
      // A mistyped `null` call must reach the driver's own Builder
      // handling — the wrapper's tagged detection may never throw a
      // TypeError of its own (typeof null === "object").
      const nullShaped = facade(null);
      expect(() =>
        nullShaped.then(
          () => {},
          () => {},
        ),
      ).toThrow("Query not called as a tagged template literal");
    } finally {
      await conn.sql.end({ timeout: 1 }).catch(() => {});
    }
  }, 30_000);

  it("keeps the driver's builder chains functional under the wrapper (values/readable/forEach/cursor)", async () => {
    const conn = await createDatabase(iso.databaseUrl!, undefined, {
      queryDeadlineMs: BUDGET_MS,
    });
    try {
      const viaValues = await conn.sql`SELECT 1 AS one`.values();
      expect(viaValues.length).toBe(1);
      // postgres.js 3.4.9 removed the stream API (`.stream()` throws
      // "renamed to .forEach"; the `streaming` flag is never read), so
      // readable()/writable() are simple-mode query aliases: they await
      // rows like any query and must stay deadline-bounded like one.
      const viaReadable = await conn.sql`SELECT 2 AS two`.readable();
      expect((viaReadable as unknown as unknown[]).length).toBe(1);
      let seen = 0;
      await conn.sql`SELECT v FROM generate_series(1, 3) AS v`.forEach(() => {
        seen += 1;
      });
      expect(seen).toBe(3);
      // The bare cursor()'s async-iterator object is NOT a query await: it
      // must pass through raw (no fabricated thenable) and iterate natively.
      const iter = conn.sql`SELECT v FROM generate_series(1, 3) AS v`.cursor();
      expect(typeof (iter as { then?: unknown }).then).toBe("undefined");
      const viaCursor: unknown[] = [];
      for await (const row of iter) {
        viaCursor.push(row);
      }
      expect(viaCursor.length).toBe(3);
    } finally {
      await conn.sql.end({ timeout: 1 }).catch(() => {});
    }
  }, 30_000);

  it("arms exactly ONE deadline race per query across every handler chain", async () => {
    const conn = await createDatabase(iso.databaseUrl!, undefined, {
      queryDeadlineMs: BUDGET_MS,
    });
    try {
      // A warm pool keeps the fake-timer window free of connect-path noise.
      await conn.sql`SELECT 1`;
      const q = conn.sql`SELECT 1 AS one`;
      let viaThen!: PromiseLike<unknown>;
      let viaCatch!: PromiseLike<unknown>;
      // Fake ONLY setTimeout/clearTimeout: the deadline race arms real
      // timer objects to count, while the driver's socket I/O (and every
      // other scheduling primitive it uses) keeps running so the query
      // settles normally under the fake window.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const before = vi.getTimerCount();
        // Feature detection (property access) neither submits nor arms.
        expect(typeof (q as { then?: unknown }).then).toBe("function");
        expect(vi.getTimerCount()).toBe(before);
        viaThen = q.then((rows) => rows);
        expect(vi.getTimerCount()).toBe(before + 1);
        // Every further handler chain on the SAME query must reuse the
        // single race — one query, one deadline timer, never one per
        // then/catch/finally call.
        viaCatch = q.catch(() => null);
        expect(vi.getTimerCount()).toBe(before + 1);
      } finally {
        vi.useRealTimers();
      }
      // The shared race delivers to every chain.
      const [rows, fallback] = await Promise.all([viaThen, viaCatch]);
      expect((rows as unknown[]).length).toBe(1);
      expect(fallback).toBeDefined();
    } finally {
      await conn.sql.end({ timeout: 1 }).catch(() => {});
    }
  }, 30_000);

  it("preserves driver as-built behavior when no budget option is set", async () => {
    const conn = await createDatabase(iso.databaseUrl!);
    try {
      expect(conn.sql.options.connection.statement_timeout).toBeUndefined();
      // A sub-second query resolves normally with no deadline configured.
      const rows = await conn.sql`SELECT pg_sleep(0.2)`;
      expect(rows.length).toBe(1);
    } finally {
      await conn.sql.end({ timeout: 1 }).catch(() => {});
    }
  }, 30_000);

  // Schema-dropping needs per-file schema isolation (the cleanup drops the
  // WHOLE schema); in worker-database mode a dropped table would poison the
  // shared slot, so the case skips there (the fake-object recognizer tests
  // above own the classification logic in both modes).
  it.skipIf(!isTestDbIsolationEnabled())(
    "classifies a REAL PostgreSQL 42P01 (undefined_table) as an operational failure",
    async () => {
      const iso42 = await getIsolatedTestDb("dbbudget42p01");
      try {
        await iso42.db.execute(
          drizzleSql`DROP TABLE IF EXISTS user_role_assignments`,
        );
        let realError: unknown;
        await iso42.db
          .execute(drizzleSql`SELECT * FROM user_role_assignments`)
          .catch((err: unknown) => {
            realError = err;
          });
        expect(realError).toBeDefined();
        // Drizzle wraps the driver error; the SQLSTATE rides the cause chain.
        expect(realError).toMatchObject({ cause: { code: "42P01" } });
        expect(isDatabaseOperationalFailure(realError)).toBe(true);
      } finally {
        await iso42.cleanup();
      }
    },
    60_000,
  );
});

describe("isDatabaseOperationalFailure — DB operational failure recognizer", () => {
  class FakeDrizzleQueryError extends Error {
    constructor(cause: unknown) {
      super("Failed query: [redacted]");
      this.name = "DrizzleQueryError";
      this.cause = cause;
    }
  }

  it("recognizes the query deadline error", () => {
    expect(
      isDatabaseOperationalFailure(new DatabaseQueryDeadlineError(1000)),
    ).toBe(true);
  });

  it("recognizes OS connection-refused/reset codes", () => {
    const refused = Object.assign(new Error("connect ECONNREFUSED"), {
      code: "ECONNREFUSED",
    });
    expect(isDatabaseOperationalFailure(refused)).toBe(true);
    const reset = Object.assign(new Error("read ECONNRESET"), {
      code: "ECONNRESET",
    });
    expect(isDatabaseOperationalFailure(reset)).toBe(true);
  });

  it("recognizes driver connection error codes (CONNECTION_CLOSED / CONNECT_TIMEOUT / CONNECTION_DESTROYED)", () => {
    const closed = Object.assign(new Error("write CONNECTION_CLOSED"), {
      code: "CONNECTION_CLOSED",
    });
    expect(isDatabaseOperationalFailure(closed)).toBe(true);
    const timeout = Object.assign(new Error("write CONNECT_TIMEOUT"), {
      code: "CONNECT_TIMEOUT",
    });
    expect(isDatabaseOperationalFailure(timeout)).toBe(true);
    // The driver emits CONNECTION_DESTROYED when the pool is destroyed
    // (sql.end()/terminate) with queries still in flight — the dependency
    // is gone at runtime, never a domain signal.
    const destroyed = Object.assign(new Error("CONNECTION_DESTROYED"), {
      code: "CONNECTION_DESTROYED",
    });
    expect(isDatabaseOperationalFailure(destroyed)).toBe(true);
  });

  it("recognizes operational SQLSTATEs through a DrizzleQueryError cause chain", () => {
    const cases = ["57014", "08006", "53300", "42P01", "57P03"] as const;
    for (const code of cases) {
      const pgErr = Object.assign(new Error("server error"), { code });
      const wrapped = new FakeDrizzleQueryError(pgErr);
      expect(isDatabaseOperationalFailure(wrapped)).toBe(true);
    }
  });

  it("recognizes the whole 08xxx connection-exception class and 57xxx operator-intervention class", () => {
    for (const code of ["08000", "08001", "08003", "08006", "57014", "57P01"]) {
      const pgErr = Object.assign(new Error("server error"), { code });
      expect(isDatabaseOperationalFailure(pgErr)).toBe(true);
    }
  });

  it("does not treat conflict/retryable integrity SQLSTATEs as operational", () => {
    for (const code of ["23505", "40001", "40P01", "23503", "23514"]) {
      const pgErr = Object.assign(new Error("constraint"), { code });
      expect(isDatabaseOperationalFailure(pgErr)).toBe(false);
    }
  });

  it("does not treat non-DB errors as operational", () => {
    expect(isDatabaseOperationalFailure(undefined)).toBe(false);
    expect(isDatabaseOperationalFailure(null)).toBe(false);
    expect(isDatabaseOperationalFailure("boom")).toBe(false);
    expect(isDatabaseOperationalFailure(new Error("plain bug"))).toBe(false);
    expect(isDatabaseOperationalFailure(new TypeError("not an object"))).toBe(
      false,
    );
    const zodish = Object.assign(new Error("validation"), {
      name: "ZodError",
      code: "custom",
    });
    expect(isDatabaseOperationalFailure(zodish)).toBe(false);
  });

  it("is cycle-safe against circular cause chains", () => {
    const a: Error & { cause?: unknown } = new Error("a");
    const b: Error & { cause?: unknown } = new Error("b");
    a.cause = b;
    b.cause = a;
    expect(isDatabaseOperationalFailure(a)).toBe(false);
  });
});
