import postgres from "postgres";

/**
 * Read-only PostgreSQL access for E2E terminal-state assertions (EV-DB).
 *
 * The E2E runner exports the database URL the API server is using:
 *   - serial / pilot lanes: TEST_DATABASE_URL (exam_e2e);
 *   - parallel shards: E2E_TEST_DATABASE_URL (that shard's worker DB).
 * Specs that only need API projections must not call this. The pilot lane is
 * serial by construction; a missing URL is a configuration error, never a
 * silent skip.
 */
export function e2eDatabaseUrl(): string {
  const url =
    process.env.E2E_TEST_DATABASE_URL ?? process.env.TEST_DATABASE_URL;
  if (!url) {
    throw new Error(
      "E2E database URL missing: set TEST_DATABASE_URL (serial/pilot) or E2E_TEST_DATABASE_URL (shard)",
    );
  }
  return url;
}

export async function withE2eDb<T>(
  fn: (sql: postgres.Sql) => Promise<T>,
): Promise<T> {
  const sql = postgres(e2eDatabaseUrl(), { max: 1 });
  try {
    return await fn(sql);
  } finally {
    await sql.end({ timeout: 5 });
  }
}
