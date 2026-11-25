import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { getIsolatedTestDb } from "../testDb.js";
import type { Database } from "../types.js";

/**
 * Migration 0048 — R1 additive-compatibility contract (ADR-030 D7/Q9).
 *
 * The R1 rollback runbook (`docs/deployment/r1-rollback-runbook.md`) lets an
 * operator redeploy the PREVIOUS application release without restoring a DB
 * backup or reverting the migration. That is safe only while these facts hold:
 *
 * 1. `candidate_profiles.user_id` is nullable; the users FK and the
 *    `(organization_id, user_id)` unique index are retained;
 * 2. `source` is `NOT NULL DEFAULT 'account'` with the account/roster CHECK,
 *    so an old-code INSERT that omits it still lands as an account profile;
 * 3. PostgreSQL `NULLS DISTINCT` lets multiple unbound rows coexist — R1's
 *    de-duplication is the roster registration key, not this index;
 * 4. `notifications.recipient_user_id` is still NOT NULL (the notification
 *    slice changed the write semantics, not the schema).
 *
 * This test is the automated pin for the runbook's additive premise.
 */

type ColumnRow = {
  column_name: string;
  is_nullable: string;
  column_default: string | null;
};

describe("0048 R1 additive compatibility", () => {
  let db: Database;
  let cleanup: () => Promise<void>;
  let orgId: string;
  let userId: string;

  beforeAll(async () => {
    const iso = await getIsolatedTestDb("migration-0048-r1-compat");
    db = iso.db;
    cleanup = iso.cleanup;
    orgId = randomUUID();
    userId = randomUUID();
    await db.execute(sql`
      INSERT INTO organizations (id, name, display_name, slug, created_at, updated_at)
      VALUES (${orgId}, 'R1 compat org', 'R1 compat org', ${`r1-${orgId}`}, now(), now())
    `);
    await db.execute(sql`
      INSERT INTO users (
        id, organization_id, username, password_hash, name, role, is_active,
        created_at, updated_at
      ) VALUES (
        ${userId}, ${orgId}, ${`r1-${userId}`}, 'hash', 'R1 user',
        'Candidate', true, now(), now()
      )
    `);
  }, 120_000);

  afterAll(async () => {
    await cleanup();
  }, 30_000);

  async function candidateProfileColumns(): Promise<ColumnRow[]> {
    const result = await db.execute<ColumnRow>(sql`
      SELECT column_name, is_nullable, column_default
      FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND table_name = 'candidate_profiles'
        AND column_name IN ('user_id', 'source')
      ORDER BY column_name
    `);
    return result as unknown as ColumnRow[];
  }

  it("keeps user_id nullable and source as a defaulted account/roster dimension", async () => {
    const columns = await candidateProfileColumns();
    const byName = new Map(
      columns.map((column) => [column.column_name, column]),
    );

    expect(byName.get("user_id")).toMatchObject({ is_nullable: "YES" });
    expect(byName.get("source")).toMatchObject({ is_nullable: "NO" });
    expect(byName.get("source")?.column_default).toContain("account");

    const checks = (await db.execute(sql`
      SELECT conname, pg_get_constraintdef(oid) AS definition
      FROM pg_constraint
      WHERE conrelid = 'candidate_profiles'::regclass AND contype = 'c'
    `)) as unknown as Array<{ conname: string; definition: string }>;
    const sourceCheck = checks.find(
      (row) => row.conname === "candidate_profiles_source_check",
    );
    expect(sourceCheck?.definition).toContain("account");
    expect(sourceCheck?.definition).toContain("roster");

    const constraints = (await db.execute(sql`
      SELECT conname, contype
      FROM pg_constraint
      WHERE conrelid = 'candidate_profiles'::regclass
    `)) as unknown as Array<{ conname: string; contype: string }>;
    expect(
      constraints.some(
        (row) =>
          row.conname === "candidate_profiles_user_id_users_id_fk" &&
          row.contype === "f",
      ),
    ).toBe(true);

    const indexes = (await db.execute(sql`
      SELECT indexname, indexdef
      FROM pg_indexes
      WHERE schemaname = current_schema()
        AND tablename = 'candidate_profiles'
    `)) as unknown as Array<{ indexname: string; indexdef: string }>;
    const boundIndex = indexes.find(
      (row) => row.indexname === "candidate_profiles_org_user_unique",
    );
    expect(boundIndex?.indexdef).toContain("(organization_id, user_id)");
  });

  it("an old-code INSERT that omits source still lands as an account profile", async () => {
    const profileId = randomUUID();
    // Previous-release insert shape: no `source` column.
    await db.execute(sql`
      INSERT INTO candidate_profiles (
        id, organization_id, user_id, fields, created_at, updated_at
      ) VALUES (
        ${profileId}, ${orgId}, ${userId}, '{}'::jsonb, now(), now()
      )
    `);
    const rows = (await db.execute(sql`
      SELECT source, user_id FROM candidate_profiles WHERE id = ${profileId}
    `)) as unknown as Array<{ source: string; user_id: string | null }>;
    expect(rows[0]).toEqual({ source: "account", user_id: userId });
  });

  it("multiple unbound rows coexist because NULLS DISTINCT (R1 asserts zero rows)", async () => {
    const first = randomUUID();
    const second = randomUUID();
    for (const id of [first, second]) {
      await db.execute(sql`
        INSERT INTO candidate_profiles (
          id, organization_id, user_id, fields, source, created_at, updated_at
        ) VALUES (
          ${id}, ${orgId}, NULL, '{}'::jsonb, 'roster', now(), now()
        )
      `);
    }
    const rows = (await db.execute(sql`
      SELECT count(*)::int AS count
      FROM candidate_profiles
      WHERE organization_id = ${orgId} AND user_id IS NULL
    `)) as unknown as Array<{ count: number }>;
    expect(rows[0]?.count).toBe(2);
  });

  it("keeps notifications.recipient_user_id NOT NULL (no schema rollback dependency)", async () => {
    const rows = (await db.execute(sql`
      SELECT is_nullable
      FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND table_name = 'notifications'
        AND column_name = 'recipient_user_id'
    `)) as unknown as Array<{ is_nullable: string }>;
    expect(rows[0]?.is_nullable).toBe("NO");
  });
});
