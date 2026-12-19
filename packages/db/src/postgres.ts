import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { quoteIdent } from "./sqlIdent.js";
import { schema } from "./schema/pg.js";
import { withSqlDeadline } from "./postgresBudget.js";

/** Returns true if the URL uses the `postgresql://` or `postgres://` scheme. */
export function isPostgresqlUrl(url: string): boolean {
  return url.startsWith("postgresql://") || url.startsWith("postgres://");
}

/** A PostgreSQL database connection holding the raw `sql` driver and typed `db` instance. */
export interface PostgresDatabaseConnection {
  sql: postgres.Sql;
  db: PostgresJsDatabase<typeof schema>;
}

/** Optional connection settings for {@link createPostgresDatabase}. */
export interface CreatePostgresDatabaseOptions {
  /**
   * Pool size cap. Defaults to postgres.js' own default. `searchPath`
   * always forces a single-connection pool; the worker-slot test handle
   * passes 1 explicitly for the same reason (see `setupWorkerTestDatabase`).
   */
  max?: number;
  /**
   * Bounded TCP connect timeout in milliseconds (driver `connect_timeout`,
   * seconds internally). Undefined keeps the driver default (30s); the
   * production API wiring passes a bounded, env-overridable value.
   */
  connectTimeoutMs?: number;
  /**
   * Server-side session `statement_timeout` in milliseconds, applied via the
   * startup packet so every connection of the pool (including transactional
   * reserved ones) inherits it. `0` omits the parameter (driver as-built).
   * This reaps orphaned statements after the client-side deadline released
   * the caller; a paused server reaps nothing until it resumes (accepted
   * residual — the caller is already released by the deadline).
   */
  statementTimeoutMs?: number;
  /**
   * Client-side query deadline in milliseconds (#1109): bounds the ENTIRE
   * dispatch — pool queue wait, connect (including the driver's initial-
   * connect reconnect loop), and execution — deterministically rejecting
   * with `DatabaseQueryDeadlineError`. `0`/undefined disables the deadline
   * (driver as-built); the test harness and bootstrap scripts keep that
   * behavior, the production API wiring passes a bounded value.
   */
  queryDeadlineMs?: number;
}

/**
 * Opens a PostgreSQL connection via `postgres` and returns a typed Drizzle
 * instance bound to the schema.
 * @param databaseUrl - Full PostgreSQL connection string.
 * @param searchPath - Optional schema name for test isolation. When set,
 *   creates a single-connection pool and sets `search_path` to the given
 *   schema (without `public`, to avoid `CREATE TABLE IF NOT EXISTS` skipping
 *   when tables already exist in the `public` schema).
 * @param options - Optional connection settings (pool cap). Only consulted
 *   when `searchPath` is NOT set — the searchPath path always pins `max: 1`
 *   for serialized statement execution (see CreatePostgresDatabaseOptions).
 */
export async function createPostgresDatabase(
  databaseUrl: string,
  searchPath?: string,
  options?: CreatePostgresDatabaseOptions,
): Promise<PostgresDatabaseConnection> {
  // Startup-packet session parameters: statement_timeout applies server-side
  // to every connection of the pool (including transactional reserved ones).
  const connectionParams: Record<string, string> = {};
  if (options?.statementTimeoutMs) {
    connectionParams.statement_timeout = String(options.statementTimeoutMs);
  }
  const driverOptions: postgres.Options<{}> = {
    ...(Object.keys(connectionParams).length > 0
      ? { connection: connectionParams }
      : {}),
    ...(options?.connectTimeoutMs
      ? {
          connect_timeout: Math.max(
            1,
            Math.ceil(options.connectTimeoutMs / 1000),
          ),
        }
      : {}),
    ...(options?.max === undefined ? {} : { max: options.max }),
  };
  if (searchPath) {
    // INVARIANT (testing.md §2.8 isolation contract): a searchPath-pinned
    // handle is ALWAYS a single-connection pool. `SET search_path` is a
    // per-session parameter — a second pooled connection would resolve
    // relations against `public` (42P01s against the isolated schema) — and
    // the serialized-statement contract that BEGIN/FOR UPDATE test fixtures
    // rely on requires every statement to share one session. `options.max`
    // is only consulted on non-searchPath handles.
    driverOptions.max = 1;
  }
  const raw = postgres(databaseUrl, driverOptions);
  const sql = options?.queryDeadlineMs
    ? withSqlDeadline(raw, options.queryDeadlineMs)
    : raw;
  if (searchPath) {
    // NOTE: deliberately omit `, public` from search_path here, because
    // Drizzle's migration SQL files use `CREATE TABLE IF NOT EXISTS` and
    // PostgreSQL checks the entire search_path for existing relations before
    // creating. If `public` is in the path and the table already exists there,
    // the creation is silently skipped and the isolated schema stays empty.
    // Test queries that need to access the isolated schema AND fall back to
    // public must set search_path explicitly per-connection (e.g. in
    // testHelpers that use the URL's search_path or raw SET after connect).
    await sql.unsafe(`SET search_path TO ${quoteIdent(searchPath)}`);
  }
  const db = drizzle(sql, { schema });
  return { sql, db };
}

export interface MigratePostgresOptions {
  /**
   * PostgreSQL schema to store the `__drizzle_migrations` tracking table.
   * When provided, each isolated test schema gets its own migration tracking
   * table, so Drizzle re-applies migrations instead of skipping them (as it
   * would when the shared `drizzle` schema already has the same migration
   * hashes recorded).
   */
  migrationsSchema?: string;
}

/**
 * Runs pending Drizzle migrations against the PostgreSQL database.
 * Silently ignores `42P07` (duplicate table) errors that occur when
 * concurrent workers apply migrations simultaneously.
 * @param db - Drizzle database instance to migrate.
 * @param options - Optional. When `migrationsSchema` is set, Drizzle stores
 *   the `__drizzle_migrations` tracking table in that schema instead of the
 *   shared `drizzle` schema, allowing per-schema isolation.
 */
export async function migratePostgres(
  db: PostgresJsDatabase<typeof schema>,
  options?: MigratePostgresOptions,
): Promise<void> {
  try {
    await migrate(db, {
      migrationsFolder: fileURLToPath(
        new URL("../migrations/postgres", import.meta.url),
      ),
      ...(options?.migrationsSchema
        ? { migrationsSchema: options.migrationsSchema }
        : {}),
    });
  } catch (err: unknown) {
    if (isDuplicateTableDuringMigration(err)) {
      // concurrent worker already applied — safe to ignore
    } else {
      throw err;
    }
  }
}

/** Checks whether an error is a PostgreSQL `42P07` duplicate-table error. */
function isDuplicateTableDuringMigration(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as {
    code?: string;
    message?: string;
    cause?: { code?: string };
  };
  return e.code === "42P07" || e.cause?.code === "42P07";
}
