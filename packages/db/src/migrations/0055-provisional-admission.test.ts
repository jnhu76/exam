import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { schema } from "../schema/pg.js";
import { getIsolatedTestDb } from "../testDb.js";
import type { Database } from "../types.js";

/**
 * Migration 0055 — provisional-admission storage (ADR-031 D1/D2.1/D13-1..4,
 * #645).
 *
 * The admission entities keep being the ONE carrier for all admission modes;
 * 0055 only relaxes the "a roster row is mandatory" shape so a provisional
 * credential/session/recovery row is representable:
 *
 *   1. `candidate_profiles_source_check` learns the four provenance values;
 *   2. `admission_credentials.roster_entry_id` becomes nullable;
 *   3. `admission_sessions.roster_entry_id` becomes nullable while
 *      `created_by_credential_id` STAYS NOT NULL at 0055 (SI1: until launch
 *      grants land, the credential is the one and only grant origin — a
 *      NULL/NULL session must be structurally impossible). SUPERSEDED by 0056
 *      (ADR-031 D1): the column is now nullable for the federated origin and
 *      SI1 is enforced by `admission_sessions_grant_origin` instead — the
 *      assertions below track the current contract;
 *   4. the three recovery locator columns become nullable with the D1
 *      null-pattern CHECKs;
 *   5. `verification_basis` is added nullable;
 *   6. `admission_sessions_credential_issued_idx` supports the D2.7
 *      "latest session created by this credential" lookup;
 *   7. `exam_roster_entries_org_profile_idx` supports the D2.5
 *      display-identity lookup by candidate profile.
 *
 * Existing rows are all roster-shaped and pass the new CHECKs unchanged
 * (D1's "backfill is the default value, no data rewrite" premise).
 */

const MIGRATION_TAG = "0055_provisional_admission";
const MIGRATION_FILE = new URL(
  "../../migrations/postgres/0055_provisional_admission.sql",
  import.meta.url,
);
const JOURNAL_FILE = new URL(
  "../../migrations/postgres/meta/_journal.json",
  import.meta.url,
);
const DIGEST = "a".repeat(64);

type ColumnRow = {
  column_name: string;
  is_nullable: string;
  data_type: string;
};

type ConstraintRow = {
  conname: string;
  definition: string;
};

type IndexRow = {
  indexname: string;
  indexdef: string;
};

function pgCode(err: unknown): string | undefined {
  let current: unknown = err;
  while (current && typeof current === "object") {
    const code = (current as { code?: string }).code;
    if (code) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

describe("0055 provisional admission storage", () => {
  let db: Database;
  let cleanup: () => Promise<void>;
  let orgId: string;
  let userId: string;
  let courseId: string;
  let examId: string;
  let rosterEntryId: string;

  beforeAll(async () => {
    const iso = await getIsolatedTestDb("migration-0055-provisional-admission");
    db = iso.db;
    cleanup = iso.cleanup;

    const now = new Date();
    orgId = randomUUID();
    userId = randomUUID();
    courseId = randomUUID();
    examId = randomUUID();
    rosterEntryId = randomUUID();

    await db.insert(schema.organizations).values({
      id: orgId,
      name: "0055 org",
      displayName: "0055 org",
      slug: `m0055-${orgId.slice(0, 8)}`,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(schema.users).values({
      id: userId,
      organizationId: orgId,
      username: `m0055-${userId.slice(0, 8)}`,
      passwordHash: "x",
      name: "0055 operator",
      role: "Admin",
      isActive: true,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(schema.courses).values({
      id: courseId,
      organizationId: orgId,
      name: "0055 course",
      code: `M55-${courseId.slice(0, 4)}`,
      description: "",
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(schema.exams).values({
      id: examId,
      organizationId: orgId,
      title: "0055 exam",
      description: "",
      courseId,
      status: "published",
      timingMode: "timed_window",
      durationMinutes: 60,
      openAt: now,
      closeAt: new Date(now.getTime() + 86_400_000),
      passingScore: 0,
      totalScore: 100,
      questionSelectionMode: "manual",
      questionIds: [],
      questionSnapshot: [],
      controlFlags: {
        requireQueue: false,
        requireRosterAdmission: false,
        requireSingleActiveDevice: false,
      },
      retakePolicy: "unlimited",
      scoreStrategy: "highest",
      maxAttempts: 1,
      resultPublicationMode: "immediate",
      createdAt: now,
      updatedAt: now,
    } as never);
    await db.insert(schema.examRosterEntries).values({
      id: rosterEntryId,
      organizationId: orgId,
      examId,
      registrationKey: `m0055-${rosterEntryId.slice(0, 8)}`,
      snapshot: { name: "0055 roster candidate" },
      status: "registered",
      createdAt: now,
      updatedAt: now,
    });
  }, 120_000);

  afterAll(async () => {
    await cleanup();
  }, 30_000);

  async function columnsOf(tableName: string): Promise<Map<string, ColumnRow>> {
    const rows = (await db.execute(sql`
      SELECT column_name, is_nullable, data_type
      FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = ${tableName}
    `)) as unknown as ColumnRow[];
    return new Map(rows.map((row) => [row.column_name, row]));
  }

  async function checksOf(tableName: string): Promise<ConstraintRow[]> {
    return (await db.execute(sql`
      SELECT conname, pg_get_constraintdef(oid) AS definition
      FROM pg_constraint
      WHERE conrelid = ${sql.raw(`'${tableName}'::regclass`)} AND contype = 'c'
    `)) as unknown as ConstraintRow[];
  }

  async function indexOf(indexName: string): Promise<IndexRow | undefined> {
    const rows = (await db.execute(sql`
      SELECT indexname, indexdef
      FROM pg_indexes
      WHERE schemaname = current_schema() AND indexname = ${indexName}
    `)) as unknown as IndexRow[];
    return rows[0];
  }

  async function insertProfile(
    source: string,
    sourceUserId: string | null = null,
  ): Promise<string> {
    const id = randomUUID();
    const now = new Date();
    await db.insert(schema.candidateProfiles).values({
      id,
      organizationId: orgId,
      userId: sourceUserId,
      fields: {},
      source: source as never,
      createdAt: now,
      updatedAt: now,
    });
    return id;
  }

  async function insertCredential(
    rosterEntry: string | null,
    overrides: { issuedAt?: Date; expiresAt?: Date } = {},
  ): Promise<string> {
    const id = randomUUID();
    const issuedAt = overrides.issuedAt ?? new Date();
    const expiresAt =
      overrides.expiresAt ?? new Date(issuedAt.getTime() + 3_600_000);
    await db.insert(schema.admissionCredentials).values({
      id,
      organizationId: orgId,
      examId,
      rosterEntryId: rosterEntry as never,
      tokenDigest: DIGEST,
      issuedAt,
      expiresAt,
      issuedBy: userId,
      operationId: `m0055-${id}`,
      createdAt: issuedAt,
      updatedAt: issuedAt,
    });
    return id;
  }

  async function insertSession(input: {
    rosterEntry: string | null;
    candidateProfileId: string;
    credentialId: string;
    boundAttemptId?: string | null;
    expiresAt?: Date;
  }): Promise<string> {
    const id = randomUUID();
    const now = new Date();
    await db.insert(schema.admissionSessions).values({
      id,
      organizationId: orgId,
      examId,
      rosterEntryId: input.rosterEntry as never,
      candidateProfileId: input.candidateProfileId,
      tokenDigest: DIGEST,
      issuedAt: now,
      expiresAt: input.expiresAt ?? new Date(now.getTime() + 3_600_000),
      createdByCredentialId: input.credentialId,
      boundAttemptId: input.boundAttemptId ?? null,
      createdAt: now,
      updatedAt: now,
    });
    return id;
  }

  async function insertRecovery(input: {
    rosterEntry: string | null;
    candidateProfileId: string | null;
    previousSessionId: string | null;
    approvedAt?: Date | null;
    verificationBasis?: string | null;
  }): Promise<string> {
    const id = randomUUID();
    const now = new Date();
    await db.insert(schema.admissionSessionRecoveryRequests).values({
      id,
      organizationId: orgId,
      examId,
      rosterEntryId: input.rosterEntry as never,
      candidateProfileId: input.candidateProfileId as never,
      previousSessionId: input.previousSessionId as never,
      deviceTokenDigest: DIGEST,
      expiresAt: new Date(now.getTime() + 3_600_000),
      approvedAt: input.approvedAt ?? null,
      approvedBy: input.approvedAt ? userId : null,
      verificationBasis: input.verificationBasis as never,
      createdAt: now,
      updatedAt: now,
    } as never);
    return id;
  }

  it("registers migration 0055 in the journal and ships its SQL file", () => {
    const journal = JSON.parse(readFileSync(JOURNAL_FILE, "utf8")) as {
      entries: Array<Record<string, unknown>>;
    };
    const matches = journal.entries.filter(
      (entry) => entry.tag === MIGRATION_TAG,
    );
    expect(matches).toHaveLength(1);
    expect(matches[0]).toEqual({
      idx: 55,
      version: "7",
      when: 1788900000020,
      tag: MIGRATION_TAG,
      breakpoints: true,
    });
    expect(existsSync(MIGRATION_FILE)).toBe(true);
  });

  it("relaxes the four source columns (created_by_credential_id relaxed further by 0056)", async () => {
    const credentialColumns = await columnsOf("admission_credentials");
    expect(credentialColumns.get("roster_entry_id")).toMatchObject({
      is_nullable: "YES",
    });

    const sessionColumns = await columnsOf("admission_sessions");
    expect(sessionColumns.get("roster_entry_id")).toMatchObject({
      is_nullable: "YES",
    });
    // ADR-031 D1 (0056): the credential origin relaxes to nullable for the
    // federated branch; SI1 is enforced by the grant_origin CHECK instead.
    expect(sessionColumns.get("created_by_credential_id")).toMatchObject({
      is_nullable: "YES",
    });

    const recoveryColumns = await columnsOf(
      "admission_session_recovery_requests",
    );
    for (const column of [
      "roster_entry_id",
      "candidate_profile_id",
      "previous_session_id",
    ]) {
      expect(recoveryColumns.get(column)).toMatchObject({ is_nullable: "YES" });
    }
  });

  it("widens candidate_profiles_source_check to the four provenance values", async () => {
    const checks = await checksOf("candidate_profiles");
    const sourceCheck = checks.find(
      (row) => row.conname === "candidate_profiles_source_check",
    );
    expect(sourceCheck).toBeDefined();
    for (const value of ["account", "roster", "provisional", "federated"]) {
      expect(sourceCheck!.definition).toContain(`'${value}'`);
    }

    await expect(insertProfile("provisional")).resolves.toEqual(
      expect.any(String),
    );
    await expect(insertProfile("federated")).resolves.toEqual(
      expect.any(String),
    );

    const rejected = await insertProfile("imported").then(
      () => null,
      (err) => err,
    );
    expect(pgCode(rejected)).toBe("23514");
  });

  it("enforces the three recovery locator null-pattern CHECKs", async () => {
    const profileId = await insertProfile("provisional");
    const credentialId = await insertCredential(null);
    const previousSessionId = await insertSession({
      rosterEntry: null,
      candidateProfileId: profileId,
      credentialId,
    });

    // The provisional shape: no roster row, but candidate + previous session
    // are fixed at request time.
    await expect(
      insertRecovery({
        rosterEntry: null,
        candidateProfileId: profileId,
        previousSessionId,
      }),
    ).resolves.toEqual(expect.any(String));

    // The federated proposal shape: all three locators absent until D7.1
    // binds them.
    await expect(
      insertRecovery({
        rosterEntry: null,
        candidateProfileId: null,
        previousSessionId: null,
      }),
    ).resolves.toEqual(expect.any(String));

    // roster non-null ⇒ candidate + previous non-null (roster rows address a
    // materialized profile and a concrete previous session).
    const rosterWithoutCandidate = await insertRecovery({
      rosterEntry: rosterEntryId,
      candidateProfileId: null,
      previousSessionId: null,
    }).then(
      () => null,
      (err) => err,
    );
    expect(pgCode(rosterWithoutCandidate)).toBe("23514");

    // candidate_profile_id and previous_session_id are same-nullness.
    const candidateWithoutPrevious = await insertRecovery({
      rosterEntry: null,
      candidateProfileId: profileId,
      previousSessionId: null,
    }).then(
      () => null,
      (err) => err,
    );
    expect(pgCode(candidateWithoutPrevious)).toBe("23514");

    // approved_at non-null ⇒ previous_session_id non-null.
    const approvedWithoutPrevious = await insertRecovery({
      rosterEntry: null,
      candidateProfileId: null,
      previousSessionId: null,
      approvedAt: new Date(),
    }).then(
      () => null,
      (err) => err,
    );
    expect(pgCode(approvedWithoutPrevious)).toBe("23514");
  });

  it("adds nullable verification_basis and persists an approval basis", async () => {
    const columns = await columnsOf("admission_session_recovery_requests");
    expect(columns.get("verification_basis")).toMatchObject({
      is_nullable: "YES",
      data_type: "text",
    });

    const profileId = await insertProfile("provisional");
    const credentialId = await insertCredential(null);
    const previousSessionId = await insertSession({
      rosterEntry: null,
      candidateProfileId: profileId,
      credentialId,
    });
    const requestId = await insertRecovery({
      rosterEntry: null,
      candidateProfileId: profileId,
      previousSessionId,
      approvedAt: new Date(),
      verificationBasis: "operator verified the consumed ticket",
    });
    const rows = await db.execute<{ verification_basis: string | null }>(sql`
      SELECT verification_basis
      FROM admission_session_recovery_requests
      WHERE id = ${requestId}
    `);
    expect(rows[0]?.verification_basis).toBe(
      "operator verified the consumed ticket",
    );
  });

  it("adds the credential-issued session index for the D2.7 latest-session lookup", async () => {
    const index = await indexOf("admission_sessions_credential_issued_idx");
    expect(index).toBeDefined();
    expect(index!.indexdef).toContain("organization_id");
    expect(index!.indexdef).toContain("created_by_credential_id");
    expect(index!.indexdef).toContain("issued_at DESC");
    expect(index!.indexdef).toContain("id DESC");

    const profileIndex = await indexOf("exam_roster_entries_org_profile_idx");
    expect(profileIndex).toBeDefined();
    expect(profileIndex!.indexdef).toContain("organization_id");
    expect(profileIndex!.indexdef).toContain("candidate_profile_id");
  });

  it("rejects a zero-origin session (SI1 via the D1 grant_origin CHECK from 0056)", async () => {
    const columns = await columnsOf("admission_sessions");
    // ADR-031 D1 (0056): the column relaxed to nullable; the zero-origin
    // impossibility SI1 demanded now comes from admission_sessions_grant_origin.
    expect(columns.get("created_by_credential_id")).toMatchObject({
      is_nullable: "YES",
    });

    const profileId = await insertProfile("provisional");
    const now = new Date();
    const rejected = await db
      .insert(schema.admissionSessions)
      .values({
        id: randomUUID(),
        organizationId: orgId,
        examId,
        rosterEntryId: null as never,
        candidateProfileId: profileId,
        tokenDigest: DIGEST,
        issuedAt: now,
        expiresAt: new Date(now.getTime() + 3_600_000),
        createdByCredentialId: null as never,
        createdAt: now,
        updatedAt: now,
      })
      .then(
        () => null,
        (err) => err,
      );
    // Zero origin (no credential, no launch grant, no roster row) violates
    // the three-branch grant_origin CHECK.
    expect(pgCode(rejected)).toBe("23514");
  });

  it("keeps the Drizzle schema in sync with the migrated columns", () => {
    expect(schema.admissionCredentials.rosterEntryId.notNull).toBe(false);
    expect(schema.admissionSessions.rosterEntryId.notNull).toBe(false);
    expect(schema.admissionSessions.createdByCredentialId.notNull).toBe(false);
    expect(schema.admissionSessionRecoveryRequests.rosterEntryId.notNull).toBe(
      false,
    );
    expect(
      schema.admissionSessionRecoveryRequests.candidateProfileId.notNull,
    ).toBe(false);
    expect(
      schema.admissionSessionRecoveryRequests.previousSessionId.notNull,
    ).toBe(false);
    expect(
      schema.admissionSessionRecoveryRequests.verificationBasis,
    ).toBeDefined();
  });

  it("accepts the existing roster-shaped rows unchanged", async () => {
    const profileId = await insertProfile("roster");
    const credentialId = await insertCredential(rosterEntryId);
    const sessionId = await insertSession({
      rosterEntry: rosterEntryId,
      candidateProfileId: profileId,
      credentialId,
    });
    await expect(
      insertRecovery({
        rosterEntry: rosterEntryId,
        candidateProfileId: profileId,
        previousSessionId: sessionId,
      }),
    ).resolves.toEqual(expect.any(String));
  });
});
