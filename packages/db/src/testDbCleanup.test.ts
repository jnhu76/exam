import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomInt } from "node:crypto";
import postgres from "postgres";
import { getIsolatedTestDb, resolveTestDbUrl } from "./testDb.js";
import { quoteIdent } from "./sqlIdent.js";
import { withDatabaseName } from "./testWorkerDatabase.js";
import { dropTestSchemaUnlocked } from "./testIsolation.js";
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

/**
 * Unique database identity for THIS run (F1): pid + 6 random digits. Two
 * concurrent runs (or repeated runs) never derive the same name, and every
 * name satisfies the sweep's approved identity shape (`exam_test_w<digits>`
 * for the sweep target; `exam_e2e_*` — resolver-passing, identity-guard-
 * rejected — for the guard scenario). NEVER a fixed name: a fixed name
 * would let one run delete or take over another owner's database.
 */
function uniqueDigits(): string {
  let rand = "";
  for (let i = 0; i < 6; i += 1) rand += String(randomInt(0, 10));
  return `${process.pid}${rand}`;
}
function makeUniqueSweepDb(): string {
  return `exam_test_w${uniqueDigits()}`;
}
function makeUniqueE2eDb(): string {
  return `exam_e2e_guardfix_${uniqueDigits()}`;
}

const SWEEP_DB = makeUniqueSweepDb();
const E2E_GUARD_DB = makeUniqueE2eDb();
const SWEEP_URL = withDatabaseName(BASE_URL, SWEEP_DB);

/** Ownership facts for THIS run: only createdByThisRun resources are dropped. */
let sweepDbCreatedByThisRun = false;
let e2eDbCreatedByThisRun = false;

let sql: postgres.Sql;

async function databaseExists(
  admin: postgres.Sql,
  name: string,
): Promise<boolean> {
  const rows = await admin`SELECT 1 FROM pg_database WHERE datname = ${name}`;
  return rows.length > 0;
}

/**
 * Creates a database ONLY when the identity is new (F1/TA-07): an existing
 * database is never taken over and never dropped — the helper fails loud
 * instead. The caller records ownership and drops only what it created.
 */
async function createOwnedDatabase(
  admin: postgres.Sql,
  name: string,
): Promise<void> {
  if (await databaseExists(admin, name)) {
    throw new Error(
      `refusing to take over existing database ${name} — not owned by this run`,
    );
  }
  await admin.unsafe(`CREATE DATABASE ${quoteIdent(name)}`);
}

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
  // F1 OWNERSHIP: create only unique, NEW databases; never drop or take
  // over an existing one. If creation fails midway, only the database this
  // run already created is removed.
  const admin = postgres(withDatabaseName(BASE_URL, "postgres"), { max: 1 });
  try {
    await createOwnedDatabase(admin, SWEEP_DB);
    sweepDbCreatedByThisRun = true;
    await createOwnedDatabase(admin, E2E_GUARD_DB);
    e2eDbCreatedByThisRun = true;
  } catch (err) {
    if (e2eDbCreatedByThisRun) {
      await admin
        .unsafe(`DROP DATABASE IF EXISTS ${quoteIdent(E2E_GUARD_DB)}`)
        .catch(() => {});
      e2eDbCreatedByThisRun = false;
    }
    if (sweepDbCreatedByThisRun) {
      await admin
        .unsafe(`DROP DATABASE IF EXISTS ${quoteIdent(SWEEP_DB)}`)
        .catch(() => {});
      sweepDbCreatedByThisRun = false;
    }
    throw err;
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
      // Drop ONLY databases this run created and still owns.
      if (e2eDbCreatedByThisRun) {
        await admin.unsafe(
          `DROP DATABASE IF EXISTS ${quoteIdent(E2E_GUARD_DB)}`,
        );
      }
      if (sweepDbCreatedByThisRun) {
        await admin.unsafe(`DROP DATABASE IF EXISTS ${quoteIdent(SWEEP_DB)}`);
      }
    } finally {
      await admin.end();
    }
  } else {
    await sql.end().catch(() => {});
  }
});

PG_DESCRIBE("guarded test_* sweep (INV-04, #1119 R3)", () => {
  it("F0 ownership: per-run unique database identity; existing databases are never taken over", async () => {
    // Unique identity: independent derivations never collide, and every
    // name passes the approved sweep-target shape (digits-only suffix).
    const first = makeUniqueSweepDb();
    const second = makeUniqueSweepDb();
    expect(first).not.toBe(second);
    expect(first).toMatch(/^exam_test_w\d+$/);
    expect(makeUniqueE2eDb()).not.toBe(makeUniqueE2eDb());

    // Existing database = someone else's resource. createOwnedDatabase
    // refuses loudly and leaves it untouched; only the owner may drop it.
    const foreign = makeUniqueSweepDb();
    const admin = postgres(withDatabaseName(BASE_URL, "postgres"), { max: 1 });
    try {
      await createOwnedDatabase(admin, foreign);
      try {
        await expect(createOwnedDatabase(admin, foreign)).rejects.toThrow(
          /refusing to take over existing database/,
        );
        // Still present — the refusal never dropped or modified it.
        expect(await databaseExists(admin, foreign)).toBe(true);
      } finally {
        // This test created `foreign`, so it is the owner of this cleanup.
        await admin.unsafe(`DROP DATABASE IF EXISTS ${quoteIdent(foreign)}`);
      }
    } finally {
      await admin.end();
    }
  });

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

  it("D2a (mechanism): the shared DROP core honours statementTimeoutMs against a lock-blocked schema", async () => {
    const schema = `test_t1_cleanup_d2a_${process.pid}`;
    await sql.unsafe(`CREATE SCHEMA ${schema}`);
    await sql.unsafe(`CREATE TABLE ${schema}.t(id int)`);
    const table = `${schema}.t`;
    // A second backend holds AccessExclusive on the table; the SAME DROP
    // core the sweep calls, given a 500ms statement budget, must fail within
    // ~1s — the real bounded-wait mechanism, not a copy of it.
    const holder = postgres(SWEEP_URL, { max: 1 });
    try {
      await holder`BEGIN`;
      await holder.unsafe(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
      const startedAt = performance.now();
      await expect(
        dropTestSchemaUnlocked(SWEEP_URL, schema, {
          statementTimeoutMs: 500,
        }),
      ).rejects.toThrow(/statement timeout/);
      expect(performance.now() - startedAt).toBeLessThan(5_000);
      // The schema survives the cancelled DROP.
      expect(await schemaExists(schema)).toBe(true);
    } finally {
      await holder.end({ timeout: 5 });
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

  it("F6: cleanupStrict is idempotent, shares its single execution across concurrent/repeat callers, and leaves no schema", async () => {
    const iso = await getIsolatedTestDb("t1-cleanup-idempotent");
    if (iso.schemaName === undefined) {
      // Isolation disabled: nothing owned to drop; cleanup still resolves.
      await expect(iso.cleanupStrict()).resolves.toBeUndefined();
      return;
    }
    // Concurrent callers + later repeats share ONE dispose outcome.
    const results = await Promise.all([
      iso.cleanupStrict(),
      iso.cleanupStrict(),
    ]);
    expect(results).toEqual([undefined, undefined]);
    await expect(iso.cleanupStrict()).resolves.toBeUndefined();
    // Lenient cleanup after strict shares the same settled outcome.
    await expect(iso.cleanup()).resolves.toBeUndefined();
    // The schema is really gone.
    const check = postgres(BASE_URL, { max: 1 });
    try {
      const rows = await check`
        SELECT 1 FROM information_schema.schemata
        WHERE schema_name = ${iso.schemaName}`;
      expect(rows.length).toBe(0);
    } finally {
      await check.end();
    }
  });

  it("F: non-authorized targets refuse — dev-named DB (name safety) and real e2e-named DB (identity guard)", async () => {
    // F1: the resolver's name-safety guard rejects a dev database before
    // anything connects.
    await expect(
      dropTestSchemasWithGuard({
        ...process.env,
        TEST_DATABASE_URL: withDatabaseName(BASE_URL, "exam"),
      }),
    ).rejects.toThrow(/does not contain "test"/);
    // F2: a REAL database whose name passes the resolver (contains "e2e")
    // but whose connected identity is not an approved sweep target — the
    // connected-identity guard vetoes before any destructive statement.
    let refusal: unknown;
    try {
      await dropTestSchemasWithGuard({
        ...process.env,
        TEST_DATABASE_URL: withDatabaseName(BASE_URL, E2E_GUARD_DB),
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
