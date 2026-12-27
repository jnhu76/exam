import postgres from "postgres";
import { resolveTestBranchUrl } from "./databaseUrl.js";
import {
  acquireTestInfraRunLease,
  withTestInfraLifecycleLock,
} from "./testInfraLock.js";
import {
  dropTestSchemaUnlocked,
  stripOptionsFromUrl,
} from "./testIsolation.js";

/**
 * Guarded destructive sweep of `test_*` schemas (#1119 T1 R3, TA-06/TA-07).
 *
 * This module is the SINGLE cleanup authority behind
 * `scripts/db/drop-test-schemas.sh`. The pre-R3 shape checked
 * `pg_stat_activity` and dropped inside one DO block — but a database
 * snapshot cannot exclude NEW users (a fresh `createTestSchema` from a
 * starting file-schema run would be visible to the sweep and dropped before
 * its owner ever connected), and the worker-database run lease — held on the
 * canonical `postgres` coordination database — was invisible to a
 * target-database backend count. Both interlaces are closed here by
 * composing the EXISTING coordination primitives, in the SAME lock order
 * the runner uses:
 *
 *   1. TEST_DATABASE_TARGET resolution (name-safety guard) — the target is
 *      always a `test`-named database; `DATABASE_URL` is never consulted.
 *   2. Connected-identity guard: `current_database()` must be an approved
 *      test identity (`exam_test` / `exam_test_w*`) — a mispointed
 *      operator/dev/E2E target refuses before anything destructive. The
 *      recon connection then CLOSES, so the later backend guard sees
 *      exactly the topology the production caller owns (its one drop
 *      connection; the guard excludes its own pid).
 *   3. RUN LEASE (try-lock, `acquireTestInfraRunLease`): the SAME key the
 *      API vitest globalSetup holds for the whole invocation. A live
 *      worker-database run → the sweep refuses IMMEDIATELY (even if the run
 *      currently holds no target-database connection); a sweep that gets
 *      the lease first → the runner's globalSetup fails fast before any
 *      worker or database state exists. The canonical conflict message is
 *      preserved inside a refusal (exit-2 semantics: nothing changed).
 *   4. LIFECYCLE LOCK (one critical section, `withTestInfraLifecycleLock`):
 *      serializes against every `CREATE/DROP SCHEMA` of every test mode —
 *      a starting file-schema run cannot create schemas mid-sweep, and the
 *      sweep cannot interleave with a runner's DDL. Inside this section the
 *      active-backend guard and the drops run, so the check→drop lifecycle
 *      is covered by mutual exclusion, not by a snapshot promise.
 *   5. Active-backend guard (same section): any OTHER backend connected to
 *      the target database vetoes the whole batch loudly (an inspection
 *      session or a live file-schema run must not lose its schemas).
 *   6. Drops are bounded: every statement on the drop connection runs under
 *      `statement_timeout` — a lock held by a foreign backend or a prepared
 *      transaction fails LOUD within the budget instead of hanging.
 *
 * Failure semantics (INV-06): a refused guard or a failed DROP THROWS —
 * callers (and the shell projection) surface a real failure, never a
 * silent partial success. The run lease is released in `finally`; a crashed
 * process releases it anyway because PG session locks die with the session
 * (fail-closed for the runner: a dead sweeper cannot keep blocking runs).
 *
 * The lock ORDER here (lease → lifecycle) matches the runner's order
 * (globalSetup lease → per-file lifecycle locks), so no lock inversion or
 * deadlock is possible.
 */

/**
 * Statement budget of the sweep. Overridable ONLY for deterministic
 * failure-injection tests (a blocked DROP proven via a foreign lock);
 * unset in every real lane → the 30s default. An invalid value fails the
 * sweep fast rather than degrading silently (TA-02: the budget is a
 * bounded local wait, never a correctness mechanism).
 */
function resolveStatementTimeoutMs(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return 30_000;
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n <= 0) {
    throw new CleanupRefusedError(
      `TEST_DB_CLEANUP_STATEMENT_TIMEOUT_MS must be a positive integer (got: ${raw})`,
    );
  }
  return n;
}

const DROP_STATEMENT_TIMEOUT_MS = resolveStatementTimeoutMs(
  process.env.TEST_DB_CLEANUP_STATEMENT_TIMEOUT_MS,
);

/** Approved target identities, mirroring the historical shell guard. */
const APPROVED_IDENTITY_RE = /^exam_test(?:_w\d+)?$/;

export class CleanupRefusedError extends Error {}

export interface CleanupOutcome {
  /** Database the sweep ran against (name only — never credentials). */
  databaseName: string;
  /** Number of `test_*` schemas dropped. */
  dropped: number;
  /** The schema names that were dropped, in drop order. */
  droppedSchemas: string[];
}

/**
 * Lists the names of OTHER backends currently connected to the target
 * database (pid + query prefix), for the refusal diagnostic. pid/datname
 * are visible to every role, so a restricted caller cannot silently pass
 * the guard.
 */
async function listOtherBackends(
  sql: postgres.Sql,
): Promise<Array<{ pid: number; query: string }>> {
  const rows = await sql`
    SELECT pid, left(query, 80) AS query
    FROM pg_stat_activity
    WHERE datname = current_database()
      AND pid <> pg_backend_pid()
    ORDER BY pid`;
  return rows.map((r) => ({ pid: r.pid, query: r.query }));
}

/**
 * Runs the guarded sweep against the TEST_DATABASE_TARGET resolved from
 * `env`. See the module header for the guard composition and failure
 * semantics.
 */
export async function dropTestSchemasWithGuard(
  env: NodeJS.ProcessEnv = process.env,
  deps: {
    /**
     * Contract-test seam only: the DROP core for one schema (defaults to
     * {@link dropTestSchemaUnlocked}). Lets failure-path tests inject a
     * deterministic DROP failure without tampering with the guards.
     */
    dropSchema?:
      | ((databaseUrl: string, schemaName: string) => Promise<void>)
      | undefined;
  } = {},
): Promise<CleanupOutcome> {
  // 1. Canonical target + name-safety guard (a non-test name throws here).
  // The resolver's rejection is the same refusal family as the identity
  // guard — pointing the sweep at a non-test target — so it maps to the
  // same CleanupRefusedError (exit-2 in the shell projection).
  let targetUrl: string;
  try {
    targetUrl = resolveTestBranchUrl(env);
  } catch (err) {
    throw new CleanupRefusedError(
      err instanceof Error ? err.message : String(err),
    );
  }

  // 2. Connected-identity guard + residue inventory (the sweep's recon
  // phase). The recon connection closes BEFORE the guard phase below —
  // otherwise the sweep's own session would veto every admitted sweep.
  const reconSql = postgres(stripOptionsFromUrl(targetUrl), { max: 1 });
  let databaseName: string;
  let schemaNames: string[];
  try {
    const identityRows = await reconSql`SELECT current_database() AS db`;
    databaseName = identityRows[0]?.db ?? "";
    if (!APPROVED_IDENTITY_RE.test(databaseName)) {
      throw new CleanupRefusedError(
        `refusing to drop schemas in database '${databaseName}' — ` +
          `this sweep may only run against a test database (exam_test / exam_test_w*)`,
      );
    }
    const schemaRows = await reconSql`
      SELECT schema_name
      FROM information_schema.schemata
      WHERE schema_name LIKE 'test\\_%'
      ORDER BY schema_name`;
    schemaNames = schemaRows.map((r) => r.schema_name);
  } finally {
    await reconSql.end().catch(() => {});
  }
  if (schemaNames.length === 0) {
    return { databaseName, dropped: 0, droppedSchemas: [] };
  }

  // 3. RUN LEASE (try-lock): mutual exclusion with worker-database runs.
  let lease: Awaited<ReturnType<typeof acquireTestInfraRunLease>>;
  try {
    lease = await acquireTestInfraRunLease(targetUrl, env);
  } catch (err) {
    throw new CleanupRefusedError(
      err instanceof Error ? err.message : String(err),
    );
  }
  try {
    // 4+5. ONE lifecycle-lock critical section: backend guard + drops.
    return await withTestInfraLifecycleLock(targetUrl, async () => {
      // The drop connection carries the bounded statement budget: a
      // blocked DROP (foreign lock / prepared transaction) fails loud
      // within the budget instead of hanging the sweep (TA-02/TA-06).
      const dropSql = postgres(stripOptionsFromUrl(targetUrl), { max: 1 });
      try {
        await dropSql.unsafe(
          `SET statement_timeout = ${DROP_STATEMENT_TIMEOUT_MS}`,
        );
        const backends = await listOtherBackends(dropSql);
        if (backends.length > 0) {
          throw new CleanupRefusedError(
            `refusing to drop test_* schemas in ${databaseName}: ` +
              `active backend(s) still connected (pids: ${backends
                .map((b) => b.pid)
                .join(", ")}) — a test run or inspection session may be ` +
              `live; close them and re-run`,
          );
        }
        const droppedSchemas: string[] = [];
        const dropSchema =
          deps.dropSchema ??
          ((databaseUrl: string, schemaName: string) =>
            dropTestSchemaUnlocked(databaseUrl, schemaName, {
              statementTimeoutMs: DROP_STATEMENT_TIMEOUT_MS,
            }));
        for (const schemaName of schemaNames) {
          // The DROP core owns the `test_`-prefix refusal and the quoting;
          // every statement on this connection is bounded by the budget set
          // above.
          await dropSchema(targetUrl, schemaName);
          droppedSchemas.push(schemaName);
        }
        return {
          databaseName,
          dropped: droppedSchemas.length,
          droppedSchemas,
        };
      } finally {
        await dropSql.end().catch(() => {});
      }
    });
  } finally {
    await lease.release();
  }
}
