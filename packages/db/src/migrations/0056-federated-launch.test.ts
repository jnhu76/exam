import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { getTableConfig } from "drizzle-orm/pg-core";
import { schema } from "../schema/pg.js";
import { getIsolatedTestDb } from "../testDb.js";
import type { Database } from "../types.js";

/**
 * Migration 0056 — federated-launch storage (ADR-031 D1/D3.1/D5.1/D5.2/D7/
 * D7.1/D13-3..5/D13-7, #645).
 *
 * 0056 lands the Mode D storage half of ADR-031 as one additive migration:
 *
 *   1. five new tables — `external_issuers` (D3.1), `external_identity_bindings`
 *      and `external_identity_rebind_requests` (D5.1), `external_exam_bindings`
 *      (D5.2), `launch_grants` (D7) — each with its `(organization_id, id)`
 *      composite-FK target (D13-7, `<table>_org_id_unique`);
 *   2. `admission_sessions` grows the third grant origin: `launch_grant_id`
 *      (nullable, org-composite FK → launch_grants), `created_by_credential_id`
 *      relaxes to nullable, and `admission_sessions_grant_origin` enforces the
 *      D1 three-branch exclusive-or (roster / provisional / federated), plus
 *      the federated single-active-session partial unique index (D7/D13-3);
 *   3. `admission_session_recovery_requests` grows `requested_by` (nullable),
 *      `handoff_code_digest` (nullable, UNIQUE) and relaxes
 *      `device_token_digest` to nullable (D7.1/D13-4);
 *   4. `candidate_profiles` grows its `(organization_id, id)` composite-FK
 *      target (D13-7);
 *   5. the org-composite FKs are the database premise of the D5.2 draft-delete
 *      protection (deletion must fail with a mapped FK error while an exam is
 *      referenced).
 *
 * P5 ruling (launch_grants column semantics): `iat` and `expires_at` record the
 * LaunchGrant's own `iat`/`exp` claims verbatim; `consumed_at` is the server
 * receive time. Expiry/freshness is judged at verification time (D4.1), never
 * from derived values stored on the row. The migration header documents this;
 * the write-path pinning of column values belongs to the launchGrantRepo
 * tests (a migration test can only assert schema shape).
 *
 * Existing rows are all roster/provisional-shaped and need no data rewrite:
 * `created_by_credential_id` is NOT NULL today (every existing session passes
 * the roster or provisional branch), `launch_grant_id` starts all-NULL, the
 * recovery additions start all-NULL, and the federated partial unique index
 * therefore starts empty.
 */

const MIGRATION_TAG = "0056_federated_launch";
const MIGRATION_FILE = new URL(
  "../../migrations/postgres/0056_federated_launch.sql",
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
  column_default: string | null;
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

describe("0056 federated launch storage", () => {
  let db: Database;
  let cleanup: () => Promise<void>;
  let orgId: string;
  let org2Id: string;
  let userId: string;
  let courseId: string;
  let examId: string;
  let exam2Id: string;
  let examDeleteBindingId: string;
  let examDeleteGrantId: string;
  let rosterEntryId: string;
  let profileId: string;
  let profileFederatedId: string;
  let profileOrg2Id: string;
  let credentialId: string;

  beforeAll(async () => {
    const iso = await getIsolatedTestDb("migration-0056-federated-launch");
    db = iso.db;
    cleanup = iso.cleanup;

    const now = new Date();
    orgId = randomUUID();
    org2Id = randomUUID();
    userId = randomUUID();
    courseId = randomUUID();
    examId = randomUUID();
    exam2Id = randomUUID();
    rosterEntryId = randomUUID();

    await db.insert(schema.organizations).values({
      id: orgId,
      name: "0056 org",
      displayName: "0056 org",
      slug: `m0056-${orgId.slice(0, 8)}`,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(schema.organizations).values({
      id: org2Id,
      name: "0056 org2",
      displayName: "0056 org2",
      slug: `m0056-${org2Id.slice(0, 8)}`,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(schema.users).values({
      id: userId,
      organizationId: orgId,
      username: `m0056-${userId.slice(0, 8)}`,
      passwordHash: "x",
      name: "0056 operator",
      role: "Admin",
      isActive: true,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(schema.courses).values({
      id: courseId,
      organizationId: orgId,
      name: "0056 course",
      code: `M56-${courseId.slice(0, 4)}`,
      description: "",
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(schema.exams).values({
      id: examId,
      organizationId: orgId,
      title: "0056 exam",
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
    // A second organization's exam: org-composite FK negatives bind org1 rows
    // against it and must be rejected (a single-column FK would accept it).
    await db.insert(schema.exams).values({
      id: exam2Id,
      organizationId: org2Id,
      title: "0056 exam org2",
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
      registrationKey: `m0056-${rosterEntryId.slice(0, 8)}`,
      snapshot: { name: "0056 roster candidate" },
      status: "registered",
      createdAt: now,
      updatedAt: now,
    });

    profileId = await insertProfile("account");
    profileFederatedId = await insertProfile("federated");
    profileOrg2Id = await insertProfile("account", org2Id);

    // Dedicated exams for the D5.2 draft-delete-premise proofs: each carries
    // exactly ONE referencing row so the FK that fires is unambiguous.
    examDeleteBindingId = await insertBareExam("0056 exam delete-binding");
    examDeleteGrantId = await insertBareExam("0056 exam delete-grant");

    credentialId = await insertCredential(null);
  }, 120_000);

  afterAll(async () => {
    await cleanup();
  }, 30_000);

  async function columnsOf(tableName: string): Promise<Map<string, ColumnRow>> {
    const rows = (await db.execute(sql`
      SELECT column_name, is_nullable, data_type, column_default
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

  async function fksOf(tableName: string): Promise<ConstraintRow[]> {
    return (await db.execute(sql`
      SELECT conname, pg_get_constraintdef(oid) AS definition
      FROM pg_constraint
      WHERE conrelid = ${sql.raw(`'${tableName}'::regclass`)} AND contype = 'f'
    `)) as unknown as ConstraintRow[];
  }

  // The pg_indexes catalog VIEW expands every index in the database and
  // evaluates pg_get_indexdef per row — each evaluation OPENS the index
  // relation, which races with concurrent per-file schema teardown in
  // parallel workers ("could not open relation with OID ...", XX000). Query
  // pg_index/pg_class scoped to this schema instead, so indexdef only
  // evaluates on this file's own relations.
  async function indexOf(indexName: string): Promise<IndexRow | undefined> {
    const rows = (await db.execute(sql`
      SELECT c.relname AS indexname, pg_get_indexdef(c.oid) AS indexdef
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
      JOIN pg_class t ON t.oid = i.indrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = current_schema() AND c.relname = ${indexName}
      LIMIT 1
    `)) as unknown as IndexRow[];
    return rows[0];
  }

  async function uniqueIndexesOf(tableName: string): Promise<IndexRow[]> {
    const rows = (await db.execute(sql`
      SELECT c.relname AS indexname, pg_get_indexdef(c.oid) AS indexdef
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
      JOIN pg_class t ON t.oid = i.indrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = current_schema() AND t.relname = ${tableName}
        AND i.indisunique
      ORDER BY c.relname
    `)) as unknown as IndexRow[];
    return rows;
  }

  /** First unique index on the table whose definition matches `predicate`. */
  async function uniqueIndexOf(
    tableName: string,
    predicate: (indexdef: string) => boolean,
  ): Promise<IndexRow | undefined> {
    return (await uniqueIndexesOf(tableName)).find((row) =>
      predicate(row.indexdef),
    );
  }

  async function insertProfile(
    source: string,
    organizationId: string = orgId,
  ): Promise<string> {
    const id = randomUUID();
    const now = new Date();
    await db.insert(schema.candidateProfiles).values({
      id,
      organizationId,
      userId: null,
      fields: {},
      source: source as never,
      createdAt: now,
      updatedAt: now,
    });
    return id;
  }

  /** An exam with no other referencing rows, for unambiguous FK proofs. */
  async function insertBareExam(title: string): Promise<string> {
    const id = randomUUID();
    const now = new Date();
    await db.insert(schema.exams).values({
      id,
      organizationId: orgId,
      title,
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
    return id;
  }

  async function insertCredential(rosterEntry: string | null): Promise<string> {
    const id = randomUUID();
    const issuedAt = new Date();
    await db.insert(schema.admissionCredentials).values({
      id,
      organizationId: orgId,
      examId,
      rosterEntryId: rosterEntry as never,
      tokenDigest: DIGEST,
      issuedAt,
      expiresAt: new Date(issuedAt.getTime() + 3_600_000),
      issuedBy: userId,
      operationId: `m0056-${id}`,
      createdAt: issuedAt,
      updatedAt: issuedAt,
    });
    return id;
  }

  /**
   * Raw-SQL session insert: 0056's launch_grant_id column is under test here,
   * so the statement must not route through the (not-yet-widened) Drizzle
   * schema. The D1 three-branch origin shape is passed explicitly.
   */
  async function insertSessionRaw(input: {
    organizationId?: string;
    examId?: string;
    rosterEntry?: string | null;
    candidateProfileId: string;
    credential?: string | null;
    launchGrant?: string | null;
  }): Promise<string> {
    const id = randomUUID();
    // postgres-js binds raw sql`` params by inferred OID; timestamptz binds
    // want text, so raw helpers pass ISO strings (drizzle db.insert serializes
    // Dates itself and keeps Date values).
    const now = new Date().toISOString();
    const expires = new Date(Date.now() + 3_600_000).toISOString();
    await db.execute(sql`
      INSERT INTO admission_sessions (
        id, organization_id, exam_id, roster_entry_id, candidate_profile_id,
        token_digest, issued_at, expires_at, revoked_at, bound_attempt_id,
        created_by_credential_id, launch_grant_id, created_at, updated_at
      ) VALUES (
        ${id}, ${input.organizationId ?? orgId}, ${input.examId ?? examId},
        ${input.rosterEntry ?? null}, ${input.candidateProfileId},
        ${DIGEST}, ${now}, ${expires},
        null, null,
        ${input.credential ?? null}, ${input.launchGrant ?? null}, ${now},
        ${now}
      )
    `);
    return id;
  }

  async function insertIssuer(input: {
    organizationId?: string;
    issuerKey?: string;
    algorithm?: string;
    resultApiKeyDigest?: string | null;
  }): Promise<string> {
    const id = randomUUID();
    const now = new Date().toISOString();
    await db.execute(sql`
      INSERT INTO external_issuers (
        id, organization_id, issuer_key, display_name, algorithm,
        public_key, key_fingerprint, status, allow_jit,
        result_api_key_digest, webhook_endpoint_url, created_at, updated_at
      ) VALUES (
        ${id}, ${input.organizationId ?? orgId},
        ${input.issuerKey ?? `issuer-${id}`}, '0056 issuer',
        ${input.algorithm ?? "RS256"},
        ${"-----BEGIN PUBLIC KEY-----"},
        ${"f".repeat(64)}, 'enabled', false,
        ${input.resultApiKeyDigest ?? null}, null, ${now}, ${now}
      )
    `);
    return id;
  }

  async function insertBinding(input: {
    organizationId?: string;
    issuer: string;
    externalSubject?: string;
    candidateProfileId: string;
    origin?: string;
  }): Promise<string> {
    const id = randomUUID();
    const now = new Date().toISOString();
    await db.execute(sql`
      INSERT INTO external_identity_bindings (
        id, organization_id, issuer_id, external_subject, candidate_profile_id,
        status, origin, created_by, created_at, updated_at
      ) VALUES (
        ${id}, ${input.organizationId ?? orgId}, ${input.issuer},
        ${input.externalSubject ?? `subject-${id}`},
        ${input.candidateProfileId}, 'active',
        ${input.origin ?? "staff"}, ${userId}, ${now}, ${now}
      )
    `);
    return id;
  }

  async function insertRebindRequest(input: {
    organizationId?: string;
    identityBinding: string;
    fromCandidateProfileId: string;
    toCandidateProfileId: string;
  }): Promise<string> {
    const id = randomUUID();
    const now = new Date().toISOString();
    const expires = new Date(Date.now() + 3_600_000).toISOString();
    await db.execute(sql`
      INSERT INTO external_identity_rebind_requests (
        id, organization_id, identity_binding_id, from_candidate_profile_id,
        to_candidate_profile_id, requested_by, requested_at, status, expires_at
      ) VALUES (
        ${id}, ${input.organizationId ?? orgId}, ${input.identityBinding},
        ${input.fromCandidateProfileId}, ${input.toCandidateProfileId},
        ${userId}, ${now}, 'pending',
        ${expires}
      )
    `);
    return id;
  }

  async function insertExamBinding(input: {
    organizationId?: string;
    issuer: string;
    externalExamKey?: string;
    examId?: string;
  }): Promise<string> {
    const id = randomUUID();
    const now = new Date().toISOString();
    await db.execute(sql`
      INSERT INTO external_exam_bindings (
        id, organization_id, issuer_id, external_exam_key, exam_id,
        allow_jit_enrollment, status, created_by, created_at, updated_at
      ) VALUES (
        ${id}, ${input.organizationId ?? orgId}, ${input.issuer},
        ${input.externalExamKey ?? `exam-key-${id}`},
        ${input.examId ?? examId}, false, 'active',
        ${userId}, ${now}, ${now}
      )
    `);
    return id;
  }

  async function insertGrant(input: {
    organizationId?: string;
    issuer: string;
    jti?: string;
    examId?: string;
    candidateProfileId?: string | null;
  }): Promise<string> {
    const id = randomUUID();
    // P5: consumed_at is the server receive time of the (test) insert.
    const receivedAt = Date.now();
    const now = new Date(receivedAt).toISOString();
    const expires = new Date(receivedAt + 300_000).toISOString();
    await db.execute(sql`
      INSERT INTO launch_grants (
        id, organization_id, issuer_id, jti, external_subject,
        external_exam_key, exam_id, candidate_profile_id,
        iat, expires_at, consumed_at
      ) VALUES (
        ${id}, ${input.organizationId ?? orgId}, ${input.issuer},
        ${input.jti ?? `jti-${id}`}, ${`subject-${id}`}, ${`exam-key-${id}`},
        ${input.examId ?? examId}, ${input.candidateProfileId ?? null},
        ${now}, ${expires}, ${now}
      )
    `);
    return id;
  }

  async function insertRecoveryRaw(input: {
    deviceTokenDigest: string | null;
    requestedBy?: string | null;
    handoffCodeDigest?: string | null;
    rosterEntry?: string | null;
    candidateProfileId?: string | null;
    previousSessionId?: string | null;
  }): Promise<string> {
    const id = randomUUID();
    const now = new Date().toISOString();
    const expires = new Date(Date.now() + 3_600_000).toISOString();
    await db.execute(sql`
      INSERT INTO admission_session_recovery_requests (
        id, organization_id, exam_id, roster_entry_id, candidate_profile_id,
        previous_session_id, device_token_digest, requested_by,
        handoff_code_digest, expires_at, created_at, updated_at
      ) VALUES (
        ${id}, ${orgId}, ${examId}, ${input.rosterEntry ?? null},
        ${input.candidateProfileId ?? null}, ${input.previousSessionId ?? null},
        ${input.deviceTokenDigest}, ${input.requestedBy ?? null},
        ${input.handoffCodeDigest ?? null},
        ${expires}, ${now}, ${now}
      )
    `);
    return id;
  }

  it("registers migration 0056 in the journal and ships its SQL file", () => {
    const journal = JSON.parse(readFileSync(JOURNAL_FILE, "utf8")) as {
      entries: Array<Record<string, unknown>>;
    };
    const matches = journal.entries.filter(
      (entry) => entry.tag === MIGRATION_TAG,
    );
    expect(matches).toHaveLength(1);
    expect(matches[0]).toEqual({
      idx: 56,
      version: "7",
      when: 1788900000021,
      tag: MIGRATION_TAG,
      breakpoints: true,
    });
    expect(existsSync(MIGRATION_FILE)).toBe(true);

    // Header contract (0055 style + the P5 ruling): the migration header must
    // carry the ADR reference, the explicit additive-only / no-backfill
    // declaration, and the P5 launch_grants column semantics (iat/expires_at
    // mirror the token claims; consumed_at is the server receive time).
    const headerComments = existsSync(MIGRATION_FILE)
      ? readFileSync(MIGRATION_FILE, "utf8")
          .split("\n")
          .filter((line) => line.trimStart().startsWith("--"))
          .join("\n")
      : "";
    expect(headerComments).toContain("ADR-031");
    expect(headerComments).toMatch(/additive only|no backfill/i);
    expect(headerComments).toMatch(/iat/i);
    expect(headerComments).toMatch(/expires_at/i);
    expect(headerComments).toMatch(/consumed_at/i);
    expect(headerComments).toMatch(/server\s+(receive|接收)/i);
  });

  it("creates the five federation tables with (organization_id, id) composite-fk targets", async () => {
    for (const table of [
      "external_issuers",
      "external_identity_bindings",
      "external_identity_rebind_requests",
      "external_exam_bindings",
      "launch_grants",
    ]) {
      const columns = await columnsOf(table);
      expect(columns.size, `table ${table} must exist`).toBeGreaterThan(0);
      expect(columns.get("id")).toBeDefined();
      expect(columns.get("organization_id")).toMatchObject({
        is_nullable: "NO",
      });
    }

    // D13-7: every new table gets the <table>_org_id_unique composite-FK
    // target, and candidate_profiles finally gets its own (it only had
    // (organization_id, user_id) before).
    for (const indexName of [
      "external_issuers_org_id_unique",
      "external_identity_bindings_org_id_unique",
      "external_identity_rebind_requests_org_id_unique",
      "external_exam_bindings_org_id_unique",
      "launch_grants_org_id_unique",
      "candidate_profiles_org_id_unique",
    ]) {
      const index = await indexOf(indexName);
      expect(index, `${indexName} must exist`).toBeDefined();
      expect(index!.indexdef).toContain("UNIQUE INDEX");
      expect(index!.indexdef).toContain("organization_id");
      expect(index!.indexdef).toContain("id)");
    }
  });

  it("shapes external_issuers per D3.1", async () => {
    const columns = await columnsOf("external_issuers");
    expect(columns.get("issuer_key")).toMatchObject({ is_nullable: "NO" });
    expect(columns.get("display_name")).toMatchObject({ is_nullable: "NO" });
    expect(columns.get("algorithm")).toMatchObject({ is_nullable: "NO" });
    expect(columns.get("public_key")).toMatchObject({ is_nullable: "NO" });
    expect(columns.get("key_fingerprint")).toMatchObject({ is_nullable: "NO" });
    // Overlap window (D3.4): off by default — nullable columns.
    expect(columns.get("previous_public_key")).toMatchObject({
      is_nullable: "YES",
    });
    expect(columns.get("previous_key_expires_at")).toMatchObject({
      is_nullable: "YES",
    });
    expect(columns.get("disabled_at")).toMatchObject({ is_nullable: "YES" });
    expect(columns.get("disabled_by")).toMatchObject({ is_nullable: "YES" });
    expect(columns.get("disabled_key_fingerprint")).toMatchObject({
      is_nullable: "YES",
    });
    // PR-5 columns exist from day one but stay unconsumed until D8 lands.
    expect(columns.get("result_api_key_digest")).toMatchObject({
      is_nullable: "YES",
    });
    expect(columns.get("webhook_endpoint_url")).toMatchObject({
      is_nullable: "YES",
    });
    // E1's first authorization gate defaults to off at the column level.
    expect(columns.get("allow_jit")?.column_default).toContain("false");

    const checks = await checksOf("external_issuers");
    const algorithmCheck = checks.find(
      (row) =>
        row.definition.includes("algorithm") &&
        row.definition.includes("'RS256'") &&
        row.definition.includes("'ES256'"),
    );
    expect(algorithmCheck, "closed-set algorithm CHECK").toBeDefined();
    const hs256 = await insertIssuer({ algorithm: "HS256" }).then(
      () => null,
      (err) => err,
    );
    expect(pgCode(hs256)).toBe("23514");

    // UNIQUE (issuer_key) is deployment-wide, NOT composite with the org
    // (D3.1: the public launch endpoint has no org anchor before the issuer
    // row is resolved, so one iss must not have two readings).
    const issuerKeyUnique = await uniqueIndexOf(
      "external_issuers",
      (indexdef) => indexdef.includes("(issuer_key)"),
    );
    expect(issuerKeyUnique).toBeDefined();
    const sharedKey = `shared-${randomUUID()}`;
    await insertIssuer({ organizationId: orgId, issuerKey: sharedKey });
    const duplicate = await insertIssuer({
      organizationId: org2Id,
      issuerKey: sharedKey,
    }).then(
      () => null,
      (err) => err,
    );
    expect(pgCode(duplicate)).toBe("23505");

    // allow_jit defaults to false (E1's first authorization gate).
    const issuerId = await insertIssuer({});
    const allowJit = (await db.execute(sql`
      SELECT allow_jit FROM external_issuers WHERE id = ${issuerId}
    `)) as unknown as Array<{ allow_jit: boolean }>;
    expect(allowJit[0]?.allow_jit).toBe(false);

    // result_api_key_digest: partial UNIQUE WHERE NOT NULL — one digest must
    // not hang on two issuers, while absent digests stay unbounded.
    const digest = "d".repeat(64);
    await insertIssuer({ resultApiKeyDigest: digest });
    const digestDuplicate = await insertIssuer({
      resultApiKeyDigest: digest,
    }).then(
      () => null,
      (err) => err,
    );
    expect(pgCode(digestDuplicate)).toBe("23505");
    const digestIndex = await uniqueIndexOf(
      "external_issuers",
      (indexdef) =>
        indexdef.includes("result_api_key_digest") &&
        indexdef.includes("IS NOT NULL"),
    );
    expect(digestIndex).toBeDefined();
    await insertIssuer({ resultApiKeyDigest: null });
    await insertIssuer({ resultApiKeyDigest: null });
  });

  it("shapes external_identity_bindings per D5.1", async () => {
    const columns = await columnsOf("external_identity_bindings");
    expect(columns.get("external_subject")).toMatchObject({
      is_nullable: "NO",
    });
    expect(columns.get("candidate_profile_id")).toMatchObject({
      is_nullable: "NO",
    });
    expect(columns.get("revoked_at")).toMatchObject({ is_nullable: "YES" });
    expect(columns.get("revoked_by")).toMatchObject({ is_nullable: "YES" });
    expect(columns.get("created_by")).toBeDefined();

    const checks = await checksOf("external_identity_bindings");
    const originCheck = checks.find(
      (row) =>
        row.definition.includes("origin") &&
        row.definition.includes("'staff'") &&
        row.definition.includes("'jit'"),
    );
    expect(originCheck, "closed-set origin CHECK").toBeDefined();
    const badOrigin = await insertBinding({
      issuer: randomUUID(),
      candidateProfileId: profileId,
      origin: "imported",
    }).then(
      () => null,
      (err) => err,
    );
    expect(pgCode(badOrigin)).toBe("23514");

    // Both references are org-composite FKs (D5.1): a binding row of org1
    // cannot point at an issuer or a profile that belongs to org2.
    const issuerOrg1 = await insertIssuer({});
    const issuerOrg2 = await insertIssuer({ organizationId: org2Id });
    const crossIssuer = await insertBinding({
      issuer: issuerOrg2,
      candidateProfileId: profileId,
    }).then(
      () => null,
      (err) => err,
    );
    expect(pgCode(crossIssuer)).toBe("23503");
    const crossProfile = await insertBinding({
      issuer: issuerOrg1,
      candidateProfileId: profileOrg2Id,
    }).then(
      () => null,
      (err) => err,
    );
    expect(pgCode(crossProfile)).toBe("23503");
    const fks = await fksOf("external_identity_bindings");
    const issuerFk = fks.find(
      (row) =>
        row.definition.includes("issuer_id") &&
        row.definition.includes("external_issuers") &&
        row.definition.includes("organization_id"),
    );
    expect(issuerFk).toBeDefined();
    const profileFk = fks.find(
      (row) =>
        row.definition.includes("candidate_profile_id") &&
        row.definition.includes("candidate_profiles") &&
        row.definition.includes("organization_id"),
    );
    expect(profileFk).toBeDefined();

    // Rule 1: one external identity maps to at most ONE candidate while
    // active; revoking frees the mapping.
    const subject = `subject-${randomUUID()}`;
    const first = await insertBinding({
      issuer: issuerOrg1,
      externalSubject: subject,
      candidateProfileId: profileId,
    });
    const subjectCollision = await insertBinding({
      issuer: issuerOrg1,
      externalSubject: subject,
      candidateProfileId: profileFederatedId,
    }).then(
      () => null,
      (err) => err,
    );
    expect(pgCode(subjectCollision)).toBe("23505");
    await db.execute(sql`
      UPDATE external_identity_bindings
      SET status = 'revoked', revoked_at = now(), revoked_by = ${userId}
      WHERE id = ${first}
    `);
    await insertBinding({
      issuer: issuerOrg1,
      externalSubject: subject,
      candidateProfileId: profileFederatedId,
    });

    // Rule 2: one candidate holds at most one external identity PER ISSUER;
    // a second issuer's namespace is independent.
    const profileCollision = await insertBinding({
      issuer: issuerOrg1,
      externalSubject: `subject-${randomUUID()}`,
      candidateProfileId: profileFederatedId,
    }).then(
      () => null,
      (err) => err,
    );
    expect(pgCode(profileCollision)).toBe("23505");
    const issuerOrg3 = await insertIssuer({});
    await insertBinding({
      issuer: issuerOrg3,
      externalSubject: `subject-${randomUUID()}`,
      candidateProfileId: profileFederatedId,
    });

    const subjectUnique = await uniqueIndexOf(
      "external_identity_bindings",
      (indexdef) =>
        indexdef.includes("external_subject") &&
        indexdef.includes("status") &&
        indexdef.includes("'active'"),
    );
    expect(subjectUnique).toBeDefined();
    const profileUnique = await uniqueIndexOf(
      "external_identity_bindings",
      (indexdef) =>
        indexdef.includes("candidate_profile_id") &&
        indexdef.includes("status") &&
        indexdef.includes("'active'"),
    );
    expect(profileUnique).toBeDefined();
  });

  it("shapes external_identity_rebind_requests per D5.1", async () => {
    const columns = await columnsOf("external_identity_rebind_requests");
    for (const column of [
      "identity_binding_id",
      "from_candidate_profile_id",
      "to_candidate_profile_id",
      "requested_by",
      "requested_at",
      "status",
      "approved_by",
      "approved_at",
      "expires_at",
    ]) {
      expect(columns.get(column), `column ${column}`).toBeDefined();
    }

    const issuer = await insertIssuer({});
    const binding = await insertBinding({
      issuer,
      candidateProfileId: profileId,
    });

    const checks = await checksOf("external_identity_rebind_requests");
    const fromToCheck = checks.find(
      (row) =>
        row.definition.includes("from_candidate_profile_id") &&
        row.definition.includes("to_candidate_profile_id"),
    );
    expect(fromToCheck, "from <> to CHECK").toBeDefined();
    const sameProfile = await insertRebindRequest({
      identityBinding: binding,
      fromCandidateProfileId: profileId,
      toCandidateProfileId: profileId,
    }).then(
      () => null,
      (err) => err,
    );
    expect(pgCode(sameProfile)).toBe("23514");

    // All three reference columns are org-composite FKs: an org1 request row
    // cannot reference a binding owned by org2.
    const issuerOrg2 = await insertIssuer({ organizationId: org2Id });
    const bindingOrg2 = await insertBinding({
      organizationId: org2Id,
      issuer: issuerOrg2,
      candidateProfileId: profileOrg2Id,
    });
    const crossBinding = await insertRebindRequest({
      identityBinding: bindingOrg2,
      fromCandidateProfileId: profileId,
      toCandidateProfileId: profileFederatedId,
    }).then(
      () => null,
      (err) => err,
    );
    expect(pgCode(crossBinding)).toBe("23503");
    const fks = await fksOf("external_identity_rebind_requests");
    const bindingFk = fks.find(
      (row) =>
        row.definition.includes("identity_binding_id") &&
        row.definition.includes("external_identity_bindings"),
    );
    expect(bindingFk).toBeDefined();
    expect(bindingFk!.definition).toContain("organization_id");
    const fromFk = fks.find((row) =>
      row.definition.includes("from_candidate_profile_id"),
    );
    expect(fromFk).toBeDefined();
    const toFk = fks.find((row) =>
      row.definition.includes("to_candidate_profile_id"),
    );
    expect(toFk).toBeDefined();

    // At most one pending request per binding (D13-5).
    await insertRebindRequest({
      identityBinding: binding,
      fromCandidateProfileId: profileId,
      toCandidateProfileId: profileFederatedId,
    });
    const pendingCollision = await insertRebindRequest({
      identityBinding: binding,
      fromCandidateProfileId: profileId,
      toCandidateProfileId: profileFederatedId,
    }).then(
      () => null,
      (err) => err,
    );
    expect(pgCode(pendingCollision)).toBe("23505");
    const pendingUnique = await uniqueIndexOf(
      "external_identity_rebind_requests",
      (indexdef) =>
        indexdef.includes("identity_binding_id") &&
        indexdef.includes("status") &&
        indexdef.includes("'pending'"),
    );
    expect(pendingUnique).toBeDefined();

    // expires_at defaults to 15 minutes (D5.1). A fresh binding on a free
    // (issuer, profile) pair: the earlier block already occupies `binding`'s
    // single pending slot and profileId's active slot for this issuer.
    const defaultBinding = await insertBinding({
      issuer,
      candidateProfileId: profileFederatedId,
    });
    const defaultedId = randomUUID();
    const now = new Date().toISOString();
    await db.execute(sql`
      INSERT INTO external_identity_rebind_requests (
        id, organization_id, identity_binding_id, from_candidate_profile_id,
        to_candidate_profile_id, requested_by, requested_at, status
      ) VALUES (
        ${defaultedId}, ${orgId}, ${defaultBinding}, ${profileId},
        ${profileFederatedId}, ${userId}, ${now}, 'pending'
      )
    `);
    const rows = (await db.execute(sql`
      SELECT requested_at, expires_at
      FROM external_identity_rebind_requests
      WHERE id = ${defaultedId}
    `)) as unknown as Array<{ requested_at: Date; expires_at: Date }>;
    const requestedAt = new Date(rows[0]!.requested_at).getTime();
    const expiresAt = new Date(rows[0]!.expires_at).getTime();
    const fifteenMinutes = 15 * 60 * 1000;
    expect(Math.abs(expiresAt - (requestedAt + fifteenMinutes))).toBeLessThan(
      5_000,
    );
  });

  it("shapes external_exam_bindings per D5.2", async () => {
    const columns = await columnsOf("external_exam_bindings");
    expect(columns.get("external_exam_key")).toMatchObject({
      is_nullable: "NO",
    });
    expect(columns.get("exam_id")).toMatchObject({ is_nullable: "NO" });
    expect(columns.get("created_by")).toBeDefined();
    expect(columns.get("revoked_at")).toMatchObject({ is_nullable: "YES" });
    expect(columns.get("revoked_by")).toMatchObject({ is_nullable: "YES" });

    const checks = await checksOf("external_exam_bindings");
    const keyLengthCheck = checks.find(
      (row) =>
        row.definition.includes("external_exam_key") &&
        row.definition.includes("200"),
    );
    expect(keyLengthCheck, "external_exam_key 1-200 CHECK").toBeDefined();
    const issuer = await insertIssuer({});
    const oversized = await insertExamBinding({
      issuer,
      externalExamKey: "k".repeat(201),
    }).then(
      () => null,
      (err) => err,
    );
    expect(pgCode(oversized)).toBe("23514");

    // allow_jit_enrollment defaults to false (E1's second authorization gate).
    const issuerForDefault = await insertIssuer({});
    const defaultId = randomUUID();
    const now = new Date().toISOString();
    await db.execute(sql`
      INSERT INTO external_exam_bindings (
        id, organization_id, issuer_id, external_exam_key, exam_id,
        status, created_by, created_at, updated_at
      ) VALUES (
        ${defaultId}, ${orgId}, ${issuerForDefault}, ${`key-${defaultId}`},
        ${examId}, 'active', ${userId}, ${now}, ${now}
      )
    `);
    const allowJit = (await db.execute(sql`
      SELECT allow_jit_enrollment FROM external_exam_bindings
      WHERE id = ${defaultId}
    `)) as unknown as Array<{ allow_jit_enrollment: boolean }>;
    expect(allowJit[0]?.allow_jit_enrollment).toBe(false);

    // The exam reference is an org-composite FK: org1 cannot bind org2's exam.
    const crossExam = await insertExamBinding({
      issuer,
      examId: exam2Id,
    }).then(
      () => null,
      (err) => err,
    );
    expect(pgCode(crossExam)).toBe("23503");
    const examFk = (await fksOf("external_exam_bindings")).find(
      (row) =>
        row.definition.includes("exam_id") &&
        row.definition.includes("exams") &&
        row.definition.includes("organization_id"),
    );
    expect(examFk).toBeDefined();

    // Rule 1: one (issuer, external_exam_key) is active for at most one exam;
    // revoking frees the key. Rule 2: one issuer holds at most one active
    // binding per exam, regardless of key.
    const key = `exam-key-${randomUUID()}`;
    const first = await insertExamBinding({ issuer, externalExamKey: key });
    const keyCollision = await insertExamBinding({
      issuer,
      externalExamKey: key,
      examId: examDeleteBindingId,
    }).then(
      () => null,
      (err) => err,
    );
    expect(pgCode(keyCollision)).toBe("23505");
    const examCollision = await insertExamBinding({
      issuer,
      externalExamKey: `exam-key-${randomUUID()}`,
    }).then(
      () => null,
      (err) => err,
    );
    expect(pgCode(examCollision)).toBe("23505");
    await db.execute(sql`
      UPDATE external_exam_bindings
      SET status = 'revoked', revoked_at = now(), revoked_by = ${userId}
      WHERE id = ${first}
    `);
    await insertExamBinding({
      issuer,
      externalExamKey: key,
      examId: examDeleteBindingId,
    });
    const keyUnique = await uniqueIndexOf(
      "external_exam_bindings",
      (indexdef) =>
        indexdef.includes("external_exam_key") &&
        indexdef.includes("status") &&
        indexdef.includes("'active'"),
    );
    expect(keyUnique).toBeDefined();
    const examUnique = await uniqueIndexOf(
      "external_exam_bindings",
      (indexdef) =>
        indexdef.includes("exam_id") &&
        indexdef.includes("status") &&
        indexdef.includes("'active'"),
    );
    expect(examUnique).toBeDefined();

    // D5.2 draft-delete protection, database premise: an exam referenced by
    // an active binding must refuse deletion with a FK error (the route maps
    // it to 409). This exam carries ONLY the binding reference.
    const deleteErr = await db
      .execute(sql`DELETE FROM exams WHERE id = ${examDeleteBindingId}`)
      .then(
        () => null,
        (err) => err,
      );
    expect(pgCode(deleteErr)).toBe("23503");
  });

  it("shapes launch_grants per D7", async () => {
    const columns = await columnsOf("launch_grants");
    for (const column of [
      "issuer_id",
      "jti",
      "external_subject",
      "external_exam_key",
      "exam_id",
      "iat",
      "expires_at",
      "consumed_at",
    ]) {
      expect(columns.get(column), `column ${column}`).toMatchObject({
        is_nullable: "NO",
      });
    }
    // candidate_profile_id is nullable AT INSERT and is pinned within the
    // launch transaction (the JIT exception). There is NO session_id: the
    // session row points back at the grant (D7).
    expect(columns.get("candidate_profile_id")).toMatchObject({
      is_nullable: "YES",
    });
    expect(columns.get("session_id")).toBeUndefined();

    const issuer = await insertIssuer({});

    // UNIQUE (issuer_id, jti) is THE replay-arbitration authority (D7): the
    // second launch with the same jti must lose at the database, not in code.
    const jti = `jti-${randomUUID()}`;
    await insertGrant({ issuer, jti });
    const replay = await insertGrant({ issuer, jti }).then(
      () => null,
      (err) => err,
    );
    expect(pgCode(replay)).toBe("23505");

    // The exam reference is an org-composite FK: org1 cannot record a grant
    // against org2's exam (D5.2 draft-delete protection premise).
    const crossExam = await insertGrant({ issuer, examId: exam2Id }).then(
      () => null,
      (err) => err,
    );
    expect(pgCode(crossExam)).toBe("23503");
    const examFk = (await fksOf("launch_grants")).find(
      (row) =>
        row.definition.includes("exam_id") &&
        row.definition.includes("exams") &&
        row.definition.includes("organization_id"),
    );
    expect(examFk).toBeDefined();

    // ...and the same premise fires on deletion: the exam referenced only by
    // the grant must refuse deletion with a FK error.
    await insertGrant({ issuer, examId: examDeleteGrantId });
    const deleteErr = await db
      .execute(sql`DELETE FROM exams WHERE id = ${examDeleteGrantId}`)
      .then(
        () => null,
        (err) => err,
      );
    expect(pgCode(deleteErr)).toBe("23503");

    // UNIQUE (organization_id, id) target exists (D13-7).
    const orgTarget = await indexOf("launch_grants_org_id_unique");
    expect(orgTarget).toBeDefined();
    expect(orgTarget!.indexdef).toContain("UNIQUE INDEX");
  });

  it("adds launch_grant_id and the three-branch grant_origin CHECK to admission_sessions", async () => {
    const columns = await columnsOf("admission_sessions");
    expect(columns.get("launch_grant_id")).toMatchObject({
      is_nullable: "YES",
    });
    // D1: created_by_credential_id relaxes to nullable — the federated branch
    // has no credential.
    expect(columns.get("created_by_credential_id")).toMatchObject({
      is_nullable: "YES",
    });

    const grantFk = (await fksOf("admission_sessions")).find(
      (row) =>
        row.definition.includes("launch_grant_id") &&
        row.definition.includes("launch_grants"),
    );
    expect(grantFk, "org-composite FK to launch_grants").toBeDefined();
    expect(grantFk!.definition).toContain("organization_id");

    const checks = await checksOf("admission_sessions");
    const grantOrigin = checks.find(
      (row) => row.conname === "admission_sessions_grant_origin",
    );
    expect(grantOrigin, "admission_sessions_grant_origin CHECK").toBeDefined();
    for (const column of [
      "roster_entry_id",
      "created_by_credential_id",
      "launch_grant_id",
    ]) {
      expect(grantOrigin!.definition).toContain(column);
    }

    // The three branches are exactly-once (D1).
    const issuer = await insertIssuer({});
    const grant = await insertGrant({ issuer, candidateProfileId: profileId });

    const rosterSession = await insertSessionRaw({
      rosterEntry: rosterEntryId,
      candidateProfileId: profileId,
      credential: credentialId,
    });
    expect(rosterSession).toEqual(expect.any(String));
    const provisionalSession = await insertSessionRaw({
      rosterEntry: null,
      candidateProfileId: profileFederatedId,
      credential: credentialId,
    });
    expect(provisionalSession).toEqual(expect.any(String));
    const federatedSession = await insertSessionRaw({
      rosterEntry: null,
      candidateProfileId: profileFederatedId,
      credential: null,
      launchGrant: grant,
    });
    expect(federatedSession).toEqual(expect.any(String));

    // Existing-data safety (D1/D13-3): every non-federated row carries its
    // credential origin and a NULL grant — the three-branch CHECK accepts
    // them unchanged and the new column starts all-NULL (no backfill).
    const origins = (await db.execute(sql`
      SELECT launch_grant_id, created_by_credential_id
      FROM admission_sessions
      WHERE id IN (${rosterSession}, ${provisionalSession})
    `)) as unknown as Array<{
      launch_grant_id: string | null;
      created_by_credential_id: string | null;
    }>;
    expect(origins).toHaveLength(2);
    for (const row of origins) {
      expect(row.launch_grant_id).toBeNull();
      expect(row.created_by_credential_id).not.toBeNull();
    }

    // Zero-origin and two-origin sessions are structurally impossible.
    const zeroOrigin = await insertSessionRaw({
      rosterEntry: null,
      candidateProfileId: profileFederatedId,
      credential: null,
    }).then(
      () => null,
      (err) => err,
    );
    expect(pgCode(zeroOrigin)).toBe("23514");
    const twoOrigins = await insertSessionRaw({
      rosterEntry: null,
      candidateProfileId: profileFederatedId,
      credential: credentialId,
      launchGrant: grant,
    }).then(
      () => null,
      (err) => err,
    );
    expect(pgCode(twoOrigins)).toBe("23514");
    const rosterWithGrant = await insertSessionRaw({
      rosterEntry: rosterEntryId,
      candidateProfileId: profileId,
      credential: null,
      launchGrant: grant,
    }).then(
      () => null,
      (err) => err,
    );
    expect(pgCode(rosterWithGrant)).toBe("23514");

    // The grant reference is pinned to the same organization. A profile
    // without an active federated session keeps the partial unique index out
    // of the way so the org-composite FK is what fires.
    const phantomGrant = await insertSessionRaw({
      rosterEntry: null,
      candidateProfileId: profileId,
      credential: null,
      launchGrant: randomUUID(),
    }).then(
      () => null,
      (err) => err,
    );
    expect(pgCode(phantomGrant)).toBe("23503");
  });

  it("enforces the federated single-active-session partial unique index", async () => {
    // (organization_id, exam_id, candidate_profile_id)
    //   WHERE launch_grant_id IS NOT NULL AND revoked_at IS NULL  (D7/D13-3)
    const index = await uniqueIndexOf(
      "admission_sessions",
      (indexdef) =>
        indexdef.includes("launch_grant_id IS NOT NULL") &&
        indexdef.includes("revoked_at IS NULL") &&
        indexdef.includes("candidate_profile_id") &&
        indexdef.includes("exam_id"),
    );
    expect(index).toBeDefined();
    expect(index!.indexdef).toContain("UNIQUE INDEX");
    expect(index!.indexdef).toContain("organization_id");

    const issuer = await insertIssuer({});
    const grantOne = await insertGrant({
      issuer,
      candidateProfileId: profileId,
    });
    const grantTwo = await insertGrant({
      issuer,
      candidateProfileId: profileId,
    });
    const grantThree = await insertGrant({
      issuer,
      candidateProfileId: profileId,
    });

    const active = await insertSessionRaw({
      candidateProfileId: profileId,
      launchGrant: grantOne,
    });
    const successor = await insertSessionRaw({
      candidateProfileId: profileId,
      launchGrant: grantTwo,
    }).then(
      () => null,
      (err) => err,
    );
    expect(pgCode(successor)).toBe("23505");

    // Relaunch after explicit revocation frees the slot (latest launch wins).
    await db.execute(sql`
      UPDATE admission_sessions SET revoked_at = now() WHERE id = ${active}
    `);
    const relaunch = await insertSessionRaw({
      candidateProfileId: profileId,
      launchGrant: grantThree,
    });
    expect(relaunch).toEqual(expect.any(String));

    // The index starts empty and stays out of non-federated rows' way: two
    // roster sessions for the same (org, exam, profile) coexist.
    const credentialTwo = await insertCredential(null);
    await insertSessionRaw({
      rosterEntry: rosterEntryId,
      candidateProfileId: profileFederatedId,
      credential: credentialId,
    });
    await insertSessionRaw({
      rosterEntry: rosterEntryId,
      candidateProfileId: profileFederatedId,
      credential: credentialTwo,
    });
  });

  it("relaxes admission_session_recovery_requests for the D7.1 handoff", async () => {
    const columns = await columnsOf("admission_session_recovery_requests");
    expect(columns.get("requested_by")).toMatchObject({ is_nullable: "YES" });
    expect(columns.get("handoff_code_digest")).toMatchObject({
      is_nullable: "YES",
    });
    // D13-4: device_token_digest relaxes to nullable (empty at proposal time,
    // written back at device initiation).
    expect(columns.get("device_token_digest")).toMatchObject({
      is_nullable: "YES",
    });

    // The federated proposal shape: staff-proposed row with requested_by +
    // handoff digest, NO device digest yet, all three locators empty (the
    // 0055 locator CHECKs already accept this shape). P4: only the SHA-256
    // digest is stored; the raw code never persists.
    const handoffDigest = "c".repeat(64);
    const proposal = await insertRecoveryRaw({
      deviceTokenDigest: null,
      requestedBy: userId,
      handoffCodeDigest: handoffDigest,
    });
    expect(proposal).toEqual(expect.any(String));

    // The roster/provisional shapes keep requested_by/handoff_code_digest
    // NULL — PostgreSQL UNIQUE tolerates the NULLs.
    const rosterRequest = await insertRecoveryRaw({
      deviceTokenDigest: "b".repeat(64),
    });
    expect(rosterRequest).toEqual(expect.any(String));

    // handoff_code_digest is UNIQUE across non-null values.
    const handoffCollision = await insertRecoveryRaw({
      deviceTokenDigest: null,
      requestedBy: userId,
      handoffCodeDigest: handoffDigest,
    }).then(
      () => null,
      (err) => err,
    );
    expect(pgCode(handoffCollision)).toBe("23505");
    const handoffUnique = await uniqueIndexOf(
      "admission_session_recovery_requests",
      (indexdef) => indexdef.includes("handoff_code_digest"),
    );
    expect(handoffUnique).toBeDefined();
    expect(handoffUnique!.indexdef).toContain("UNIQUE INDEX");

    // The 64-char device digest CHECK still evaluates NULL to "pass" and the
    // char_length invariant still rejects short digests.
    const shortDigest = await insertRecoveryRaw({
      deviceTokenDigest: "short",
    }).then(
      () => null,
      (err) => err,
    );
    expect(pgCode(shortDigest)).toBe("23514");
  });

  it("keeps the Drizzle schema in sync with the migrated tables and columns", () => {
    expect(schema.externalIssuers).toBeDefined();
    expect(schema.externalIdentityBindings).toBeDefined();
    expect(schema.externalIdentityRebindRequests).toBeDefined();
    expect(schema.externalExamBindings).toBeDefined();
    expect(schema.launchGrants).toBeDefined();
    expect(schema.admissionSessions.launchGrantId).toBeDefined();
    expect(schema.admissionSessions.createdByCredentialId.notNull).toBe(false);
    expect(schema.admissionSessionRecoveryRequests.requestedBy).toBeDefined();
    expect(
      schema.admissionSessionRecoveryRequests.handoffCodeDigest,
    ).toBeDefined();
    expect(
      schema.admissionSessionRecoveryRequests.deviceTokenDigest.notNull,
    ).toBe(false);

    // The D7.1 handoff digest UNIQUE must exist on BOTH sides: the migration
    // created it in SQL and the Drizzle schema declares it — an undeclared
    // index would be read as drift and dropped by drizzle-kit push/generate.
    const recoveryIndexNames = getTableConfig(
      schema.admissionSessionRecoveryRequests,
    ).indexes.map((index) => index.config.name);
    expect(recoveryIndexNames).toContain(
      "admission_session_recovery_requests_handoff_code_digest_unique",
    );
  });
});
