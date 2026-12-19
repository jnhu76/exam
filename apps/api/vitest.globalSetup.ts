/**
 * Vitest globalSetup: DB availability pre-check + test-DB ownership contract
 * + run-level exclusion lease.
 *
 * WHY the pre-check: @exam/api's integration tests all use `buildTestApp` in
 * `beforeAll`, which opens a real PostgreSQL connection. When
 * the test DB is unreachable (container stopped, wrong port, slow startup), the
 * FIRST test file's `beforeAll` throws `ECONNREFUSED`, but vitest continues
 * running the file's sibling `it` blocks (see vitest issues #1213 / #1459 —
 * historical behavior). Those siblings then cascade with a misleading
 * `TypeError: Cannot read properties of undefined (reading 'app'/'db')`
 * because `ctx` was never assigned. The result: the whole run "fails" with an
 * error that hides the actual root cause.
 *
 * OWNERSHIP CONTRACT (via `prepareTestDatabase`, @exam/db): an explicit
 * TEST_DATABASE_URL / TEST_DB_URL means the target database is operator-owned
 * — it must already exist (clear fail-fast, never auto-created); the implicit
 * local `exam_test` (constructed from DB_HOST_PORT) is Exam's convenience
 * target and is self-provisioned when missing, so a fresh `pnpm db:up` volume
 * works for `pnpm test` with no initdb SQL. This hook only touches base-DB
 * EXISTENCE; schemas inside the target are owned by the test-isolation /
 * worker-database helpers and production migrations.
 *
 * WHY the run lease (round-4, 2026-08-27): concurrent local
 * worker-database runs on the same PostgreSQL server are NOT supported — both
 * invocations derive the SAME slot databases (exam_test_w1..wN) from
 * VITEST_POOL_ID, so each run's inter-file truncate boundary would wipe the
 * other run's fixtures mid-test. globalSetup is the right lifecycle layer for
 * that exclusion: it runs ONCE before any worker process exists, and its
 * teardown runs after ALL test files finish — so the lease covers the whole
 * invocation, not one worker's lifetime. A second invocation fails IMMEDIATELY
 * in its own globalSetup with a clear message (no retry loop, no bounded wait:
 * an internal poll here would recreate the exact timeout-coupling failure
 * mode this design eliminates). The lease is CLUSTER-scoped (round-5): it
 * always hosts on the canonical `postgres` database of the test server, and
 * TEST_ADMIN_DATABASE may not steer or fragment it (alien values fail fast).
 * CI never contends: every CI job owns its own PostgreSQL service container.
 * A crashed run releases the lease automatically — the lease is a PG session
 * lock, and the session dies with the process.
 *
 * TOPOLOGY SUMMARY: once the DB pre-check and the (mode-gated) run lease both
 * succeeded, the hook prints one compact line reporting the run's DB
 * topology (isolation / fileParallelism / maxWorkers / db name), so a run's
 * output always names the isolation mode actually in effect — never a
 * second-hand guess from the environment. Only the database NAME is printed;
 * the resolved URL embeds credentials and must not reach run output.
 *
 * No worker-DB sweep here, by design: since the slot identity fix
 * (VITEST_POOL_ID binding) physical worker-DB cardinality is bounded by
 * maxWorkers and names are reused run over run; bounded idle residue (e.g.
 * w3/w4 left by an earlier larger maxWorkers) is acceptable and is NOT
 * garbage-collected.
 *
 * DESIGN CHOICES (pre-check):
 *  - Uses Node's built-in `net` module for a TCP connect probe. This avoids
 *    taking a driver dependency for the probe itself (the lease below uses the
 *    postgres driver owned by @exam/db) and avoids any Postgres-protocol
 *    coupling. We only need to answer "is something accepting connections on
 *    the DB port?" — a TCP handshake is the minimal, version-agnostic check.
 *    A Postgres server that accepts TCP but can't authenticate is still "up
 *    enough" that the tests will get a real, useful error from their own
 *    connection attempt (not the cascade).
 *  - Parses the DB URL with the SAME resolver the test code uses
 *    (resolveTestBranchUrl), so it probes the exact host/port tests will hit —
 *    never DATABASE_URL / the dev DB.
 *  - Retries with backoff (~5s total window). Today each buildTestApp opens its
 *    own connection with a fixed timeout and NO retry, so a slow-starting DB
 *    already flakes. A retrying pre-check waits for the DB to come up, then
 *    hands the tests a ready connection target — net flake risk is LOWER.
 *  - No connection is held open after the probe succeeds (the TCP socket is
 *    destroyed immediately; only the run lease outlives the probe).
 *  - No-op cost when turbo cache hits: `globalSetup` only runs when the `test`
 *    task actually executes. `pnpm verify` on a warm cache replays the cached
 *    result and never invokes this hook.
 *
 * E2E ISOLATION: this hook lives in apps/api's vitest config. E2E runs through
 * @playwright/test (apps/e2e/playwright.config.ts) + scripts/e2e/run.sh
 * against the dedicated `exam_e2e` database, and never imports this file.
 *
 * @see https://vitest.dev/config/globalsetup
 */
import { createConnection } from "node:net";
import { URL } from "node:url";
import type { TestProject } from "vitest/node";
import { resolveTestBranchUrl } from "@exam/db/databaseUrl";
import { acquireTestInfraRunLease } from "@exam/db/testInfraLock";
import {
  prepareTestDatabase,
  type TestDbBootstrapOutcome,
} from "@exam/db/testDbBootstrap";
import { isTestDbIsolationEnabled } from "@exam/db/testIsolation";
import { SOURCE_FIXTURE_MARKER } from "@exam/source-fixture";
import { isWorkerDatabaseMode } from "./src/routes/testDatabase.js";

// #794 permanent canary for the MAIN-PROCESS resolution context. This file
// is loaded by vitest's main-process module runner, which ignores Vite
// condition plumbing (resolve/ssr.resolve.conditions) — the shared
// workspace-source plugin (config/workspace-resolution.mjs) is what routes
// the import below to the fixture SOURCE. A regression to default
// resolution yields the fixture's built marker instead; fail the whole run
// before any test starts rather than testing against stale artifacts.
if (SOURCE_FIXTURE_MARKER !== "source-fixture:src:root") {
  throw new Error(
    `workspace source resolution broken in globalSetup context: observed ` +
      `"${SOURCE_FIXTURE_MARKER}", expected "source-fixture:src:root" ` +
      `(see config/workspace-resolution.mjs)`,
  );
}

const PROBE_TIMEOUT_MS = 2_000;
const RETRY_COUNT = 5;
const RETRY_DELAY_MS = 1_000;

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Returns true if a TCP connection to (host, port) succeeds within the timeout.
 * Resolves false on any connect error / timeout; never throws.
 */
function probeTcp(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port }, () => {
      socket.destroy();
      resolve(true);
    });
    socket.setTimeout(PROBE_TIMEOUT_MS);
    socket.on("error", () => {
      socket.destroy();
      resolve(false);
    });
    socket.on("timeout", () => {
      socket.destroy();
      resolve(false);
    });
  });
}

/**
 * Whether this invocation runs in worker-database isolation and therefore
 * needs the run-level exclusion lease.
 *
 * The authority is the API adapter's selector (`isWorkerDatabaseMode` in
 * `src/routes/testDatabase.ts`): worker-database is an EXPLICIT opt-in
 * (`TEST_DB_ISOLATION=worker-database`). Every other value — including unset,
 * the documented local serial lane — selects per-file schema isolation, which
 * owns no `VITEST_POOL_ID`-derived slot databases and therefore must not take
 * the cluster-scoped lease. The @exam/db package setup gates its worker-slot
 * lease the same way (`packages/db/vitest.globalSetup.ts`).
 *
 * Calling the adapter's pure selector (instead of `resolveTestScope`, which
 * also resolves the worker identity and correctly fails in this pre-worker
 * process) keeps the gate and the actual database path on one authority.
 */
export function requiresRunLease(env: NodeJS.ProcessEnv): boolean {
  return isWorkerDatabaseMode(env);
}

/**
 * Acquire the run-level exclusion lease for this invocation against the test
 * DB server resolved from `env`. The lease hosts on the canonical `postgres`
 * database of that server (cluster-scoped, round-5); `env` is only validated
 * (TEST_ADMIN_DATABASE must be unset or `postgres`). Exported (named) so the
 * two-run conflict regression can exercise the exact seam globalSetup uses.
 */
export async function acquireApiRunLease(env: NodeJS.ProcessEnv) {
  const baseUrl = resolveTestBranchUrl(env);
  return acquireTestInfraRunLease(baseUrl, env);
}

/**
 * Render the run's one-line DB topology summary, e.g.
 * `[api-test-topology] isolation=file-schema fileParallelism=false maxWorkers=1 db=exam_test`.
 *
 * The isolation label reuses the two authoritative selectors that decide the
 * API adapter's actual database path (same authorities as
 * `requiresRunLease`): `isWorkerDatabaseMode` first (explicit worker-DB
 * opt-in), then `isTestDbIsolationEnabled` (the per-file-schema switch —
 * "0"/"false" share the public schema). Every other value, including unset
 * (the documented serial lane), is per-file schema; `resolveTestScope`'s
 * unset→worker-database default describes slot-db naming, not this run's
 * lane, and is deliberately not consulted here.
 *
 * INVARIANT: only the database NAME may appear in the line. The resolved
 * test URL embeds credentials (username/password), and run output is not a
 * safe place for connection strings.
 */
export function formatApiTestTopologyLine(
  env: NodeJS.ProcessEnv,
  parallelism: { fileParallelism: boolean; maxWorkers: number },
): string {
  const isolation = isWorkerDatabaseMode(env)
    ? "worker-database"
    : isTestDbIsolationEnabled(env)
      ? "file-schema"
      : "disabled";
  const url = new URL(resolveTestBranchUrl(env));
  const databaseName = url.pathname.replace(/^\//, "").split(/[/?]/)[0] ?? "";
  return (
    `[api-test-topology] isolation=${isolation}` +
    ` fileParallelism=${parallelism.fileParallelism}` +
    ` maxWorkers=${parallelism.maxWorkers}` +
    ` db=${databaseName}`
  );
}

export default async function globalSetup(
  project: TestProject,
): Promise<(() => Promise<void>) | undefined> {
  // Resolve the same URL the test code will use. If the URL itself is invalid
  // (missing, non-test name), resolveTestBranchUrl throws a precise error —
  // surface that directly rather than wrapping it.
  const url = resolveTestBranchUrl(process.env);
  const parsed = new URL(url);
  const host = parsed.hostname;
  const port = parsed.port ? Number(parsed.port) : 5432;

  for (let attempt = 1; attempt <= RETRY_COUNT; attempt += 1) {
    const ok = await probeTcp(host, port);
    if (ok) break; // DB port is accepting connections — continue to ownership checks.
    if (attempt === RETRY_COUNT) {
      // All retries exhausted. Throw a clear, actionable error that names the
      // remedy. vitest aborts the run immediately when globalSetup throws.
      throw new Error(
        `[vitest globalSetup] Test database is unreachable after ${RETRY_COUNT} attempts ` +
          `(~${(RETRY_COUNT * RETRY_DELAY_MS) / 1000}s window).\n` +
          `  Target: ${host}:${port} (resolved test DB URL)\n` +
          `  Remedy: ensure the Postgres test container is up and healthy.\n` +
          `    pnpm db:up   # starts the dev Postgres (exam-dev-db-1; host port: DB_HOST_PORT, default 5432)`,
      );
    }
    await sleep(RETRY_DELAY_MS);
  }

  // Ownership contract: explicit URL must exist (fail fast, never created);
  // implicit local exam_test is self-provisioned. Throws a clear error on
  // violation — vitest aborts the run.
  const outcome: TestDbBootstrapOutcome = await prepareTestDatabase();

  // In worker-database mode this invocation now claims the server's run lease
  // and holds it until teardown (all files done). A concurrent invocation
  // rejects here, immediately, before any worker process or database state
  // exists. (Non-worker-database runs share nothing slot-derived and need no
  // lease.)
  const lease = requiresRunLease(process.env)
    ? await acquireApiRunLease(process.env)
    : undefined;

  // INVARIANT: the topology line is printed only after the DB pre-check and
  // the mode-gated run lease both succeeded, so every fact it reports is in
  // effect for this run. The parallelism facts come from vitest's RESOLVED
  // config, not a re-read of the environment: CLI overrides and vitest's own
  // serial rule (fileParallelism=false forces maxWorkers=1) make the resolved
  // config the single truthful source. vitest 4's ResolvedConfig type drops
  // the top-level fileParallelism member; the resolved root fact is carried
  // at browser.fileParallelism.
  process.stdout.write(
    `${formatApiTestTopologyLine(process.env, {
      fileParallelism: project.globalConfig.browser.fileParallelism,
      maxWorkers: project.globalConfig.maxWorkers,
    })}\n`,
  );

  if (lease === undefined) return undefined;
  return async () => {
    await lease.release();
  };
}
