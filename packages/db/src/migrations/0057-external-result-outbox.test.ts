import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { getTableConfig } from "drizzle-orm/pg-core";
import { schema } from "../schema/pg.js";
import { getIsolatedTestDb } from "../testDb.js";
import type { Database } from "../types.js";

/**
 * Migration 0057 — external_result_outbox storage (ADR-031 D8.4/D13-5/
 * D13-7, #645).
 *
 * 0057 lands the external-result delivery outbox as one additive migration:
 * a single new table whose state machine and constraints mirror the email
 * outbox (ADR-031 D8.4: 状态机与约束同构于邮件 Outbox) plus the two
 * delivery-specific extensions D8.4 freezes:
 *
 *   1. the delivery identity IS the six-column UNIQUE key
 *      (organization_id, issuer_id, external_exam_key, external_subject,
 *      attempt_no, result_version) — D8.3 rules out a separate hash or
 *      idempotency-key column, and the row id doubles as the deliveryId
 *      (the Webhook JWS jti), so there is no attempt_id column either;
 *   2. the status set closes over email's five values plus 'cancelled',
 *      which must carry a closed-set cancel_reason
 *      ('exam_binding_revoked' | 'identity_binding_unbound') and never a
 *      delivery lock;
 *   3. the worker indexes mirror email_outbox's claim/recovery shapes plus
 *      a partial per-issuer in-flight count (the D8.4 claim-side
 *      concurrency cap);
 *   4. D13-7 does NOT list this table as an org-composite-FK target (no
 *      table references it), so unlike its 0056 siblings it must NOT grow
 *      an (organization_id, id) unique index.
 *
 * SQL types follow the repository convention evidenced by 0056 and every
 * preceding table: key columns are text carrying UUID values (the D8.4
 * "id uuid" annotation names the identifier format — deliveryId = JWS
 * jti — not a native uuid column type). last_status_code is pinned for
 * existence and nullability only; D8.4 fixes neither its SQL type nor any
 * column default.
 *
 * Existing rows are unaffected: the table starts empty (additive only; no
 * backfill), so no stored row can violate the new CHECKs.
 */

const MIGRATION_TAG = "0057_external_result_outbox";
const MIGRATION_FILE = new URL(
  "../../migrations/postgres/0057_external_result_outbox.sql",
  import.meta.url,
);
const JOURNAL_FILE = new URL(
  "../../migrations/postgres/meta/_journal.json",
  import.meta.url,
);
const SUBJECT = "subject-0057";
const EXAM_KEY = "exam-key-0057";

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

type OutboxOverrides = {
  organizationId?: string;
  issuerId?: string;
  externalSubject?: string;
  externalExamKey?: string;
  attemptNo?: number;
  resultVersion?: number;
  status?: string;
  attemptCount?: number;
  maxAttempts?: number;
  lockedAt?: string | null;
  lockedBy?: string | null;
  nextAttemptAt?: string | null;
  sentAt?: string | null;
  lastError?: string | null;
  cancelReason?: string | null;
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

describe("0057 external result outbox", () => {
  let db: Database;
  let cleanup: () => Promise<void>;
  let orgId: string;
  let org2Id: string;
  let issuerId: string;
  let issuerOrg2Id: string;

  beforeAll(async () => {
    const iso = await getIsolatedTestDb(
      "migration-0057-external-result-outbox",
    );
    db = iso.db;
    cleanup = iso.cleanup;

    const now = new Date();
    orgId = randomUUID();
    org2Id = randomUUID();
    await db.insert(schema.organizations).values({
      id: orgId,
      name: "0057 org",
      displayName: "0057 org",
      slug: `m0057-${orgId.slice(0, 8)}`,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(schema.organizations).values({
      id: org2Id,
      name: "0057 org2",
      displayName: "0057 org2",
      slug: `m0057-${org2Id.slice(0, 8)}`,
      createdAt: now,
      updatedAt: now,
    });
    issuerId = await insertIssuer({ organizationId: orgId });
    issuerOrg2Id = await insertIssuer({ organizationId: org2Id });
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
  async function indexesOf(tableName: string): Promise<IndexRow[]> {
    const rows = (await db.execute(sql`
      SELECT c.relname AS indexname, pg_get_indexdef(c.oid) AS indexdef
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
      JOIN pg_class t ON t.oid = i.indrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = current_schema() AND t.relname = ${tableName}
      ORDER BY c.relname
    `)) as unknown as IndexRow[];
    return rows;
  }

  async function indexOf(
    tableName: string,
    predicate: (indexdef: string) => boolean,
  ): Promise<IndexRow | undefined> {
    return (await indexesOf(tableName)).find((row) => predicate(row.indexdef));
  }

  /** First unique index on the table whose definition matches `predicate`. */
  async function uniqueIndexOf(
    tableName: string,
    predicate: (indexdef: string) => boolean,
  ): Promise<IndexRow | undefined> {
    return (await indexesOf(tableName)).find(
      (row) => row.indexdef.includes("UNIQUE") && predicate(row.indexdef),
    );
  }

  async function insertIssuer(input: {
    organizationId?: string;
    issuerKey?: string;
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
        ${input.issuerKey ?? `issuer-${id}`}, '0057 issuer',
        'RS256',
        ${"-----BEGIN PUBLIC KEY-----"},
        ${"f".repeat(64)}, 'enabled', false,
        null, null, ${now}, ${now}
      )
    `);
    return id;
  }

  /**
   * Raw-SQL insert of one outbox row; resolves with the thrown PostgreSQL
   * error (null on success) so probes can assert the database's verdict.
   * Raw SQL keeps the row shape under test independent of the Drizzle table
   * binding (same discipline as 0056's session/issuer helpers).
   */
  async function tryInsertOutbox(
    overrides: OutboxOverrides = {},
  ): Promise<unknown> {
    const id = randomUUID();
    const now = new Date().toISOString();
    // A fresh identity per probe: every state-machine probe is its own
    // delivery row; the identity test pins one fixed tuple explicitly.
    const subject = overrides.externalSubject ?? `subject-${id}`;
    const examKey = overrides.externalExamKey ?? `exam-key-${id}`;
    const payload = JSON.stringify({
      schemaVersion: 1,
      issuer: "issuer-0057",
      externalSubject: subject,
      externalExamKey: examKey,
      attemptNo: overrides.attemptNo ?? 1,
      totalScore: 88,
      passed: true,
      resultVersion: overrides.resultVersion ?? 1,
      completedAt: now,
    });
    try {
      await db.execute(sql`
        INSERT INTO external_result_outbox (
          id, organization_id, issuer_id, payload,
          external_subject, external_exam_key, attempt_no, result_version,
          status, attempt_count, max_attempts,
          locked_at, locked_by, next_attempt_at, sent_at,
          last_status_code, last_error, cancel_reason, created_at, updated_at
        ) VALUES (
          ${id}, ${overrides.organizationId ?? orgId},
          ${overrides.issuerId ?? issuerId},
          ${payload}::jsonb,
          ${subject}, ${examKey},
          ${overrides.attemptNo ?? 1}, ${overrides.resultVersion ?? 1},
          ${overrides.status ?? "pending"}, ${overrides.attemptCount ?? 0},
          ${overrides.maxAttempts ?? 24},
          ${overrides.lockedAt ?? null}, ${overrides.lockedBy ?? null},
          ${overrides.nextAttemptAt ?? null}, ${overrides.sentAt ?? null},
          null, ${overrides.lastError ?? null}, ${overrides.cancelReason ?? null},
          ${now}, ${now}
        )
      `);
      return null;
    } catch (err) {
      return err;
    }
  }

  it("registers migration 0057 in the journal and ships its SQL file", () => {
    const journal = JSON.parse(readFileSync(JOURNAL_FILE, "utf8")) as {
      entries: Array<Record<string, unknown>>;
    };
    const matches = journal.entries.filter(
      (entry) => entry.tag === MIGRATION_TAG,
    );
    expect(matches).toHaveLength(1);
    expect(matches[0]).toEqual({
      idx: 57,
      version: "7",
      when: 1788900000022,
      tag: MIGRATION_TAG,
      breakpoints: true,
    });
    expect(existsSync(MIGRATION_FILE)).toBe(true);

    // Header contract (0056 style): ADR reference, the D8.4 decision anchor,
    // the issue, and the explicit additive-only / empty-start declaration.
    const headerComments = existsSync(MIGRATION_FILE)
      ? readFileSync(MIGRATION_FILE, "utf8")
          .split("\n")
          .filter((line) => line.trimStart().startsWith("--"))
          .join("\n")
      : "";
    expect(headerComments).toContain("ADR-031");
    expect(headerComments).toContain("D8.4");
    expect(headerComments).toMatch(/D13/);
    expect(headerComments).toContain("#645");
    expect(headerComments).toMatch(/additive only|no backfill/i);
    expect(headerComments).toMatch(/empty/i);
  });

  it("creates external_result_outbox with the D8.4 frozen column set", async () => {
    const columns = await columnsOf("external_result_outbox");
    expect(
      columns.size,
      "table external_result_outbox must exist",
    ).toBeGreaterThan(0);

    // Identity and tenancy anchors.
    expect(columns.get("id")).toMatchObject({ is_nullable: "NO" });
    expect(columns.get("organization_id")).toMatchObject({
      is_nullable: "NO",
    });
    expect(columns.get("issuer_id")).toMatchObject({ is_nullable: "NO" });

    // The immutable projection snapshot (D8.4: payload jsonb NOT NULL).
    expect(columns.get("payload")).toMatchObject({
      is_nullable: "NO",
      data_type: "jsonb",
    });

    // The six delivery-identity members are all NOT NULL: a NULL member
    // would let UNIQUE tolerate duplicate deliveries (D8.3 — the six
    // columns ARE the idempotency key).
    expect(columns.get("external_subject")).toMatchObject({
      is_nullable: "NO",
      data_type: "text",
    });
    expect(columns.get("external_exam_key")).toMatchObject({
      is_nullable: "NO",
      data_type: "text",
    });
    expect(columns.get("attempt_no")).toMatchObject({
      is_nullable: "NO",
      data_type: "integer",
    });
    expect(columns.get("result_version")).toMatchObject({
      is_nullable: "NO",
      data_type: "integer",
    });

    // Delivery state machine columns (email_outbox shapes).
    expect(columns.get("status")).toMatchObject({ is_nullable: "NO" });
    expect(columns.get("attempt_count")).toMatchObject({
      is_nullable: "NO",
      data_type: "integer",
    });
    expect(columns.get("max_attempts")).toMatchObject({
      is_nullable: "NO",
      data_type: "integer",
    });
    expect(columns.get("locked_at")).toMatchObject({
      is_nullable: "YES",
      data_type: "timestamp with time zone",
    });
    expect(columns.get("locked_by")).toMatchObject({ is_nullable: "YES" });
    expect(columns.get("next_attempt_at")).toMatchObject({
      is_nullable: "YES",
      data_type: "timestamp with time zone",
    });
    expect(columns.get("sent_at")).toMatchObject({
      is_nullable: "YES",
      data_type: "timestamp with time zone",
    });

    // Failure evidence and the cancelled-only disposition reason.
    expect(columns.get("last_status_code")).toMatchObject({
      is_nullable: "YES",
    });
    expect(columns.get("last_error")).toMatchObject({ is_nullable: "YES" });
    expect(columns.get("cancel_reason")).toMatchObject({
      is_nullable: "YES",
    });

    expect(columns.get("created_at")).toMatchObject({ is_nullable: "NO" });
    expect(columns.get("updated_at")).toMatchObject({ is_nullable: "NO" });

    // D8.3/D8.4 exclusions: no idempotency-key column (the six-column
    // UNIQUE is the key), no internal attempt reference, and the delivery
    // id IS the row id.
    expect(columns.get("idempotency_key")).toBeUndefined();
    expect(columns.get("attempt_id")).toBeUndefined();
    expect(columns.get("delivery_id")).toBeUndefined();
  });

  it("anchors the six-column delivery identity and its foreign keys", async () => {
    const columns = await columnsOf("external_result_outbox");
    expect(
      columns.size,
      "table external_result_outbox must exist",
    ).toBeGreaterThan(0);

    // The six-column UNIQUE (D8.4): one delivery per (org, issuer, exam
    // key, subject, attempt, result version).
    const identity = await uniqueIndexOf("external_result_outbox", (indexdef) =>
      [
        "organization_id",
        "issuer_id",
        "external_exam_key",
        "external_subject",
        "attempt_no",
        "result_version",
      ].every((column) => indexdef.includes(column)),
    );
    expect(identity, "six-column delivery identity UNIQUE").toBeDefined();

    // Pin ONE fixed tuple for the whole identity block.
    const fixedIdentity = {
      organizationId: orgId,
      issuerId,
      externalSubject: SUBJECT,
      externalExamKey: EXAM_KEY,
    };

    expect(await tryInsertOutbox(fixedIdentity)).toBeNull();

    // The exact same identity must lose at the database (23505) — the
    // duplicate-delivery arbitration has no application-level precheck.
    const duplicate = await tryInsertOutbox(fixedIdentity);
    expect(pgCode(duplicate)).toBe("23505");

    // Every identity member participates: a different result_version or a
    // different attempt_no is a DIFFERENT delivery row (the future
    // result-correction path rides the version member; EXSEM-009 keeps it
    // at 1 for now).
    expect(
      await tryInsertOutbox({ ...fixedIdentity, resultVersion: 2 }),
    ).toBeNull();
    expect(
      await tryInsertOutbox({ ...fixedIdentity, attemptNo: 2 }),
    ).toBeNull();

    // The identity is organization-scoped: another org may hold the same
    // tuple.
    expect(
      await tryInsertOutbox({
        ...fixedIdentity,
        organizationId: org2Id,
        issuerId: issuerOrg2Id,
      }),
    ).toBeNull();

    // FK anchors: rows cannot reference a foreign organization or a
    // nonexistent issuer.
    const badOrg = await tryInsertOutbox({
      organizationId: randomUUID(),
      issuerId,
    });
    expect(pgCode(badOrg)).toBe("23503");
    const badIssuer = await tryInsertOutbox({ issuerId: randomUUID() });
    expect(pgCode(badIssuer)).toBe("23503");

    const fks = await fksOf("external_result_outbox");
    const orgFk = fks.find(
      (row) =>
        row.definition.includes("organization_id") &&
        row.definition.includes("organizations"),
    );
    expect(orgFk, "FK organization_id -> organizations").toBeDefined();
    const issuerFk = fks.find(
      (row) =>
        row.definition.includes("issuer_id") &&
        row.definition.includes("external_issuers"),
    );
    expect(issuerFk, "FK issuer_id -> external_issuers").toBeDefined();
  });

  it("closes the status set and pins each state's required evidence", async () => {
    const columns = await columnsOf("external_result_outbox");
    expect(
      columns.size,
      "table external_result_outbox must exist",
    ).toBeGreaterThan(0);

    // Six-value closed set (D8.4: email's five plus 'cancelled').
    const unknownStatus = await tryInsertOutbox({ status: "queued" });
    expect(pgCode(unknownStatus)).toBe("23514");

    // attempt_count / max_attempts bounds (email_outbox bounds).
    expect(pgCode(await tryInsertOutbox({ attemptCount: -1 }))).toBe("23514");
    expect(pgCode(await tryInsertOutbox({ maxAttempts: 0 }))).toBe("23514");

    // processing must hold the lock; a locked processing row is legitimate.
    const at = new Date().toISOString();
    expect(pgCode(await tryInsertOutbox({ status: "processing" }))).toBe(
      "23514",
    );
    expect(
      await tryInsertOutbox({
        status: "processing",
        lockedAt: at,
        lockedBy: "worker-0057",
      }),
    ).toBeNull();

    // retry_wait must schedule its next attempt.
    expect(pgCode(await tryInsertOutbox({ status: "retry_wait" }))).toBe(
      "23514",
    );
    expect(
      await tryInsertOutbox({ status: "retry_wait", nextAttemptAt: at }),
    ).toBeNull();

    // sent must record sent_at; dead must record last_error.
    expect(pgCode(await tryInsertOutbox({ status: "sent" }))).toBe("23514");
    expect(await tryInsertOutbox({ status: "sent", sentAt: at })).toBeNull();
    expect(pgCode(await tryInsertOutbox({ status: "dead" }))).toBe("23514");
    expect(
      await tryInsertOutbox({ status: "dead", lastError: "upstream 500" }),
    ).toBeNull();

    // A non-processing row never carries a delivery lock (pending probe;
    // the cancelled case is pinned in its own test below).
    expect(
      pgCode(await tryInsertOutbox({ lockedAt: at, lockedBy: "worker-0057" })),
    ).toBe("23514");
  });

  it("cancels only with a closed-set reason and without a lock", async () => {
    const columns = await columnsOf("external_result_outbox");
    expect(
      columns.size,
      "table external_result_outbox must exist",
    ).toBeGreaterThan(0);

    const at = new Date().toISOString();

    // Both frozen reasons are legitimate cancelled rows — without a lock.
    expect(
      await tryInsertOutbox({
        status: "cancelled",
        cancelReason: "exam_binding_revoked",
      }),
    ).toBeNull();
    expect(
      await tryInsertOutbox({
        status: "cancelled",
        cancelReason: "identity_binding_unbound",
      }),
    ).toBeNull();

    // D8.4: cancelled requires cancel_reason...
    expect(pgCode(await tryInsertOutbox({ status: "cancelled" }))).toBe(
      "23514",
    );
    // ...the reason comes from the frozen two-value set...
    expect(
      pgCode(
        await tryInsertOutbox({
          status: "cancelled",
          cancelReason: "operator_discretion",
        }),
      ),
    ).toBe("23514");
    // ...and a cancelled row never holds a delivery lock.
    expect(
      pgCode(
        await tryInsertOutbox({
          status: "cancelled",
          cancelReason: "exam_binding_revoked",
          lockedAt: at,
          lockedBy: "worker-0057",
        }),
      ),
    ).toBe("23514");
  });

  it("indexes worker queries and per-issuer in-flight counting without an org-composite target", async () => {
    const columns = await columnsOf("external_result_outbox");
    expect(
      columns.size,
      "table external_result_outbox must exist",
    ).toBeGreaterThan(0);

    // Claim query: due rows oldest-first within an org (email_outbox shape).
    const claim = await indexOf(
      "external_result_outbox",
      (indexdef) =>
        indexdef.includes("organization_id") &&
        indexdef.includes("status") &&
        indexdef.includes("next_attempt_at"),
    );
    expect(
      claim,
      "claim index (organization_id, status, next_attempt_at)",
    ).toBeDefined();

    // Recovery query: abandoned processing rows by lock age.
    const recovery = await indexOf(
      "external_result_outbox",
      (indexdef) =>
        indexdef.includes("organization_id") &&
        indexdef.includes("status") &&
        indexdef.includes("locked_at"),
    );
    expect(
      recovery,
      "recovery index (organization_id, status, locked_at)",
    ).toBeDefined();

    // Per-issuer in-flight counting: a partial index over processing rows
    // feeds the D8.4 claim-side concurrency cap (a filtered count, not a
    // per-issuer lock).
    const inFlight = await indexOf(
      "external_result_outbox",
      (indexdef) =>
        indexdef.includes("issuer_id") &&
        indexdef.includes("status") &&
        indexdef.includes("'processing'"),
    );
    expect(inFlight, "per-issuer in-flight partial index").toBeDefined();

    // D13-7 exclusion: this table is not an org-composite-FK target, so it
    // must NOT carry the (organization_id, id) unique index its 0056
    // siblings got.
    expect(
      await indexOf(
        "external_result_outbox",
        (indexdef) =>
          indexdef.includes("UNIQUE") &&
          indexdef.includes("(organization_id, id)"),
      ),
    ).toBeUndefined();
    expect(
      (await indexesOf("external_result_outbox")).find(
        (row) => row.indexname === "external_result_outbox_org_id_unique",
      ),
    ).toBeUndefined();
  });

  it("keeps the Drizzle schema in sync with the migrated table", () => {
    expect(schema.externalResultOutbox).toBeDefined();
    const tableConfig = getTableConfig(schema.externalResultOutbox);
    const columnNames = tableConfig.columns.map((column) => column.name);
    for (const column of [
      "id",
      "organization_id",
      "issuer_id",
      "payload",
      "external_subject",
      "external_exam_key",
      "attempt_no",
      "result_version",
      "status",
      "attempt_count",
      "max_attempts",
      "locked_at",
      "locked_by",
      "next_attempt_at",
      "sent_at",
      "last_status_code",
      "last_error",
      "cancel_reason",
      "created_at",
      "updated_at",
    ]) {
      expect(columnNames, `schema column ${column}`).toContain(column);
    }

    // CHECK naming follows the email_outbox convention (0018): closed-set
    // checks are <table>_<cols>_check; state-machine phrases keep the bare
    // <table>_<phrase> shape (email_outbox_processing_must_have_lock, ...).
    const checkNames = tableConfig.checks.map(
      (checkConstraint) => checkConstraint.name,
    );
    for (const checkName of checkNames) {
      expect(checkName, `check ${checkName}`).toMatch(
        /^external_result_outbox_/,
      );
    }
    expect(checkNames).toContain("external_result_outbox_status_check");
    expect(checkNames).toContain("external_result_outbox_attempt_count_check");
    expect(checkNames).toContain("external_result_outbox_max_attempts_check");
    expect(checkNames).toContain(
      "external_result_outbox_processing_must_have_lock",
    );
    expect(checkNames).toContain(
      "external_result_outbox_retry_wait_must_have_next",
    );
    expect(checkNames).toContain(
      "external_result_outbox_sent_must_have_sent_at",
    );
    expect(checkNames).toContain("external_result_outbox_dead_must_have_error");
    expect(checkNames).toContain(
      "external_result_outbox_non_processing_no_lock",
    );
    expect(checkNames).toContain(
      "external_result_outbox_cancelled_must_have_reason",
    );
    expect(checkNames).toContain("external_result_outbox_cancel_reason_check");

    // D13-7 exclusion on the schema side: an undeclared org-composite target
    // would be read as drift and pushed by drizzle-kit.
    const indexNames = tableConfig.indexes.map((index) => index.config.name);
    expect(indexNames).not.toContain("external_result_outbox_org_id_unique");
  });
});
