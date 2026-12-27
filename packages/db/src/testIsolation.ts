import postgres from "postgres";
import { resolveTestBranchUrl } from "./databaseUrl.js";
import { quoteIdent } from "./sqlIdent.js";
import { withTestInfraLifecycleLock } from "./testInfraLock.js";
import type { ResolverEnv } from "./testScope.js";

/**
 * Sanitize a string to be a valid PostgreSQL schema identifier.
 * Rules:
 *   - Only [a-zA-Z0-9_] allowed
 *   - Lowercased
 *   - Max 63 characters
 *   - Must not start with a digit
 */
export function sanitizeSchemaName(input: string): string {
  let cleaned = input
    .toLowerCase()
    .replace(/[^a-zA-Z0-9_]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+/, "");
  if (cleaned.length === 0 || /^[0-9]/.test(cleaned)) {
    cleaned = `s_${cleaned}`;
  }
  if (cleaned.length > 63) {
    cleaned = cleaned.slice(0, 63).replace(/_+$/, "");
  }
  return cleaned;
}

/**
 * Build a schema name from parts.
 * Format: test_<namespace>_<worker>_<pid>_<random6>
 */
export function buildSchemaName(
  namespace: string,
  workerId?: string,
  pid?: number,
  random?: string,
): string {
  const parts = ["test", namespace];
  if (workerId) parts.push(workerId);
  if (pid !== undefined) parts.push(String(pid));
  if (random) parts.push(random);
  return sanitizeSchemaName(parts.join("_"));
}

const RANDOM_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789";

function randomSuffix(length = 6): string {
  let result = "";
  for (let i = 0; i < length; i++) {
    result += RANDOM_CHARS[Math.floor(Math.random() * RANDOM_CHARS.length)];
  }
  return result;
}

let _nameCounter = 0;

/**
 * Generate a unique schema name with an auto-incrementing counter + random
 * suffix to guarantee uniqueness even within the same process.
 */
export function generateUniqueSchemaName(
  namespace: string,
  workerId?: string,
): string {
  _nameCounter++;
  const pid = process.pid;
  const rand = randomSuffix(6);
  return buildSchemaName(namespace, workerId, pid, `${_nameCounter}_${rand}`);
}

/**
 * Check if a URL already has query parameters.
 */
function hasQueryParams(url: string): boolean {
  return url.includes("?");
}

/**
 * Add `search_path` to a PostgreSQL connection URL.
 *
 * Uses the `?options=-c search_path=...` mechanism, which applies the setting
 * to every connection from the pool at startup time — not just the first one.
 *
 * @param databaseUrl - Original PG connection URL (e.g. postgresql://exam:exam@localhost:5432/exam_test)
 * @param schemaName  - The isolated schema name to set as first search_path entry
 * @returns URL with search_path appended
 */
export function addSearchPathToUrl(
  databaseUrl: string,
  schemaName: string,
): string {
  const separator = hasQueryParams(databaseUrl) ? "&" : "?";
  const encoded = encodeURIComponent(`-c search_path=${schemaName},public`);
  return `${databaseUrl}${separator}options=${encoded}`;
}

/**
 * Extract the base database URL (without search_path options) for admin
 * operations like CREATE/DROP SCHEMA.
 */
export function stripOptionsFromUrl(databaseUrl: string): string {
  return databaseUrl.replace(/[?&]options=[^&]+/, "").replace(/[?&]$/, "");
}

/**
 * Create a temporary connection for admin DDL operations (CREATE/DROP SCHEMA).
 */
async function withAdminConnection<T>(
  databaseUrl: string,
  fn: (sql: postgres.Sql) => Promise<T>,
): Promise<T> {
  const adminUrl = stripOptionsFromUrl(databaseUrl);
  const sql = postgres(adminUrl);
  try {
    return await fn(sql);
  } finally {
    await sql.end();
  }
}

/**
 * Create an isolated schema in the PostgreSQL database.
 * Idempotent — safe to call multiple times.
 *
 * The `CREATE SCHEMA` is wrapped in the cross-process
 * test-infra advisory lock. Under `@exam/db` coverage, several Vitest workers
 * concurrently CREATE SCHEMA + migrate against the same PG instance, contending
 * with `testWorkerDatabase.test.ts`'s CREATE DATABASE. The lock serializes the
 * heavy catalog DDL so no single CREATE SCHEMA / migrate is starved past the 5s
 * testTimeout. PostgreSQL advisory locks are database-local: the helper
 * normalizes every caller to ONE coordination database (TEST_ADMIN_DATABASE,
 * default `postgres`), so a schema-lifecycle caller locking on `exam_test`
 * still coordinates with a database-lifecycle caller locking on `postgres`.
 */
export async function createTestSchema(
  databaseUrl: string,
  schemaName: string,
): Promise<void> {
  const adminUrl = stripOptionsFromUrl(databaseUrl);
  await withTestInfraLifecycleLock(adminUrl, async () => {
    await createTestSchemaUnlocked(databaseUrl, schemaName);
  });
}

/**
 * Create an isolated schema WITHOUT taking the test-infra lifecycle lock.
 *
 * Only for callers that already hold the lock and want to batch additional
 * setup (e.g. `getIsolatedTestDb` runs CREATE SCHEMA + connect + migrate in
 * ONE critical section instead of re-queueing between the schema create and
 * the migration — each extra acquisition pays a full advisory-lock queue
 * wait behind sibling workers' DDL).
 */
export async function createTestSchemaUnlocked(
  databaseUrl: string,
  schemaName: string,
): Promise<void> {
  await withAdminConnection(databaseUrl, async (sql) => {
    await sql.unsafe(`CREATE SCHEMA IF NOT EXISTS ${quoteIdent(schemaName)}`);
  });
}

/**
 * Drop an isolated schema WITHOUT taking the test-infra lifecycle lock —
 * the single DROP core, shared by {@link dropTestSchema} (lock per call)
 * and by callers that already hold the lock and want ONE critical section
 * for a whole batch (e.g. the guarded `test_*` sweep, testDbCleanup.ts).
 * The `test_`-prefix name guard lives HERE so every path refuses
 * non-sweep-owned names identically.
 */
export async function dropTestSchemaUnlocked(
  databaseUrl: string,
  schemaName: string,
  opts: {
    /**
     * Bound for the DROP statement on the admin connection (TA-02/TA-06,
     * #1119 R3): a DROP blocked by a foreign lock or prepared transaction
     * fails loud within the budget instead of hanging the caller's critical
     * section. Unset keeps the historical unbounded behavior for callers
     * without a sweep budget.
     */
    statementTimeoutMs?: number | undefined;
  } = {},
): Promise<void> {
  if (!schemaName.startsWith("test_")) {
    throw new Error(
      `Refusing to drop schema "${schemaName}" — does not start with "test_"`,
    );
  }
  await withAdminConnection(databaseUrl, async (sql) => {
    if (opts.statementTimeoutMs !== undefined) {
      const ms = opts.statementTimeoutMs;
      if (!Number.isInteger(ms) || ms <= 0) {
        throw new Error(
          `dropTestSchemaUnlocked: statementTimeoutMs must be a positive integer (got: ${String(ms)})`,
        );
      }
      await sql.unsafe(`SET statement_timeout = ${ms}`);
    }
    await sql.unsafe(`DROP SCHEMA IF EXISTS ${quoteIdent(schemaName)} CASCADE`);
  });
}

/**
 * Drop an isolated schema and all its contents.
 * Idempotent — safe to call multiple times.
 *
 * Wrapped in the test-infra advisory lock to avoid racing
 * with concurrent CREATE SCHEMA / CREATE DATABASE on the same catalog.
 */
export async function dropTestSchema(
  databaseUrl: string,
  schemaName: string,
): Promise<void> {
  const adminUrl = stripOptionsFromUrl(databaseUrl);
  await withTestInfraLifecycleLock(adminUrl, async () => {
    await dropTestSchemaUnlocked(databaseUrl, schemaName);
  });
}

export interface TestDbIsolationOptions {
  /** Namespace for the schema (e.g. "api", "db", "api-coverage", "db-coverage"). */
  namespace: string;
  /** Optional worker/process identifier. */
  workerId?: string;
  /** Base database URL (without search_path). Falls back to TEST_DATABASE_URL/TEST_DB_URL (never DATABASE_URL). */
  databaseUrl?: string;
  /** If true, the schema will NOT be dropped on cleanup (useful for debugging). */
  keepSchema?: boolean;
}

export interface IsolatedTestDb {
  /** The created schema name. */
  schemaName: string;
  /** The base database URL (without search_path). Pass as first arg to createDatabase(). */
  databaseUrl: string;
  /** Cleanup function that drops the schema (unless keepSchema is true). */
  cleanup: () => Promise<void>;
  /**
   * Strict release of the same single DROP attempt: a DROP failure THROWS
   * instead of being swallowed. Repeated/concurrent callers observe the same
   * outcome (including failure) as {@link cleanup}.
   */
  cleanupStrict: () => Promise<void>;
}

/**
 * Resolve the base database URL from options or environment.
 * Uses TEST_DATABASE_URL or TEST_DB_URL only — never falls back to DATABASE_URL.
 * Delegates the env path to the single-source test-branch resolver so the
 * test name-safety guard is applied uniformly.
 */
function resolveBaseUrl(options: TestDbIsolationOptions): string {
  if (options.databaseUrl) return stripOptionsFromUrl(options.databaseUrl);
  return resolveTestBranchUrl(process.env);
}

/**
 * Set up an isolated test schema:
 * 1. Generate a unique schema name
 * 2. CREATE SCHEMA IF NOT EXISTS
 * 3. Return the schema name and base database URL
 *    (callers pass `schemaName` as the second arg to `createDatabase()`)
 * 4. Return cleanup() that DROP SCHEMA CASCADE
 */
export async function setupIsolatedTestDb(
  options: TestDbIsolationOptions,
): Promise<IsolatedTestDb> {
  const baseUrl = resolveBaseUrl(options);
  const schemaName = generateUniqueSchemaName(
    options.namespace,
    options.workerId,
  );

  await createTestSchema(baseUrl, schemaName);

  if (options.keepSchema) {
    process.stdout.write(
      `[testIsolation] KEEP schema ${schemaName} (TEST_DB_KEEP_SCHEMA=1)\n`,
    );
  }

  // Shared dispose attempt (same contract as getIsolatedTestDb): the DROP
  // runs AT MOST ONCE and every caller — repeated, concurrent, strict or
  // lenient — observes the same outcome, including failure.
  let disposeRun: Promise<{ error?: unknown }> | undefined;
  const runDispose = (): Promise<{ error?: unknown }> => {
    disposeRun ??= (async () => {
      if (options.keepSchema) {
        process.stdout.write(
          `[testIsolation] SKIP drop schema ${schemaName} (keepSchema=true)\n`,
        );
        return {};
      }
      try {
        await dropTestSchema(baseUrl, schemaName);
        return {};
      } catch (err) {
        return { error: err };
      }
    })();
    return disposeRun;
  };
  const dispose = async (strict: boolean): Promise<void> => {
    const outcome = await runDispose();
    if (outcome.error === undefined) return;
    const message = `dropping schema ${schemaName} failed (residue is traceable by name): ${String(outcome.error)}`;
    if (strict) {
      throw new Error(`cleanupStrict: ${message}`, { cause: outcome.error });
    }
    process.stderr.write(`[testIsolation] WARN: ${message}\n`);
  };

  return {
    schemaName,
    databaseUrl: baseUrl,
    cleanup: async () => {
      await dispose(false);
    },
    cleanupStrict: async () => {
      await dispose(true);
    },
  };
}

/**
 * Run a function with an isolated test schema, then tear it down.
 * Convenience wrapper for `setupIsolatedTestDb` + `fn(ctx)` + `cleanup()`.
 */
export async function withIsolatedTestSchema<T>(
  options: TestDbIsolationOptions,
  fn: (ctx: { schemaName: string; databaseUrl: string }) => Promise<T>,
): Promise<T> {
  const db = await setupIsolatedTestDb(options);
  try {
    return await fn({
      schemaName: db.schemaName,
      databaseUrl: db.databaseUrl,
    });
  } finally {
    await db.cleanup();
  }
}

/**
 * Check whether test DB isolation is enabled — the single resolver of the
 * TEST_DB_ISOLATION_ENABLED fact (every consumer of that fact must delegate
 * here, never re-derive it). ENABLED unless the value is exactly `"0"` or
 * `"false"`; unset and `""` are ENABLED (default on), and any other token
 * (e.g. `"1"`, `"yes"`, `"file-schema"`, `"worker-database"`) is ENABLED.
 *
 * Note this is a DIFFERENT semantic fact from the isolation *strategy*
 * (`"file-schema"` vs `"worker-database"`, resolved by
 * `testScope.resolveDbIsolationMode` / the worker opt-in check): the two
 * share the `TEST_DB_ISOLATION` variable but own disjoint value sets.
 *
 * @param env environment to resolve against; defaults to `process.env`.
 *   Callers that resolve a non-process environment (e.g. the API test
 *   database adapter, which takes an injected env) pass it here — the
 *   grammar is identical either way.
 */
export function isTestDbIsolationEnabled(
  env: ResolverEnv = process.env,
): boolean {
  const val = env.TEST_DB_ISOLATION;
  if (val === undefined || val === "") return true;
  return val !== "0" && val !== "false";
}

/**
 * Resolve the test namespace from environment or defaults.
 */
export function resolveTestNamespace(fallback = "test"): string {
  return process.env.TEST_DB_NAMESPACE || fallback;
}
