import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { schema } from "@exam/db/schema/pg";
import type { RequestContext } from "@exam/domain";
import { createExamRosterRepo } from "@exam/db/repository/examRosterRepo";
import { createAdmissionCredentialRepo } from "@exam/db/repository/admissionCredentialRepo";
import { createAdmissionSessionRepo } from "@exam/db/repository/admissionSessionRepo";
import { resetRuntimeConfigForTest } from "../../config/runtimeConfig.js";
import { resetResolvedProductConfigurationForTest } from "../../product/compositionRoot.js";
import type { TestContext } from "../testHelpers.js";
import { buildTestApp } from "../testHelpers.js";
import examRoutes from "../exam.js";
import admissionRosterRoutes from "../admissionRoster.js";
import courseRoutes from "../course.js";

/**
 * S4-b admission-command API contract (ADR-030 D3, #645): the staff-side
 * roster / credential / session commands over real PostgreSQL.
 *
 * Level justification: authorization boundaries, org isolation and the
 * deployment-ceiling gate are API-level contracts; the storage invariants
 * (CAS, unique keys, write-once) are separately pinned in
 * packages/db/src/repository/admissionRosterRepo.test.ts. The
 * candidate-facing redemption flow does not exist yet (S4-c), so no
 * browser journey applies.
 *
 * The deployment runs with the trial pair appended
 * (PRODUCT_CAPABILITIES_APPEND=admission.roster,attempt.single_device) for
 * the positive paths; the ceiling-rejection arm resets the resolution to a
 * default deployment in place.
 */

const ORIGINAL_PRESET = process.env.PRODUCT_PRESET;
const ORIGINAL_APPEND = process.env.PRODUCT_CAPABILITIES_APPEND;

function usePairAppended(): void {
  process.env.PRODUCT_CAPABILITIES_APPEND =
    "admission.roster,attempt.single_device";
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
}

/** Provisional issuance (ADR-031 D2.3) needs its own capability append. */
function useAllAppended(): void {
  process.env.PRODUCT_CAPABILITIES_APPEND =
    "admission.roster,attempt.single_device,admission.provisional";
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
}

function useDefaultCeiling(): void {
  delete process.env.PRODUCT_CAPABILITIES_APPEND;
  delete process.env.PRODUCT_PRESET;
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
}

let ctx: TestContext;
let examId: string;

async function seedExam(): Promise<string> {
  const now = new Date();
  const courseId = randomUUID();
  await ctx.db.insert(schema.courses).values({
    id: courseId,
    organizationId: ctx.org.id,
    name: `Admission Cmd Course ${courseId.slice(0, 4)}`,
    code: `ACC-${courseId.slice(0, 4)}`,
    description: "",
    createdAt: now,
    updatedAt: now,
  });
  const id = randomUUID();
  await ctx.db.insert(schema.exams).values({
    id,
    organizationId: ctx.org.id,
    title: `Admission Cmd Exam ${id.slice(0, 4)}`,
    description: "",
    courseId,
    status: "open",
    timingMode: "timed_window",
    durationMinutes: 60,
    openAt: now,
    closeAt: new Date(now.getTime() + 86_400_000),
    passingScore: 60,
    totalScore: 100,
    questionSelectionMode: "manual",
    questionIds: [],
    questionSnapshot: [],
    controlFlags: {
      shuffleQuestions: false,
      shuffleOptions: false,
      detectTabSwitch: false,
      disableCopyPaste: false,
      requireQueue: false,
      batchSize: 10,
      batchInterval: 3,
      restrictIp: false,
      requireLockdown: false,
      showResultImmediately: true,
    },
    retakePolicy: "unlimited",
    scoreStrategy: "highest",
    maxAttempts: 3,
    latestStartOffsetMinutes: null,
    minSubmitAfterStartMinutes: null,
    resultPublicationMode: "immediate",
    resultsPublishedAt: null,
    interruptionTimePolicy: "strict",
    interruptionGracePerIncidentSeconds: null,
    interruptionGracePerAttemptSeconds: null,
    syncStartedAt: null,
    createdAt: now,
    updatedAt: now,
  } as never);
  return id;
}

function adminCookies() {
  return { cookies: { "auth-token": ctx.adminToken } };
}

/** Staff RequestContext for direct repo seeding inside this file. */
function tenantContext(): RequestContext {
  return {
    actorId: ctx.admin.id,
    organizationId: ctx.org.id,
    role: "Admin",
    permissions: [],
    sessionId: "seed",
    targetOrganizationId: ctx.org.id,
  };
}

async function auditRows(action: string) {
  await ctx.drainAuditWritesStrict();
  return ctx.db
    .select()
    .from(schema.auditLogs)
    .where(and(eq(schema.auditLogs.action, action)));
}

beforeAll(async () => {
  usePairAppended();
  ctx = await buildTestApp(async (fastify) => {
    await fastify.register(courseRoutes);
    await fastify.register(examRoutes, { prefix: "" });
    await fastify.register(admissionRosterRoutes);
  });
  examId = await seedExam();
}, 120_000);

afterAll(async () => {
  await ctx.cleanup();
  if (ORIGINAL_PRESET === undefined) {
    delete process.env.PRODUCT_PRESET;
  } else {
    process.env.PRODUCT_PRESET = ORIGINAL_PRESET;
  }
  if (ORIGINAL_APPEND === undefined) {
    delete process.env.PRODUCT_CAPABILITIES_APPEND;
  } else {
    process.env.PRODUCT_CAPABILITIES_APPEND = ORIGINAL_APPEND;
  }
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
}, 60_000);

describe("roster entry commands (exam-scoped, Admin-only)", () => {
  it("registers an entry with a normalized key and an atomic audit row", async () => {
    const res = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/roster`,
      payload: {
        registrationKey: "  S-001  ",
        snapshot: { name: "张三", externalId: "S-001" },
      },
      ...adminCookies(),
    });
    expect(res.statusCode, res.body).toBe(201);
    const body = res.json();
    expect(body.registrationKey).toBe("s-001");
    // S4-c: registration materializes the profile in the SAME transaction
    // (claimed + profile id) — the single roster-profile write path.
    expect(body.status).toBe("claimed");
    expect(body.candidateProfileId).not.toBeNull();
    expect(body.snapshot).toEqual({ name: "张三", externalId: "S-001" });

    const rows = await auditRows("admission.roster.register");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.organizationId).toBe(ctx.org.id);
    expect(rows[0]!.targetType).toBe("exam_roster_entry");
    expect((rows[0]!.metadata as Record<string, unknown>).registrationKey).toBe(
      "s-001",
    );
  });

  it("rejects a duplicate registration key with 409 and no second audit row", async () => {
    const res = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/roster`,
      payload: {
        registrationKey: "s-001",
        snapshot: { name: "重复" },
      },
      ...adminCookies(),
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("RESOURCE_CONFLICT");
    expect(await auditRows("admission.roster.register")).toHaveLength(1);
  });

  it("rejects registration on a default deployment ceiling (EXSEM-19 discipline)", async () => {
    useDefaultCeiling();
    const res = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/roster`,
      payload: { registrationKey: "s-gate", snapshot: { name: "试点外" } },
      ...adminCookies(),
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("VALIDATION_ERROR");
    // The details channel carries the refusing capability, so a ceiling
    // refusal is distinguishable from a schema validation failure.
    expect(res.json().error.details).toMatchObject({
      capability: "admission.roster",
    });
    usePairAppended();
  });

  it("rejects a candidate-role token (Admin-only permission)", async () => {
    const res = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/roster`,
      payload: { registrationKey: "s-denied", snapshot: { name: "无权" } },
      cookies: { "auth-token": ctx.candidateToken },
    });
    expect(res.statusCode).toBe(403);
  });

  it("404s a foreign-organization exam (org isolation via the exam resolver)", async () => {
    const foreignOrgId = randomUUID();
    const now = new Date();
    await ctx.db.insert(schema.organizations).values({
      id: foreignOrgId,
      name: "Foreign Org",
      displayName: "Foreign Org",
      slug: `s4b-foreign-${foreignOrgId.slice(0, 8)}`,
      createdAt: now,
      updatedAt: now,
    });
    const res = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${foreignOrgId}/roster`,
      payload: { registrationKey: "s-x", snapshot: { name: "跨机构" } },
      ...adminCookies(),
    });
    expect(res.statusCode).toBe(404);
  });

  it("corrects the registration key (frozen snapshot untouched) and revokes terminally", async () => {
    const register = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/roster`,
      payload: {
        registrationKey: "s-002",
        snapshot: { name: "李四", seat: "12" },
      },
      ...adminCookies(),
    });
    const entryId = register.json().id as string;

    const corrected = await ctx.app.inject({
      method: "PATCH",
      url: `/api/exams/${examId}/roster/${entryId}`,
      payload: { registrationKey: "  S-002-Fixed " },
      ...adminCookies(),
    });
    expect(corrected.statusCode, corrected.body).toBe(200);
    expect(corrected.json().registrationKey).toBe("s-002-fixed");
    expect(corrected.json().snapshot).toEqual({ name: "李四", seat: "12" });
    const updateRows = await auditRows("admission.roster.update");
    expect(updateRows).toHaveLength(1);
    expect(updateRows[0]!.metadata as Record<string, unknown>).toMatchObject({
      previousRegistrationKey: "s-002",
      registrationKey: "s-002-fixed",
    });

    const revoked = await ctx.app.inject({
      method: "DELETE",
      url: `/api/exams/${examId}/roster/${entryId}`,
      ...adminCookies(),
    });
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json()).toEqual({ revoked: true, id: entryId });
    expect(await auditRows("admission.roster.revoke")).toHaveLength(1);

    // Terminal: revoke/correct on the revoked row fail closed.
    expect(
      (
        await ctx.app.inject({
          method: "DELETE",
          url: `/api/exams/${examId}/roster/${entryId}`,
          ...adminCookies(),
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await ctx.app.inject({
          method: "PATCH",
          url: `/api/exams/${examId}/roster/${entryId}`,
          payload: { registrationKey: "s-after-revoke" },
          ...adminCookies(),
        })
      ).statusCode,
    ).toBe(409);
  });
});

describe("admission credential commands", () => {
  let rosterEntryId: string;

  beforeAll(async () => {
    const entry = await createExamRosterRepo(ctx.db).registerEntry(
      tenantContext(),
      {
        examId,
        registrationKey: `cred-${randomUUID().slice(0, 8)}`,
        snapshot: { name: "考生" },
        now: new Date(),
      },
    );
    rosterEntryId = entry.id;
  });

  it("issues a high-entropy token exactly once; an idempotent replay re-reveals nothing", async () => {
    const operationId = `op-${randomUUID()}`;
    const payload = {
      rosterEntryId,
      operationId,
      ttlSeconds: 3_600,
    };
    const first = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/admission-credentials`,
      payload,
      ...adminCookies(),
    });
    expect(first.statusCode, first.body).toBe(201);
    const firstBody = first.json();
    expect(firstBody.newlyIssued).toBe(true);
    expect(typeof firstBody.token).toBe("string");
    expect((firstBody.token as string).length).toBeGreaterThanOrEqual(32);
    expect(firstBody.rosterEntryId).toBe(rosterEntryId);

    // Only the digest is stored — the raw token never lands in the DB.
    const stored = await ctx.db
      .select()
      .from(schema.admissionCredentials)
      .where(eq(schema.admissionCredentials.id, firstBody.credentialId));
    expect(stored[0]!.tokenDigest).not.toBe(firstBody.token);
    expect(stored[0]!.tokenDigest).toHaveLength(64);
    expect(stored[0]!.consumedAt).toBeNull();

    const replay = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/admission-credentials`,
      payload,
      ...adminCookies(),
    });
    expect(replay.statusCode).toBe(201);
    const replayBody = replay.json();
    expect(replayBody.credentialId).toBe(firstBody.credentialId);
    expect(replayBody.newlyIssued).toBe(false);
    expect(replayBody.token).toBeNull();

    // The audit rows carry NO token material of any kind.
    const rows = await auditRows("admission.credential.issue");
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      const metadata = row.metadata as Record<string, unknown>;
      expect(Object.keys(metadata)).not.toContain("token");
      expect(Object.keys(metadata)).not.toContain("tokenDigest");
      expect(metadata.operationId).toBe(operationId);
      expect(metadata.credentialKind).toBe("roster");
    }
    expect(
      (
        rows.find(
          (r) => (r.metadata as Record<string, unknown>).newlyIssued === true,
        ) ?? rows[0]!
      ).id,
    ).toBeDefined();
  });

  it("replays an operationId reused for another roster row on the same exam and shape", async () => {
    const other = await createExamRosterRepo(ctx.db).registerEntry(
      tenantContext(),
      {
        examId,
        registrationKey: `other-${randomUUID().slice(0, 8)}`,
        snapshot: { name: "另一名考生" },
        now: new Date(),
      },
    );
    const operationId = `op-${randomUUID()}`;
    const first = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/admission-credentials`,
      payload: { rosterEntryId, operationId, ttlSeconds: 3_600 },
      ...adminCookies(),
    });
    expect(first.statusCode, first.body).toBe(201);
    const credentialId = first.json().credentialId as string;

    // ADR-031 D2.3: the operation identity owns (examId, shape), not the
    // roster row. The baseline roster retry with another row was a 201 replay
    // of the existing credential; the new comparison must not tighten it.
    const second = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/admission-credentials`,
      payload: {
        rosterEntryId: other.id,
        operationId,
        ttlSeconds: 3_600,
      },
      ...adminCookies(),
    });
    expect(second.statusCode, second.body).toBe(201);
    expect(second.json().credentialId).toBe(credentialId);
    expect(second.json().newlyIssued).toBe(false);
    expect(second.json().token).toBeNull();

    const rows = await ctx.db
      .select()
      .from(schema.admissionCredentials)
      .where(eq(schema.admissionCredentials.operationId, operationId));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.rosterEntryId).toBe(rosterEntryId);
  });

  it("rejects an operationId reused across the roster and provisional forms with a same-shape 409", async () => {
    useAllAppended();
    try {
      const operationId = `op-${randomUUID()}`;
      const provisional = await ctx.app.inject({
        method: "POST",
        url: `/api/exams/${examId}/admission-credentials`,
        payload: { kind: "provisional", operationId, ttlSeconds: 3_600 },
        ...adminCookies(),
      });
      expect(provisional.statusCode, provisional.body).toBe(201);
      expect(provisional.json().rosterEntryId).toBeNull();
      const credentialId = provisional.json().credentialId as string;

      // The same operation identity submitted as a roster command must not
      // hand back the provisional row (or vice versa): the shapes disagree.
      const roster = await ctx.app.inject({
        method: "POST",
        url: `/api/exams/${examId}/admission-credentials`,
        payload: { rosterEntryId, operationId, ttlSeconds: 3_600 },
        ...adminCookies(),
      });
      expect(roster.statusCode, roster.body).toBe(409);
      expect(roster.json().error.code).toBe("RESOURCE_CONFLICT");
      expect(roster.json()).not.toHaveProperty("credentialId");
      expect(roster.json()).not.toHaveProperty("token");
      expect(roster.body).not.toContain(credentialId);

      const rows = await ctx.db
        .select()
        .from(schema.admissionCredentials)
        .where(eq(schema.admissionCredentials.operationId, operationId));
      expect(rows).toHaveLength(1);
      expect(rows[0]!.rosterEntryId).toBeNull();
    } finally {
      usePairAppended();
    }
  });

  it("rejects an operationId reused across exams with a same-shape 409", async () => {
    useAllAppended();
    try {
      const otherExamId = await seedExam();
      const operationId = `op-${randomUUID()}`;
      const first = await ctx.app.inject({
        method: "POST",
        url: `/api/exams/${examId}/admission-credentials`,
        payload: { kind: "provisional", operationId, ttlSeconds: 3_600 },
        ...adminCookies(),
      });
      expect(first.statusCode, first.body).toBe(201);
      const credentialId = first.json().credentialId as string;

      // ADR-031 D2.3/Acceptance 22: an operation identity owns one exam.
      const second = await ctx.app.inject({
        method: "POST",
        url: `/api/exams/${otherExamId}/admission-credentials`,
        payload: { kind: "provisional", operationId, ttlSeconds: 3_600 },
        ...adminCookies(),
      });
      expect(second.statusCode, second.body).toBe(409);
      expect(second.json().error.code).toBe("RESOURCE_CONFLICT");
      expect(second.json()).not.toHaveProperty("credentialId");
      expect(second.json()).not.toHaveProperty("token");
      expect(second.body).not.toContain(credentialId);

      const rows = await ctx.db
        .select()
        .from(schema.admissionCredentials)
        .where(eq(schema.admissionCredentials.operationId, operationId));
      expect(rows).toHaveLength(1);
      expect(rows[0]!.examId).toBe(examId);
    } finally {
      usePairAppended();
    }
  });

  it("refuses to issue for a revoked roster entry (409)", async () => {
    const entry = await createExamRosterRepo(ctx.db).registerEntry(
      tenantContext(),
      {
        examId,
        registrationKey: `revoked-${randomUUID().slice(0, 8)}`,
        snapshot: { name: "撤销者" },
        now: new Date(),
      },
    );
    await createExamRosterRepo(ctx.db).revokeEntry(
      tenantContext(),
      entry.id,
      new Date(),
    );
    const res = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/admission-credentials`,
      payload: {
        rosterEntryId: entry.id,
        operationId: `op-${randomUUID()}`,
        ttlSeconds: 3_600,
      },
      ...adminCookies(),
    });
    expect(res.statusCode).toBe(409);
  });

  it("revokes a credential once (CAS); a second revoke is a conflict", async () => {
    const credentialRepo = createAdmissionCredentialRepo(ctx.db);
    const { row } = await credentialRepo.issue(
      {
        actorId: ctx.admin.id,
        organizationId: ctx.org.id,
        role: "Admin",
        permissions: [],
        sessionId: "seed",
        targetOrganizationId: ctx.org.id,
      },
      {
        examId,
        rosterEntryId,
        tokenDigest: randomUUID().replace(/-/g, "").repeat(2).slice(0, 64),
        issuedAt: new Date(),
        expiresAt: new Date(Date.now() + 3_600_000),
        issuedBy: ctx.admin.id,
        operationId: `op-${randomUUID()}`,
      },
    );

    const first = await ctx.app.inject({
      method: "DELETE",
      url: `/api/exams/${examId}/admission-credentials/${row.id}`,
      ...adminCookies(),
    });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ revoked: true, id: row.id });
    const revokeAudit = await auditRows("admission.credential.revoke");
    expect(revokeAudit).toHaveLength(1);
    expect(
      (revokeAudit[0]!.metadata as Record<string, unknown>).credentialKind,
    ).toBe("roster");

    const second = await ctx.app.inject({
      method: "DELETE",
      url: `/api/exams/${examId}/admission-credentials/${row.id}`,
      ...adminCookies(),
    });
    expect(second.statusCode).toBe(409);
  });

  it("rejects revoking an already-consumed credential with a 409 and never stamps revoked_at", async () => {
    const credentialRepo = createAdmissionCredentialRepo(ctx.db);
    const { row } = await credentialRepo.issue(
      {
        actorId: ctx.admin.id,
        organizationId: ctx.org.id,
        role: "Admin",
        permissions: [],
        sessionId: "seed",
        targetOrganizationId: ctx.org.id,
      },
      {
        examId,
        rosterEntryId,
        tokenDigest: randomUUID().replace(/-/g, "").repeat(2).slice(0, 64),
        issuedAt: new Date(),
        expiresAt: new Date(Date.now() + 3_600_000),
        issuedBy: ctx.admin.id,
        operationId: `op-${randomUUID()}`,
      },
    );
    const consumed = await credentialRepo.consumeByTokenDigest(
      { organizationId: ctx.org.id },
      { tokenDigest: row.tokenDigest, now: new Date() },
    );
    expect(consumed).not.toBeNull();

    const res = await ctx.app.inject({
      method: "DELETE",
      url: `/api/exams/${examId}/admission-credentials/${row.id}`,
      ...adminCookies(),
    });
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().error.code).toBe("RESOURCE_CONFLICT");
    const stored = await ctx.db
      .select()
      .from(schema.admissionCredentials)
      .where(eq(schema.admissionCredentials.id, row.id));
    expect(stored[0]?.consumedAt).not.toBeNull();
    expect(stored[0]?.revokedAt).toBeNull();
  });
});

describe("admission session revoke command", () => {
  it("revokes a session once (CAS) and audits the command", async () => {
    const tenantCtx = tenantContext();
    const rosterRepo = createExamRosterRepo(ctx.db);
    const credentialRepo = createAdmissionCredentialRepo(ctx.db);
    const entry = await rosterRepo.registerEntry(tenantCtx, {
      examId,
      registrationKey: `sess-${randomUUID().slice(0, 8)}`,
      snapshot: { name: "会话考生" },
      now: new Date(),
    });
    const { row: credential } = await credentialRepo.issue(tenantCtx, {
      examId,
      rosterEntryId: entry.id,
      tokenDigest: randomUUID().replace(/-/g, "").repeat(2).slice(0, 64),
      issuedAt: new Date(),
      expiresAt: new Date(Date.now() + 3_600_000),
      issuedBy: ctx.admin.id,
      operationId: `op-${randomUUID()}`,
    });
    // The materialized profile is an S4-c writer in production; the fixture
    // mirrors its exact shape (unbound, source='roster').
    const now = new Date();
    const profileId = randomUUID();
    await ctx.db.insert(schema.candidateProfiles).values({
      id: profileId,
      organizationId: ctx.org.id,
      userId: null,
      fields: {},
      source: "roster",
      createdAt: now,
      updatedAt: now,
    });
    const session = await createAdmissionSessionRepo(ctx.db).create(tenantCtx, {
      examId,
      rosterEntryId: entry.id,
      candidateProfileId: profileId,
      tokenDigest: randomUUID().replace(/-/g, "").repeat(2).slice(0, 64),
      issuedAt: now,
      expiresAt: new Date(now.getTime() + 86_400_000),
      createdByCredentialId: credential.id,
    });

    const first = await ctx.app.inject({
      method: "DELETE",
      url: `/api/exams/${examId}/admission-sessions/${session.id}`,
      ...adminCookies(),
    });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ revoked: true, id: session.id });
    const rows = await auditRows("admission.session.revoke");
    expect(rows).toHaveLength(1);
    expect((rows[0]!.metadata as Record<string, unknown>).sessionId).toBe(
      session.id,
    );

    const second = await ctx.app.inject({
      method: "DELETE",
      url: `/api/exams/${examId}/admission-sessions/${session.id}`,
      ...adminCookies(),
    });
    expect(second.statusCode).toBe(409);

    // The reissue action stays vocabulary-only in this slice: no emitter
    // exists (reserved lifecycle), so no route and no audit row can be
    // produced for it here.
    expect(await auditRows("admission.session.reissue")).toEqual([]);
  });
});
