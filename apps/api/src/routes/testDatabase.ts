/**
 * API test database adapter (opt-in worker-database).
 *
 * Single chokepoint that selects between the per-file schema path
 * (`testIsolation.ts`) and the per-worker database path
 * (`testWorkerDatabase.ts`), based on `TEST_DB_ISOLATION` (see
 * `isWorkerDatabaseMode` for the opt-in rule and docs/standards/testing.md §2
 * for the environment-variable contract).
 *
 * Lifecycle side effects happen ONLY inside `setupApiTestDatabaseFromEnv`,
 * never at import time. The adapter is test-only and refuses to run in
 * production (the worker path delegates to the production guard).
 */

import {
  isTestDbIsolationEnabled,
  setupIsolatedTestDb,
} from "@exam/db/testIsolation";
import {
  setupWorkerTestDatabase,
  type WorkerDatabaseHandle,
} from "@exam/db/testWorkerDatabase";
import { resolveTestScope, type ResolverEnv } from "@exam/db/testScope";
import { resolveTestBranchUrl } from "@exam/db/databaseUrl";

/** Which isolation strategy the adapter selected for this call. */
export type ApiTestDatabaseMode = "file-schema" | "worker-database";

/**
 * Unified handle returned by {@link setupApiTestDatabaseFromEnv}.
 *
 * Callers (e.g. `buildTestApp` and the security test files) use:
 *   - `databaseUrl`   — full PG URL to hand to `createDatabase`
 *   - `schemaName`    — schema for `search_path` / `migrationsSchema`, or
 *                       `undefined` in worker-DB mode (default `public`).
 *   - `resetPostgres()` — truncate business tables (no-op in file-schema
 *                       mode, which relies on per-file schema isolation
 *                       instead).
 *   - `close()`       — release pools / drop schema (idempotent).
 */
export interface ApiTestDatabaseHandle {
  /** Which path was selected. */
  mode: ApiTestDatabaseMode;
  /** Full PostgreSQL connection URL for the selected database. */
  databaseUrl: string;
  /**
   * Schema name for per-file schema isolation; `undefined` in worker-DB mode
   * (business tables live in the default `public` schema of the worker DB).
   */
  schemaName: string | undefined;
  /**
   * Reset business-table state. In worker-DB mode this truncates the worker
   * DB (preserving migration metadata). In file-schema mode this is a no-op:
   * per-file schema isolation gives every file its own schema, so there is
   * no shared mutable state to reset.
   */
  resetPostgres(): Promise<void>;
  /** Release all resources owned by this handle. Idempotent. */
  close(): Promise<void>;
}

/**
 * Read whether the worker-DB opt-in is active. Pure, no side effects.
 *
 * IMPORTANT: this is EXPLICIT opt-in only — it returns true when
 * `TEST_DB_ISOLATION` is set to the literal string `"worker-database"`, and it
 * deliberately does NOT honor the resolver's `worker-database` default for an
 * unset variable. The adapter must only switch when a developer/CI explicitly
 * opts in.
 */
export function isWorkerDatabaseMode(env: ResolverEnv = process.env): boolean {
  const raw = env.TEST_DB_ISOLATION;
  return raw !== undefined && raw.trim() === "worker-database";
}

/**
 * Resolve the API test database for the current environment.
 *
 * - `TEST_DB_ISOLATION=worker-database` (explicit opt-in) → per-worker
 *   PostgreSQL database via the worker helper. `schemaName` is `undefined`.
 * - Otherwise → per-file schema isolation.
 *
 * In per-file mode the adapter delegates the enabled/disabled decision to
 * the canonical resolver `isTestDbIsolationEnabled()` (evaluated against the
 * passed-in `env`, so the adapter is fully testable): when isolation is
 * disabled (`TEST_DB_ISOLATION=0`), no per-file schema is created and the
 * returned `schemaName` is `undefined`.
 *
 * @param namespace stable logical name for the caller (e.g. `"api"`,
 *   `"security-rbac"`). Passed to the per-file path for schema naming; ignored
 *   by the worker-DB path (isolation is database-level, not schema-level).
 */
export async function setupApiTestDatabaseFromEnv(options?: {
  env?: ResolverEnv;
  namespace?: string;
  databaseUrl?: string;
}): Promise<ApiTestDatabaseHandle> {
  const env = options?.env ?? process.env;
  const namespace = options?.namespace ?? "api";
  // Explicit override (test-injected URL) — honored by the per-file schema
  // path only; otherwise the single-source test-branch resolver picks
  // TEST_DATABASE_URL/TEST_DB_URL, or constructs a LOCAL test URL from
  // DB_HOST_PORT. Never falls back to DATABASE_URL.
  const envUrl = resolveTestBranchUrl(env);
  const baseUrl = options?.databaseUrl ?? envUrl;

  if (isWorkerDatabaseMode(env)) {
    // A caller-supplied URL equal to the environment default is the SAME
    // no-op override `resolveTestDbUrl()`-shaped callers (the security
    // baselines) pass today — drop it and proceed. A genuinely custom URL
    // cannot be honored (worker slots are provisioned from the environment)
    // and would let a test believe it exercises its URL while the app
    // connects to the healthy worker slot — the CI pass/lie split of the
    // #1109 frozen-DB surface test came from exactly that, so THAT fails
    // closed instead of being silently dropped.
    if (options?.databaseUrl && options.databaseUrl !== envUrl) {
      throw new Error(
        "setupApiTestDatabaseFromEnv: TEST_DB_ISOLATION=worker-database provisions worker databases from the environment — a custom databaseUrl override cannot be honored in this mode (hand-assemble the app against the custom URL or use per-file schema isolation)",
      );
    }
    const worker = await setupWorkerTestDatabase({ env });
    return wrapWorkerHandle(worker);
  }

  // Per-file schema path. Whether a per-file schema is created at all is
  // owned by the canonical TEST_DB_ISOLATION_ENABLED resolver
  // (`isTestDbIsolationEnabled`, evaluated against the caller-supplied `env`
  // so the adapter is fully testable); the adapter adds no local
  // interpretation of the value. When it reports disabled, no schema is
  // created and `schemaName` is `undefined` (shared-DB path).
  if (isTestDbIsolationEnabled(env)) {
    const iso = await setupIsolatedTestDb({ namespace, databaseUrl: baseUrl });
    return wrapFileSchemaIso(iso, baseUrl);
  }
  return wrapFileSchemaIso(
    {
      schemaName: undefined,
      databaseUrl: baseUrl,
      cleanup: async () => {
        /* nothing to drop in the shared-DB disabled path */
      },
    },
    baseUrl,
  );
}

/**
 * Single-execution close with a shared outcome: concurrent/repeated callers
 * observe the same promise, and a failed close stays failed (never converted
 * into a later success).
 */
function createSharedClose(run: () => Promise<void>): () => Promise<void> {
  let shared: Promise<void> | undefined;
  return () => {
    shared ??= run();
    return shared;
  };
}

/** Build the unified handle around a Phase 3A worker-DB handle. */
function wrapWorkerHandle(worker: WorkerDatabaseHandle): ApiTestDatabaseHandle {
  return {
    mode: "worker-database",
    databaseUrl: worker.databaseUrl,
    schemaName: undefined,
    resetPostgres: () => worker.resetPostgres(),
    close: createSharedClose(() => worker.close()),
  };
}

/**
 * Build the unified handle around the file-schema `IsolatedTestDb`.
 *
 * `resetPostgres` is a no-op here: per-file schema isolation gives each test
 * file its own schema, so there is no cross-file mutable state to truncate.
 * Tests that need within-file resets keep using their existing helpers.
 *
 * `schemaName` may be `undefined` when isolation is explicitly disabled
 * (`TEST_DB_ISOLATION=0`); callers then connect to the base DB's default
 * schema.
 */
interface FileSchemaIsoLike {
  schemaName: string | undefined;
  databaseUrl: string;
  cleanup: () => Promise<void>;
  cleanupStrict?: () => Promise<void>;
}
function wrapFileSchemaIso(
  iso: FileSchemaIsoLike,
  fallbackBaseUrl: string,
): ApiTestDatabaseHandle {
  const runStrict = iso.cleanupStrict ?? iso.cleanup;
  return {
    mode: "file-schema",
    // File-schema callers connect to the base URL (the schema is selected
    // via `search_path`, not the URL). `iso.databaseUrl` is that base URL.
    databaseUrl: iso.databaseUrl ?? fallbackBaseUrl,
    schemaName: iso.schemaName,
    resetPostgres: async () => {
      /* no-op in file-schema mode */
    },
    close: createSharedClose(runStrict),
  };
}
