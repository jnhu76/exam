import { afterAll, beforeAll, describe, expect, it } from "vitest";
import postgres from "postgres";
import { resolveTestDbUrl } from "./testDb.js";
import { quoteIdent } from "./sqlIdent.js";
import { withDatabaseName } from "./testWorkerDatabase.js";
import {
  acquireTestInfraRunLease,
  resolveTestInfraCoordinationUrl,
  TEST_INFRA_LIFECYCLE_LOCK_KEY,
  TEST_INFRA_RUN_LEASE_LOCK_KEY,
} from "./testInfraLock.js";
import {
  CleanupRefusedError,
  dropTestSchemasWithGuard,
} from "./testDbCleanup.js";

/**
 * Behavior contract of the guarded `test_*` sweep (#1119 R3, INV-04) —
 * REAL PostgreSQL, deterministic barriers (advisory-lock sessions, injected
 * drop failure), NO script-text matching: every scenario observes the
 * actual guard decisions and the actual schema existence.
 *
 *   A/C. Runner holds the run lease → the sweep refuses loudly (canonical
 *        single-run message), schemas survive — even though the runner
 *        holds NO target-database connection.
 *   B.   Sweep holds the lease (blocked behind a REAL lifecycle-lock
 *        barrier) → a runner's globalSetup try-lock FAILS FAST: the
 *        sweep's lease excludes new runs for its whole critical section.
 *   D2.  A DROP that cannot complete fails the sweep LOUD (INV-06): the
 *        blocked-statement mechanism is proven against real PostgreSQL
 *        (statement_timeout cancels a lock-blocked DROP), and the sweep's
 *        failure PATH is exercised with an injected failing drop — schema
 *        survives, lease NOT leaked.
 *   E.   Quiet path: owned residue schemas are dropped; public untouched.
 *   F.   Non-authorized targets refuse: a dev-named database fails the
 *        name-safety resolver; a real `exam_e2e_*` database passes the
 *        resolver but fails the connected-identity guard.
 *
 * PROCESS-SHAPE NOTE (the guard is doing its job): the sweep vetoes when
 * ANY other backend is connected to the target — including the TEST
 * process's own pool. Behavior tests therefore end their own exam_test
 * connections around each sweep invocation (the production caller — the
 * script — is a separate process with exactly its own connection, which is
 * the topology the guard is written for).
 *
 * Gating: real PG required (skips, never degrades, when the server is
 * down) — same convention as testInfraLock.test.ts.
 */

const BASE_URL = resolveTestDbUrl();
const COORD_URL = resolveTestInfraCoordinationUrl(BASE_URL);

async function pgReachable(url: string): Promise<boolean> {
  const sql = postgres(url, { connect_timeout: 2 });
  try {
    await sql`SELECT 1`;
    return true;
  } catch {
    return false;
  } finally {
    await sql.end();
  }
}

const PG_UP = await pgReachable(BASE_URL);
const PG_DESCRIBE = PG_UP ? describe : describe.skip;

/** Per-run unique sweep-fixture schemas (owned by this file). */
const SCHEMA_A = `test_t1_cleanup_a_${process.pid}`;
const SCHEMA_E = `test_t1_cleanup_e_${process.pid}`;
/** A REAL non-approved target database for the identity-guard scenario. */
const E2E_GUARD_DB = `exam_e2e_guardfix_${process.pid}`;

/**
 * DEDICATED sweep-target database with an APPROVED identity
 * (`exam_test_w<digits>` matches the historical guard set). The admitted
 * sweep scenarios need a database where THIS file is the only backend
 * owner — sibling vitest workers hold exam_test connections concurrently
 * (packages/db caps workers at 3), and the backend guard correctly vetoes
 * them. A dedicated slot-shaped database gives the tests that exclusivity
 * without weakening the guard.
 */
const SWEEP_DB = "exam_test_w99";
const SWEEP_URL = withDatabaseName(BASE_URL, SWEEP_DB);

let sql: postgres.Sql;

/**
 * Runs `fn` with THIS test process's exam_test pool CLOSED — so the sweep's
 * active-backend guard observes exactly the topology it would see in
 * production (its own connection only). The pool is reopened afterwards.
 */
async function withPoolReleased<T>(fn: () => Promise<T>): Promise<T> {
  await sql.end();
  try {
    return await fn();
  } finally {
    sql = postgres(SWEEP_URL, { max: 1 });
  }
}

async function createSchemaByName(name: string): Promise<void> {
  await sql.unsafe(`CREATE SCHEMA IF NOT EXISTS ${quoteIdent(name)}`);
}

async function schemaExists(name: string): Promise<boolean> {
  const rows = await sql`
    SELECT 1 FROM information_schema.schemata WHERE schema_name = ${name}`;
  return rows.length > 0;
}

/**
 * Holds the lifecycle advisory lock on the coordination database for the
 * caller — a REAL session barrier the sweep must wait behind.
 */
async function holdLifecycleLock(): Promise<() => Promise<void>> {
  const session = postgres(COORD_URL, { max: 1 });
  await session.unsafe("SELECT pg_advisory_lock($1)", [
    TEST_INFRA_LIFECYCLE_LOCK_KEY.toString(),
  ]);
  return async () => {
    try {
      await session.unsafe("SELECT pg_advisory_unlock($1)", [
        TEST_INFRA_LIFECYCLE_LOCK_KEY.toString(),
      ]);
    } finally {
      await session.end();
    }
  };
}

beforeAll(async () => {
  // The dedicated sweep target: recreated per run so the file owns every
  // backend that ever connects to it.
  const admin = postgres(withDatabaseName(BASE_URL, "postgres"), { max: 1 });
  try {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${SWEEP_DB}`);
    await admin.unsafe(`CREATE DATABASE ${SWEEP_DB}`);
    await admin.unsafe(`DROP DATABASE IF EXISTS ${E2E_GUARD_DB}`);
    await admin.unsafe(`CREATE DATABASE ${E2E_GUARD_DB}`);
  } finally {
    await admin.end();
  }
  sql = postgres(SWEEP_URL, { max: 1 });
});

afterAll(async () => {
  if (PG_UP) {
    await sql.end().catch(() => {});
    const admin = postgres(withDatabaseName(BASE_URL, "postgres"), { max: 1 });
    try {
      await admin.unsafe(`DROP DATABASE IF EXISTS ${SWEEP_DB}`);
      await admin.unsafe(`DROP DATABASE IF EXISTS ${E2E_GUARD_DB}`);
    } finally {
      await admin.end();
    }
  } else {
    await sql.end().catch(() => {});
  }
});

PG_DESCRIBE("guarded test_* sweep (INV-04, #1119 R3)", () => {
  it("A+C: a held run lease refuses the sweep loudly and NOTHING is dropped (even with no target connection)", async () => {
    await createSchemaByName(SCHEMA_A);
    // The runner's globalSetup lease: held with NO target-database
    // connection at all — the lease alone must veto the sweep.
    const runnerLease = await acquireTestInfraRunLease(BASE_URL);
    try {
      let refusal: unknown;
      await withPoolReleased(async () => {
        try {
          await dropTestSchemasWithGuard({
            ...process.env,
            TEST_DATABASE_URL: SWEEP_URL,
          });
        } catch (err) {
          refusal = err;
        }
      });
      expect(refusal).toBeInstanceOf(CleanupRefusedError);
      expect((refusal as Error).message).toMatch(
        /another worker-database test run is already active/,
      );
      // Nothing was dropped: the owner keeps its schemas.
      expect(await schemaExists(SCHEMA_A)).toBe(true);
    } finally {
      await runnerLease.release();
    }
    // Sanity: with the lease released, the sweep CAN proceed — proving the
    // refusal came from the lease, not from something ambient.
    const outcome = await withPoolReleased(() =>
      dropTestSchemasWithGuard({
        ...process.env,
        TEST_DATABASE_URL: SWEEP_URL,
      }),
    );
    expect(outcome.droppedSchemas).toContain(SCHEMA_A);
    expect(await schemaExists(SCHEMA_A)).toBe(false);
  });

  it("B: the sweep's lease excludes a runner for the whole critical section (real lifecycle-lock barrier)", async () => {
    // Residue first: with nothing to drop the sweep returns BEFORE the
    // lease phase (nothing to exclude), so the barrier scenario needs a
    // schema that carries the sweep through recon → lease → lifecycle.
    await createSchemaByName(SCHEMA_E);
    // Block the sweep inside its lifecycle section with a REAL held
    // lifecycle lock. The sweep's order is lease → lifecycle, so once it is
    // queued on the lifecycle lock it provably HOLDS the run lease — the
    // coordination-DB pg_locks view is the deterministic wait barrier.
    const leaseSession = postgres(COORD_URL, { max: 1 });
    const releaseBarrier = await holdLifecycleLock();
    let sweepSettled = false;
    const sweep = withPoolReleased(async () => {
      try {
        return await dropTestSchemasWithGuard({
          ...process.env,
          TEST_DATABASE_URL: SWEEP_URL,
        });
      } finally {
        sweepSettled = true;
      }
    });
    try {
      // Barrier: wait until the sweep's run-lease lock is GRANTED (bounded,
      // condition-based — no fixed sleep).
      // A single-bigint advisory key appears in pg_locks split across
      // (classid, objid) = (high 32 bits, low 32 bits).
      // postgres.js does not take bigint bind params — pass the two
      // uint32 halves as text (pg_locks.classid/objid are oid/int columns).
      const keyHigh = (
        (TEST_INFRA_RUN_LEASE_LOCK_KEY >> 32n) &
        0xffffffffn
      ).toString();
      const keyLow = (TEST_INFRA_RUN_LEASE_LOCK_KEY & 0xffffffffn).toString();
      const leaseHeldDeadline = performance.now() + 10_000;
      for (;;) {
        const rows = await leaseSession`
          SELECT granted FROM pg_locks
          WHERE locktype = 'advisory'
            AND classid = ${keyHigh}::bigint
            AND objid = ${keyLow}::bigint`;
        if (rows.some((r) => r.granted === true)) break;
        if (performance.now() >= leaseHeldDeadline) {
          throw new Error(
            "the sweep never acquired the run lease behind the lifecycle barrier",
          );
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      // The sweep provably holds the lease: a runner's globalSetup try-lock
      // must fail fast.
      let runnerRejection: unknown;
      try {
        await acquireTestInfraRunLease(BASE_URL);
      } catch (err) {
        runnerRejection = err;
      }
      expect(runnerRejection).toBeInstanceOf(Error);
      expect((runnerRejection as Error).message).toMatch(
        /another worker-database test run is already active/,
      );
      // The sweep is still inside its guarded section (not settled).
      expect(sweepSettled).toBe(false);
    } finally {
      await releaseBarrier();
      await leaseSession.end();
    }
    // The barrier lifted: the sweep proceeds (drops whatever residue this
    // file left) and — release-on-success — the lease is free again.
    const outcome = await sweep;
    expect(outcome.databaseName).toMatch(/^exam_test/);
    const lease = await acquireTestInfraRunLease(BASE_URL);
    await lease.release();
  }, 30_000);

  it("D2a (mechanism): statement_timeout cancels a lock-blocked DROP against real PostgreSQL", async () => {
    const schema = `test_t1_cleanup_d2a_${process.pid}`;
    await sql.unsafe(`CREATE SCHEMA ${schema}`);
    await sql.unsafe(`CREATE TABLE ${schema}.t(id int)`);
    const table = `${schema}.t`;
    // A second backend holds AccessExclusive on the table; a DROP from a
    // session with a 500ms statement budget must fail within ~1s — the
    // bounded-wait mechanism the sweep relies on, proven for real.
    const holder = postgres(SWEEP_URL, { max: 1 });
    const dropper = postgres(SWEEP_URL, { max: 1 });
    try {
      await holder`BEGIN`;
      await holder.unsafe(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
      await dropper.unsafe("SET statement_timeout = 500");
      const startedAt = performance.now();
      await expect(
        dropper.unsafe(`DROP SCHEMA ${quoteIdent(schema)} CASCADE`),
      ).rejects.toThrow(/statement timeout/);
      expect(performance.now() - startedAt).toBeLessThan(5_000);
      // The schema survives the cancelled DROP.
      expect(await schemaExists(schema)).toBe(true);
    } finally {
      await holder.end({ timeout: 5 });
      await dropper.end({ timeout: 5 });
      await sql.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    }
  });

  it("D2b (path): a failing DROP surfaces loudly, keeps the schema, and does NOT leak the run lease", async () => {
    const schema = `test_t1_cleanup_d2b_${process.pid}`;
    await createSchemaByName(schema);
    let failure: unknown;
    await withPoolReleased(async () => {
      try {
        await dropTestSchemasWithGuard(
          { ...process.env, TEST_DATABASE_URL: SWEEP_URL },
          {
            dropSchema: async (_url, name) => {
              // Injected deterministic DROP failure — all guards passed.
              throw new Error(`injected drop failure for ${name}`);
            },
          },
        );
      } catch (err) {
        failure = err;
      }
    });
    // INV-06: the failure is a real failure, not a silent pass.
    expect(failure).toBeDefined();
    expect((failure as Error).message).toMatch(/injected drop failure/);
    // The blocked schema survives the failed sweep — traceable by name.
    expect(await schemaExists(schema)).toBe(true);
    // Lease hygiene: the finally released the run lease — a fresh runner
    // can start immediately after a failed sweep.
    const lease = await acquireTestInfraRunLease(BASE_URL);
    await lease.release();
    // The test owns its residue.
    await sql.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  });

  it("E: the quiet sweep drops owned residue and reports the exact names", async () => {
    await createSchemaByName(SCHEMA_E);
    const outcome = await withPoolReleased(() =>
      dropTestSchemasWithGuard({
        ...process.env,
        TEST_DATABASE_URL: SWEEP_URL,
      }),
    );
    expect(outcome.dropped).toBeGreaterThanOrEqual(1);
    expect(outcome.droppedSchemas).toContain(SCHEMA_E);
    expect(await schemaExists(SCHEMA_E)).toBe(false);
    // The sweep never touches non-test schemas: public still exists.
    expect(await schemaExists("public")).toBe(true);
  });

  it("F: non-authorized targets refuse — dev-named DB (name safety) and real e2e-named DB (identity guard)", async () => {
    // F1: the resolver's name-safety guard rejects a dev database before
    // anything connects.
    await expect(
      dropTestSchemasWithGuard({
        ...process.env,
        TEST_DATABASE_URL: "postgresql://exam:exam@127.0.0.1:5432/exam",
      }),
    ).rejects.toThrow(/does not contain "test"/);
    // F2: a REAL database whose name passes the resolver (contains "e2e")
    // but whose connected identity is not an approved sweep target — the
    // connected-identity guard vetoes before any destructive statement.
    let refusal: unknown;
    try {
      await dropTestSchemasWithGuard({
        ...process.env,
        TEST_DATABASE_URL: `postgresql://exam:exam@127.0.0.1:5432/${E2E_GUARD_DB}`,
      });
    } catch (err) {
      refusal = err;
    }
    expect(refusal).toBeInstanceOf(CleanupRefusedError);
    expect((refusal as Error).message).toMatch(
      /may only run against a test database/,
    );
  });
});
