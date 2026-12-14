import { afterEach, afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { hashToken } from "@exam/auth/tokens";
import type { RequestContext } from "@exam/domain";
import { schema } from "@exam/db/schema/pg";
import { createDatabase } from "@exam/db/database";
import { resolveTestBranchUrl } from "@exam/db/databaseUrl";
import { createAdmissionCredentialRepo } from "@exam/db/repository/admissionCredentialRepo";
import { createAdmissionSessionRepo } from "@exam/db/repository/admissionSessionRepo";
import { resetRuntimeConfigForTest } from "../../config/runtimeConfig.js";
import { resetResolvedProductConfigurationForTest } from "../../product/compositionRoot.js";
import type { TestContext } from "../testHelpers.js";
import { buildTestApp } from "../testHelpers.js";
import admissionRosterRoutes from "../admissionRoster.js";
import admissionRedemptionRoutes from "../admissionRedemption.js";
import attemptRoutes from "../attempts.js";
import authRoutes from "../auth.js";
import scoreRoutes from "../scores.js";

/**
 * ADR-031 D2.3/D11.1/D12 (#645, C3.2a): provisional (unrostered) admission
 * tickets are issued and revoked through the SAME exam-scoped command
 * surface as roster tickets.
 *
 * Level justification: the deployment-ceiling gate, exam-state/flag/entry-
 * window judgments and the audit provenance are API-level contracts; the
 * storage invariants are pinned in the repository tests.
 *
 * The deployment appends ONLY `admission.provisional` (no roster pair):
 * registering the capability is what makes a provisional commitment legal,
 * and provisional issuance must not depend on the roster capability (D11.1,
 * Acceptance 12/18).
 */

const ORIGINAL_PRESET = process.env.PRODUCT_PRESET;
const ORIGINAL_APPEND = process.env.PRODUCT_CAPABILITIES_APPEND;

const FIXED_NOW = new Date("2026-06-01T09:00:00.000Z");
const HOUR_MS = 60 * 60 * 1_000;

let ctx: TestContext;
let courseId: string;

function useProvisionalAppended(): void {
  process.env.PRODUCT_CAPABILITIES_APPEND = "admission.provisional";
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
}

function useDefaultCeiling(): void {
  delete process.env.PRODUCT_CAPABILITIES_APPEND;
  delete process.env.PRODUCT_PRESET;
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
}

async function seedExam(
  overrides: {
    status?: string;
    requireRosterAdmission?: boolean;
    closeAt?: Date;
  } = {},
): Promise<string> {
  const id = randomUUID();
  await ctx.db.insert(schema.exams).values({
    id,
    organizationId: ctx.org.id,
    title: `Provisional Exam ${id.slice(0, 4)}`,
    description: "",
    courseId,
    status: overrides.status ?? "published",
    timingMode: "timed_window",
    durationMinutes: 60,
    openAt: FIXED_NOW,
    closeAt: overrides.closeAt ?? new Date(FIXED_NOW.getTime() + 24 * HOUR_MS),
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
      ...(overrides.requireRosterAdmission === undefined
        ? {}
        : { requireRosterAdmission: overrides.requireRosterAdmission }),
    },
    retakePolicy: "unlimited",
    scoreStrategy: "highest",
    maxAttempts: 1,
    latestStartOffsetMinutes: null,
    minSubmitAfterStartMinutes: null,
    resultPublicationMode: "immediate",
    resultsPublishedAt: null,
    interruptionTimePolicy: "strict",
    interruptionGracePerIncidentSeconds: null,
    interruptionGracePerAttemptSeconds: null,
    syncStartedAt: null,
    createdAt: FIXED_NOW,
    updatedAt: FIXED_NOW,
  } as never);
  return id;
}

function adminCookies() {
  return { cookies: { "auth-token": ctx.adminToken } };
}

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

function issueProvisional(
  examId: string,
  payload: { operationId: string; ttlSeconds: number },
) {
  return ctx.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/admission-credentials`,
    payload: { kind: "provisional", ...payload },
    ...adminCookies(),
  });
}

function randomDigest(): string {
  return randomUUID().replace(/-/g, "").repeat(2);
}

const LOOP_QUESTION_ID = randomUUID();

function frozenTrueFalseSnapshot() {
  return [
    {
      originalQuestionId: LOOP_QUESTION_ID,
      type: "true_false",
      content: "1+1=2",
      contentDocument: null,
      answerMode: null,
      attachments: [],
      options: [],
      standardAnswer: "true",
      score: 100,
      gradingRule: {
        multiSelectScoring: "all_correct_full",
        fillBlankMatchMode: "exact",
      },
      order: 0,
      rubric: null,
    },
  ];
}

/**
 * Published, NON-roster exam carrying one frozen true/false question so the
 * provisional session can walk the WHOLE candidate loop (D9/D10).
 */
async function seedLoopExam(
  overrides: {
    status?: string;
    closeAt?: Date;
    requireQueue?: boolean;
    requireRosterAdmission?: boolean;
    batchSize?: number;
    batchInterval?: number;
  } = {},
): Promise<string> {
  const now = new Date();
  const id = randomUUID();
  await ctx.db.insert(schema.exams).values({
    id,
    organizationId: ctx.org.id,
    title: `Provisional Loop ${id.slice(0, 4)}`,
    description: "",
    courseId,
    status: overrides.status ?? "published",
    timingMode: "timed_window",
    durationMinutes: 60,
    openAt: now,
    closeAt: overrides.closeAt ?? new Date(now.getTime() + 24 * 60 * 60_000),
    passingScore: 0,
    totalScore: 100,
    questionSelectionMode: "manual",
    questionIds: [LOOP_QUESTION_ID],
    questionSnapshot: frozenTrueFalseSnapshot(),
    controlFlags: {
      shuffleQuestions: false,
      shuffleOptions: false,
      detectTabSwitch: false,
      disableCopyPaste: false,
      requireQueue: overrides.requireQueue ?? false,
      requireRosterAdmission: overrides.requireRosterAdmission ?? false,
      requireSingleActiveDevice: false,
      batchSize: overrides.batchSize ?? 1,
      batchInterval: overrides.batchInterval ?? 1,
      restrictIp: false,
      requireLockdown: false,
      showResultImmediately: true,
    },
    retakePolicy: "unlimited",
    scoreStrategy: "highest",
    maxAttempts: 1,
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

function redeemProvisional(token: string) {
  return ctx.app.inject({
    method: "POST",
    url: "/api/admission-sessions/redeem",
    payload: { token },
  });
}

function admissionSessionCookie(res: {
  cookies: { name: string; value: string }[];
}): string {
  const cookie = res.cookies.find(
    (entry) => entry.name === "admission-session",
  );
  expect(cookie?.value).toBeTruthy();
  return cookie!.value as string;
}

function stripRequestId(body: string): Record<string, unknown> {
  const parsed = JSON.parse(body) as { error: Record<string, unknown> };
  delete (parsed.error as Record<string, unknown>).requestId;
  return parsed.error;
}

async function countProvisionalProfiles(): Promise<number> {
  const rows = await ctx.db
    .select({ id: schema.candidateProfiles.id })
    .from(schema.candidateProfiles)
    .where(
      and(
        eq(schema.candidateProfiles.organizationId, ctx.org.id),
        eq(schema.candidateProfiles.source, "provisional"),
      ),
    );
  return rows.length;
}

beforeAll(async () => {
  useProvisionalAppended();
  ctx = await buildTestApp(async (fastify) => {
    await fastify.register(authRoutes, { prefix: "/auth" });
    await fastify.register(admissionRosterRoutes);
    await fastify.register(admissionRedemptionRoutes);
    await fastify.register(attemptRoutes);
    await fastify.register(scoreRoutes);
  });
  ctx.setNow(FIXED_NOW);
  courseId = randomUUID();
  await ctx.db.insert(schema.courses).values({
    id: courseId,
    organizationId: ctx.org.id,
    name: "Provisional Course",
    code: `PC-${courseId.slice(0, 4)}`,
    description: "",
    createdAt: FIXED_NOW,
    updatedAt: FIXED_NOW,
  });
  await ctx.db.insert(schema.questions).values({
    id: LOOP_QUESTION_ID,
    organizationId: ctx.org.id,
    courseId,
    type: "true_false",
    content: "1+1=2",
    contentDocument: null,
    answerMode: null,
    options: [],
    standardAnswer: "true",
    attachments: [],
    score: 100,
    difficulty: 1,
    tags: [],
    gradingRule: {
      multiSelectScoring: "all_correct_full",
      fillBlankMatchMode: "exact",
    },
    rubric: null,
    createdAt: FIXED_NOW,
    updatedAt: FIXED_NOW,
  } as never);
}, 120_000);

afterAll(async () => {
  ctx.setNow(null);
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

describe("provisional credential issue (ADR-031 D2.3)", () => {
  it("issues a provisional ticket exactly once on a provisional-only deployment", async () => {
    const examId = await seedExam();
    const operationId = `op-${randomUUID()}`;

    const first = await issueProvisional(examId, {
      operationId,
      ttlSeconds: 3_600,
    });
    expect(first.statusCode, first.body).toBe(201);
    const body = first.json();
    expect(body.examId).toBe(examId);
    expect(body.rosterEntryId).toBeNull();
    expect(body.newlyIssued).toBe(true);
    expect(typeof body.token).toBe("string");
    expect((body.token as string).length).toBeGreaterThanOrEqual(32);

    // The row is provisional (no roster locator) and stores only the digest.
    const stored = await ctx.db
      .select()
      .from(schema.admissionCredentials)
      .where(eq(schema.admissionCredentials.id, body.credentialId));
    expect(stored).toHaveLength(1);
    expect(stored[0]!.examId).toBe(examId);
    expect(stored[0]!.rosterEntryId).toBeNull();
    expect(stored[0]!.operationId).toBe(operationId);
    expect(stored[0]!.tokenDigest).toHaveLength(64);
    expect(stored[0]!.tokenDigest).not.toBe(body.token);
    expect(stored[0]!.consumedAt).toBeNull();
    expect(stored[0]!.revokedAt).toBeNull();

    // A same-operation retry re-reveals nothing.
    const replay = await issueProvisional(examId, {
      operationId,
      ttlSeconds: 3_600,
    });
    expect(replay.statusCode, replay.body).toBe(201);
    expect(replay.json().credentialId).toBe(body.credentialId);
    expect(replay.json().rosterEntryId).toBeNull();
    expect(replay.json().token).toBeNull();
    expect(replay.json().newlyIssued).toBe(false);

    // Audit provenance: the command row says provisional and carries a null
    // roster locator, with no token material of any kind.
    await ctx.drainAuditWritesStrict();
    const audit = await ctx.db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.action, "admission.credential.issue"));
    const mine = audit.filter(
      (row) =>
        (row.metadata as Record<string, unknown>).operationId === operationId,
    );
    expect(mine).toHaveLength(2);
    for (const row of mine) {
      expect(row.metadata).toMatchObject({
        examId,
        rosterEntryId: null,
        credentialKind: "provisional",
      });
      const keys = Object.keys(row.metadata as Record<string, unknown>);
      expect(keys).not.toContain("token");
      expect(keys).not.toContain("tokenDigest");
    }
  });

  it.each(["draft", "closed", "canceled"] as const)(
    "rejects provisional issuance on a %s exam with the same 409",
    async (status) => {
      const examId = await seedExam({ status });
      const res = await issueProvisional(examId, {
        operationId: `op-${randomUUID()}`,
        ttlSeconds: 3_600,
      });

      expect(res.statusCode, res.body).toBe(409);
      expect(res.json().error.code).toBe("RESOURCE_CONFLICT");
      const rows = await ctx.db
        .select()
        .from(schema.admissionCredentials)
        .where(eq(schema.admissionCredentials.examId, examId));
      expect(rows).toHaveLength(0);
    },
  );

  it("rejects provisional issuance on an exam that requires roster admission", async () => {
    const examId = await seedExam({ requireRosterAdmission: true });
    const res = await issueProvisional(examId, {
      operationId: `op-${randomUUID()}`,
      ttlSeconds: 3_600,
    });

    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().error.code).toBe("RESOURCE_CONFLICT");
  });

  it("rejects a ticket that outlives the admission-session entry window", async () => {
    // closeAt + the 30-minute late-entry buffer is the latest a session may
    // start; a ticket expiring after that would outlive its own redemption
    // window (ADR-031 D2.3).
    const examId = await seedExam({
      closeAt: new Date(FIXED_NOW.getTime() + 10 * 60_000),
    });
    const res = await issueProvisional(examId, {
      operationId: `op-${randomUUID()}`,
      ttlSeconds: 3_600,
    });

    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().error.code).toBe("RESOURCE_CONFLICT");
  });

  it("rejects provisional issuance when the deployment ceiling omits the capability", async () => {
    const examId = await seedExam();
    useDefaultCeiling();
    try {
      const res = await issueProvisional(examId, {
        operationId: `op-${randomUUID()}`,
        ttlSeconds: 3_600,
      });

      expect(res.statusCode, res.body).toBe(400);
      expect(res.json().error.code).toBe("VALIDATION_ERROR");
      expect(res.json().error.details).toMatchObject({
        capability: "admission.provisional",
      });
    } finally {
      useProvisionalAppended();
    }
  });

  it("rejects the same operationId reused on another exam with a same-shape 409", async () => {
    const examA = await seedExam();
    const examB = await seedExam();
    const operationId = `op-${randomUUID()}`;

    const first = await issueProvisional(examA, {
      operationId,
      ttlSeconds: 3_600,
    });
    expect(first.statusCode, first.body).toBe(201);
    const credentialId = first.json().credentialId as string;

    const second = await issueProvisional(examB, {
      operationId,
      ttlSeconds: 3_600,
    });
    expect(second.statusCode, second.body).toBe(409);
    expect(second.json().error.code).toBe("RESOURCE_CONFLICT");
    // The conflict response never reveals the winner's identity or token.
    expect(second.json()).not.toHaveProperty("credentialId");
    expect(second.json()).not.toHaveProperty("token");
    expect(second.body).not.toContain(credentialId);

    const rows = await ctx.db
      .select()
      .from(schema.admissionCredentials)
      .where(eq(schema.admissionCredentials.operationId, operationId));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.examId).toBe(examA);
  });
});

describe("provisional credential and session revocation (ADR-031 D2.2/D12)", () => {
  it("audits a provisional ticket revoke with a nullable locator and row kind", async () => {
    const examId = await seedExam();
    const { row } = await createAdmissionCredentialRepo(ctx.db).issue(
      tenantContext(),
      {
        examId,
        rosterEntryId: null,
        tokenDigest: randomDigest(),
        issuedAt: FIXED_NOW,
        expiresAt: new Date(FIXED_NOW.getTime() + HOUR_MS),
        issuedBy: ctx.admin.id,
        operationId: `op-${randomUUID()}`,
      },
    );

    const revoked = await ctx.app.inject({
      method: "DELETE",
      url: `/api/exams/${examId}/admission-credentials/${row.id}`,
      ...adminCookies(),
    });
    expect(revoked.statusCode, revoked.body).toBe(200);
    expect(revoked.json()).toEqual({ revoked: true, id: row.id });

    await ctx.drainAuditWritesStrict();
    const audit = await ctx.db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.action, "admission.credential.revoke"));
    expect(audit).toHaveLength(1);
    expect(audit[0]!.metadata).toMatchObject({
      examId,
      rosterEntryId: null,
      credentialId: row.id,
      credentialKind: "provisional",
    });
  });

  it("audits a provisional session revoke with the derived credential kind", async () => {
    const examId = await seedExam();
    const profileId = randomUUID();
    await ctx.db.insert(schema.candidateProfiles).values({
      id: profileId,
      organizationId: ctx.org.id,
      userId: null,
      fields: {},
      source: "provisional",
      createdAt: FIXED_NOW,
      updatedAt: FIXED_NOW,
    });
    const { row: credential } = await createAdmissionCredentialRepo(
      ctx.db,
    ).issue(tenantContext(), {
      examId,
      rosterEntryId: null,
      tokenDigest: randomDigest(),
      issuedAt: FIXED_NOW,
      expiresAt: new Date(FIXED_NOW.getTime() + HOUR_MS),
      issuedBy: ctx.admin.id,
      operationId: `op-${randomUUID()}`,
    });
    const session = await createAdmissionSessionRepo(ctx.db).create(
      tenantContext(),
      {
        examId,
        rosterEntryId: null,
        candidateProfileId: profileId,
        tokenDigest: randomDigest(),
        issuedAt: FIXED_NOW,
        expiresAt: new Date(FIXED_NOW.getTime() + 24 * HOUR_MS),
        createdByCredentialId: credential.id,
      },
    );

    const revoked = await ctx.app.inject({
      method: "DELETE",
      url: `/api/exams/${examId}/admission-sessions/${session.id}`,
      ...adminCookies(),
    });
    expect(revoked.statusCode, revoked.body).toBe(200);

    await ctx.drainAuditWritesStrict();
    const audit = await ctx.db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.action, "admission.session.revoke"));
    expect(audit).toHaveLength(1);
    expect(audit[0]!.metadata).toMatchObject({
      examId,
      sessionId: session.id,
      credentialKind: "provisional",
    });
  });
});

describe("provisional credential redemption (ADR-031 D2.4/D9/D10/SI1)", () => {
  afterEach(() => {
    ctx.setNow(FIXED_NOW);
  });

  it("redeems a provisional ticket into a positive unbound identity and completes the candidate loop", async () => {
    ctx.setNow(null);
    const examId = await seedLoopExam({ requireQueue: true });
    const operationId = `op-${randomUUID()}`;
    const issue = await issueProvisional(examId, {
      operationId,
      ttlSeconds: 3_600,
    });
    expect(issue.statusCode, issue.body).toBe(201);
    const credentialId = issue.json().credentialId as string;
    const token = issue.json().token as string;

    const profilesBefore = await countProvisionalProfiles();
    const redeem = await redeemProvisional(token);
    expect(redeem.statusCode, redeem.body).toBe(200);
    const sessionCookie = admissionSessionCookie(redeem);

    // Exactly one row per write class (D2.4): profile, enrollment, session,
    // audit; the credential is CAS-consumed.
    const sessions = await ctx.db
      .select()
      .from(schema.admissionSessions)
      .where(eq(schema.admissionSessions.examId, examId));
    expect(sessions).toHaveLength(1);
    const session = sessions[0]!;
    expect(session.rosterEntryId).toBeNull();
    // SI1 write-side coupling: the session points at the PROVISIONAL ticket.
    expect(session.createdByCredentialId).toBe(credentialId);
    expect(session.boundAttemptId).toBeNull();

    const profiles = await ctx.db
      .select()
      .from(schema.candidateProfiles)
      .where(eq(schema.candidateProfiles.id, session.candidateProfileId));
    expect(profiles).toHaveLength(1);
    // D2.1: a REAL identity row — userId NULL with the explicit provenance.
    expect(profiles[0]!.userId).toBeNull();
    expect(profiles[0]!.source).toBe("provisional");
    expect(profiles[0]!.fields).toEqual({});
    expect(await countProvisionalProfiles()).toBe(profilesBefore + 1);

    const enrollments = await ctx.db
      .select()
      .from(schema.examEnrollments)
      .where(
        and(
          eq(schema.examEnrollments.examId, examId),
          eq(schema.examEnrollments.candidateId, session.candidateProfileId),
        ),
      );
    expect(enrollments).toHaveLength(1);
    expect(enrollments[0]!.status).toBe("assigned");

    const consumed = await ctx.db
      .select()
      .from(schema.admissionCredentials)
      .where(eq(schema.admissionCredentials.id, credentialId));
    expect(consumed[0]!.consumedAt).not.toBeNull();

    const redemptionAudits = (
      await ctx.db
        .select()
        .from(schema.auditLogs)
        .where(eq(schema.auditLogs.action, "admission.credential.redeem"))
    ).filter(
      (row) =>
        (row.metadata as Record<string, unknown>).credentialId === credentialId,
    );
    expect(redemptionAudits).toHaveLength(1);
    expect(redemptionAudits[0]!.actorId).toBe(
      `candidate:${session.candidateProfileId}`,
    );
    expect(redemptionAudits[0]!.metadata).toMatchObject({
      credentialId,
      examId,
      sessionId: session.id,
      credentialKind: "provisional",
    });
    expect(redemptionAudits[0]!.metadata).not.toHaveProperty("token");
    expect(redemptionAudits[0]!.metadata).not.toHaveProperty("tokenDigest");

    // D2.5: source-mapped placeholder and source-derived short code.
    const me = await ctx.app.inject({
      method: "GET",
      url: "/api/auth/me",
      cookies: { "admission-session": sessionCookie },
    });
    expect(me.statusCode, me.body).toBe(200);
    expect(me.json()).toMatchObject({
      id: session.candidateProfileId,
      name: "临时考生",
      username: `provisional-${session.candidateProfileId.slice(0, 8)}`,
      principal: "candidate_session",
    });
    expect(me.json().capabilities).not.toContain("score.own.view");

    // D10: waiting/start/save/heartbeat/restore/submit all run through the
    // ONE CandidateActor and the ONE ownership predicate.
    const queue = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/queue`,
      cookies: { "admission-session": sessionCookie },
    });
    expect(queue.statusCode, queue.body).toBe(200);
    expect(queue.json().status).toBe("ready");

    const start = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/start`,
      cookies: { "admission-session": sessionCookie },
    });
    expect(start.statusCode, start.body).toBe(201);
    const attemptId = start.json().id as string;

    const attemptRows = await ctx.db
      .select()
      .from(schema.examAttempts)
      .where(eq(schema.examAttempts.id, attemptId));
    expect(attemptRows[0]!.candidateId).toBe(session.candidateProfileId);

    const take = await ctx.app.inject({
      method: "GET",
      url: `/api/candidate/attempts/${attemptId}/take`,
      cookies: { "admission-session": sessionCookie },
    });
    expect(take.statusCode, take.body).toBe(200);

    const save = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${attemptId}/answers/${LOOP_QUESTION_ID}`,
      payload: {
        attemptId,
        questionId: LOOP_QUESTION_ID,
        answer: true,
        clientSeq: 1,
        clientSavedAt: new Date().toISOString(),
        baseVersion: 0,
      },
      cookies: { "admission-session": sessionCookie },
    });
    expect(save.statusCode, save.body).toBe(200);
    expect(save.json().accepted).toBe(true);

    const heartbeat = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${attemptId}/heartbeat`,
      cookies: { "admission-session": sessionCookie },
    });
    expect(heartbeat.statusCode, heartbeat.body).toBe(200);

    const restore = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${attemptId}/restore`,
      cookies: { "admission-session": sessionCookie },
    });
    expect(restore.statusCode, restore.body).toBe(200);

    const submit = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${attemptId}/submit`,
      payload: { attemptId },
      cookies: { "admission-session": sessionCookie },
    });
    expect(submit.statusCode, submit.body).toBe(200);
    expect(submit.json().status).toMatch(/submitted|graded/);

    const detail = await ctx.app.inject({
      method: "GET",
      url: `/api/candidate/exams/${examId}`,
      cookies: { "admission-session": sessionCookie },
    });
    expect(detail.statusCode, detail.body).toBe(200);

    // D10 result: the submission confirmation is visible to the session, but
    // self-service scoring stays closed (no ScoreOwnView on the fixed set).
    const result = await ctx.app.inject({
      method: "GET",
      url: `/api/scores/attempts/${attemptId}`,
      cookies: { "admission-session": sessionCookie },
    });
    expect(result.statusCode, result.body).toBe(401);
  });

  it("concurrent redemption of one provisional ticket mints exactly one identity", async () => {
    const examId = await seedLoopExam();
    const issue = await issueProvisional(examId, {
      operationId: `op-${randomUUID()}`,
      ttlSeconds: 3_600,
    });
    expect(issue.statusCode, issue.body).toBe(201);
    const credentialId = issue.json().credentialId as string;
    const token = issue.json().token as string;

    const profilesBefore = await countProvisionalProfiles();
    const [first, second] = await Promise.all([
      redeemProvisional(token),
      redeemProvisional(token),
    ]);
    const statuses = [first.statusCode, second.statusCode].sort();
    expect(statuses).toEqual([200, 409]);

    // Acceptance 1: the loser is indistinguishable from an unknown ticket.
    const loser = first.statusCode === 409 ? first : second;
    const unknown = await redeemProvisional(
      "unknown-provisional-token-000000000000",
    );
    expect(unknown.statusCode).toBe(409);
    expect(stripRequestId(loser.body)).toEqual(stripRequestId(unknown.body));

    const sessions = await ctx.db
      .select()
      .from(schema.admissionSessions)
      .where(eq(schema.admissionSessions.examId, examId));
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.createdByCredentialId).toBe(credentialId);

    // The CAS single winner guarantees one profile and one enrollment.
    expect(await countProvisionalProfiles()).toBe(profilesBefore + 1);
    const enrollments = await ctx.db
      .select()
      .from(schema.examEnrollments)
      .where(
        and(
          eq(schema.examEnrollments.examId, examId),
          eq(
            schema.examEnrollments.candidateId,
            sessions[0]!.candidateProfileId,
          ),
        ),
      );
    expect(enrollments).toHaveLength(1);

    const redemptionAudits = (
      await ctx.db
        .select()
        .from(schema.auditLogs)
        .where(eq(schema.auditLogs.action, "admission.credential.redeem"))
    ).filter(
      (row) => (row.metadata as Record<string, unknown>).examId === examId,
    );
    expect(redemptionAudits).toHaveLength(1);
  });

  it("rejects canceled/archived/roster-flagged exams and a withdrawn ceiling with the same-shape 409 and no writes", async () => {
    // Positive control: the very same shapes are redeemable when allowed
    // (this assertion is why the negative arms below are not vacuous).
    const controlExam = await seedLoopExam();
    const controlIssue = await issueProvisional(controlExam, {
      operationId: `op-${randomUUID()}`,
      ttlSeconds: 3_600,
    });
    expect(controlIssue.statusCode, controlIssue.body).toBe(201);
    expect(
      (await redeemProvisional(controlIssue.json().token as string)).statusCode,
    ).toBe(200);

    const unknown = await redeemProvisional(
      "unknown-provisional-token-000000000000",
    );
    expect(unknown.statusCode).toBe(409);
    const strip = (body: string) => {
      const parsed = JSON.parse(body) as { error: Record<string, unknown> };
      delete (parsed.error as Record<string, unknown>).requestId;
      return parsed.error;
    };

    const issueDirect = async (examId: string, token: string) => {
      const { row } = await createAdmissionCredentialRepo(ctx.db).issue(
        tenantContext(),
        {
          examId,
          rosterEntryId: null,
          tokenDigest: hashToken(token),
          issuedAt: new Date(),
          expiresAt: new Date(Date.now() + HOUR_MS),
          issuedBy: ctx.admin.id,
          operationId: `op-${randomUUID()}`,
        },
      );
      return row;
    };

    for (const status of ["canceled", "archived"] as const) {
      const examId = await seedLoopExam({ status });
      const token = randomDigest();
      const credential = await issueDirect(examId, token);
      const res = await redeemProvisional(token);
      expect(res.statusCode, res.body).toBe(409);
      expect(strip(res.body)).toEqual(strip(unknown.body));
      const sessions = await ctx.db
        .select()
        .from(schema.admissionSessions)
        .where(eq(schema.admissionSessions.examId, examId));
      expect(sessions).toHaveLength(0);
      const row = await ctx.db
        .select()
        .from(schema.admissionCredentials)
        .where(eq(schema.admissionCredentials.id, credential.id));
      expect(row[0]!.consumedAt).toBeNull();
    }

    const flaggedExam = await seedLoopExam({ requireRosterAdmission: true });
    const flaggedToken = randomDigest();
    await issueDirect(flaggedExam, flaggedToken);
    const flagged = await redeemProvisional(flaggedToken);
    expect(flagged.statusCode, flagged.body).toBe(409);
    expect(strip(flagged.body)).toEqual(strip(unknown.body));
    const flaggedSessions = await ctx.db
      .select()
      .from(schema.admissionSessions)
      .where(eq(schema.admissionSessions.examId, flaggedExam));
    expect(flaggedSessions).toHaveLength(0);

    // R2/D11.1: withdrawing the deployment ceiling stops NEW entry with the
    // SAME shape and consumes nothing; re-appending makes the SAME token
    // redeem (registration alone never widened behavior, the guard sealed it).
    const ceilingExam = await seedLoopExam();
    const ceilingIssue = await issueProvisional(ceilingExam, {
      operationId: `op-${randomUUID()}`,
      ttlSeconds: 3_600,
    });
    expect(ceilingIssue.statusCode, ceilingIssue.body).toBe(201);
    const ceilingToken = ceilingIssue.json().token as string;
    useDefaultCeiling();
    try {
      const withdrawn = await redeemProvisional(ceilingToken);
      expect(withdrawn.statusCode, withdrawn.body).toBe(409);
      expect(strip(withdrawn.body)).toEqual(strip(unknown.body));
      const sessions = await ctx.db
        .select()
        .from(schema.admissionSessions)
        .where(eq(schema.admissionSessions.examId, ceilingExam));
      expect(sessions).toHaveLength(0);
    } finally {
      useProvisionalAppended();
    }
    const restored = await redeemProvisional(ceilingToken);
    expect(restored.statusCode, restored.body).toBe(200);
  });

  it.each([
    { mutation: "roster enable" as const },
    { mutation: "canceled status" as const },
  ])(
    "locked re-check observes a $mutation injected inside the redemption transaction (no concurrent writer)",
    async ({ mutation }) => {
      ctx.setNow(null);
      const examId = await seedLoopExam();
      const issue = await issueProvisional(examId, {
        operationId: `op-${randomUUID()}`,
        ttlSeconds: 3_600,
      });
      expect(issue.statusCode, issue.body).toBe(201);
      const credentialId = issue.json().credentialId as string;
      const token = issue.json().token as string;
      const profilesBefore = await countProvisionalProfiles();

      // INJECTION, not concurrency: the CAS UPDATE fires a BEFORE UPDATE
      // trigger that mutates the EXAM row INSIDE this redemption transaction,
      // after the pre-transaction read already saw the old row. The trigger
      // neither commits nor represents a second writer; it only proves the
      // locked findByIdForUpdate re-check observes a state change that the
      // snapshot read cannot. Physical concurrency (lock wait + 40001 retry)
      // is proven by the lock-wait barrier test below.
      const mutationSql =
        mutation === "roster enable"
          ? "UPDATE exams SET control_flags = jsonb_set(control_flags, '{requireRosterAdmission}', 'true'::jsonb), updated_at = now() WHERE id = NEW.exam_id;"
          : "UPDATE exams SET status = 'canceled', updated_at = now() WHERE id = NEW.exam_id;";
      await ctx.db.execute(
        sql.raw(`
        CREATE OR REPLACE FUNCTION tmp_provisional_lock_recheck() RETURNS trigger AS $$
        BEGIN
          IF NEW.consumed_at IS NOT NULL AND OLD.consumed_at IS NULL THEN
            ${mutationSql}
          END IF;
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;
      `),
      );
      await ctx.db.execute(
        sql.raw(
          "DROP TRIGGER IF EXISTS tmp_provisional_lock_recheck ON admission_credentials;",
        ),
      );
      // The row-level WHEN bounds a leftover trigger (a crashed run cannot
      // execute the finally DROP) to THIS test's credential: any other row is
      // inert in later runs on a reused worker database.
      await ctx.db.execute(
        sql.raw(
          `CREATE TRIGGER tmp_provisional_lock_recheck BEFORE UPDATE ON admission_credentials FOR EACH ROW WHEN (NEW.id = '${credentialId}') EXECUTE FUNCTION tmp_provisional_lock_recheck();`,
        ),
      );
      try {
        const res = await redeemProvisional(token);
        expect(res.statusCode, res.body).toBe(409);
        expect(res.json().error.code).toBe("RESOURCE_CONFLICT");
        const unknown = await redeemProvisional(
          "unknown-provisional-token-000000000000",
        );
        expect(stripRequestId(res.body)).toEqual(stripRequestId(unknown.body));

        // The whole redemption (including the trigger's mutation) rolled
        // back: no identity, no session, no consumption.
        const sessions = await ctx.db
          .select()
          .from(schema.admissionSessions)
          .where(eq(schema.admissionSessions.examId, examId));
        expect(sessions).toHaveLength(0);
        expect(await countProvisionalProfiles()).toBe(profilesBefore);
        const stored = await ctx.db
          .select()
          .from(schema.admissionCredentials)
          .where(eq(schema.admissionCredentials.examId, examId));
        expect(stored).toHaveLength(1);
        expect(stored[0]!.consumedAt).toBeNull();

        const exam = await ctx.db
          .select()
          .from(schema.exams)
          .where(eq(schema.exams.id, examId));
        expect(exam[0]!.status).not.toBe("canceled");
        expect(exam[0]!.controlFlags.requireRosterAdmission).toBe(false);
      } finally {
        await ctx.db.execute(
          sql.raw(
            "DROP TRIGGER IF EXISTS tmp_provisional_lock_recheck ON admission_credentials;",
          ),
        );
        await ctx.db.execute(
          sql.raw("DROP FUNCTION IF EXISTS tmp_provisional_lock_recheck();"),
        );
      }
    },
  );

  it(
    "rejects a roster enable committed while the redemption waits on the exam lock (Acceptance 25)",
    { timeout: 20_000 },
    async () => {
      ctx.setNow(null);
      const examId = await seedLoopExam();
      const issue = await issueProvisional(examId, {
        operationId: `op-${randomUUID()}`,
        ttlSeconds: 3_600,
      });
      expect(issue.statusCode, issue.body).toBe(201);
      const token = issue.json().token as string;
      const profilesBefore = await countProvisionalProfiles();

      // A SECOND physical connection to the SAME database/schema holds the exam
      // row lock and flips the flag, like a concurrent enable that commits
      // between the redemption's pre-transaction read and its locked re-check.
      const schemaRows = await ctx.conn.sql<{ schema: string }[]>`
      select current_schema() as schema
    `;
      const baseUrl = new URL(resolveTestBranchUrl(process.env));
      baseUrl.pathname = `/${ctx.conn.sql.options.database}`;
      const side = await createDatabase(
        baseUrl.toString(),
        schemaRows[0]!.schema,
      );
      const observer = await createDatabase(baseUrl.toString());

      let releaseLock!: () => void;
      const holdLock = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
      let signalLocked!: () => void;
      const lockAcquired = new Promise<void>((resolve) => {
        signalLocked = resolve;
      });
      const holder = side.db.transaction(async (tx) => {
        await tx.execute(
          sql`select id from exams where id = ${examId} for update`,
        );
        await tx.execute(
          sql`update exams set control_flags = jsonb_set(control_flags, '{requireRosterAdmission}', 'true'::jsonb), updated_at = now() where id = ${examId}`,
        );
        signalLocked();
        await holdLock;
      });
      holder.catch(() => undefined);

      try {
        await lockAcquired;
        const pending = redeemProvisional(token);
        // Liveness probe: wait (bounded) until OUR redemption is parked on
        // the exam row lock. Poll on a THIRD connection and scope the
        // predicate to this database and this exact statement: pg_locks is
        // CLUSTER-wide, so counting any ungranted lock would let another test
        // worker's wait release the holder before our transaction even queued
        // (see attempts/lease-key-order.test.ts). The 10s ceiling matches the
        // repo precedent (redemption-revocation-race.test.ts:247); a longer
        // ceiling cannot make a broken race pass — the probe must OBSERVE the
        // wait, and a miss fails loudly below (pgConcurrencyProbes.ts header:
        // bounded polling with explicit failure, never a sleep-retry mask).
        const deadline = Date.now() + 10_000;
        let waiting = false;
        while (Date.now() < deadline) {
          const locks = await observer.sql<{ count: number }[]>`
            select count(*)::int as count
            from pg_stat_activity
            where datname = current_database()
              and wait_event_type = 'Lock'
              and state = 'active'
              and pid <> pg_backend_pid()
              and query like '%from "exams"%'
              and query like '%for update%'
          `;
          if (locks[0]!.count > 0) {
            waiting = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        if (!waiting) {
          throw new Error(
            "liveness miss: redemption did not park on the exam row lock within 10s",
          );
        }
        releaseLock();
        await holder;

        const res = await pending;
        expect(res.statusCode, res.body).toBe(409);
        expect(res.json().error.code).toBe("RESOURCE_CONFLICT");

        // The retry observed the committed enable and rolled everything back:
        // no identity, no session, no consumption; the enable itself stands.
        const sessions = await ctx.db
          .select()
          .from(schema.admissionSessions)
          .where(eq(schema.admissionSessions.examId, examId));
        expect(sessions).toHaveLength(0);
        expect(await countProvisionalProfiles()).toBe(profilesBefore);
        const stored = await ctx.db
          .select()
          .from(schema.admissionCredentials)
          .where(eq(schema.admissionCredentials.examId, examId));
        expect(stored).toHaveLength(1);
        expect(stored[0]!.consumedAt).toBeNull();
        const exam = await ctx.db
          .select()
          .from(schema.exams)
          .where(eq(schema.exams.id, examId));
        expect(exam[0]!.controlFlags.requireRosterAdmission).toBe(true);
      } finally {
        releaseLock();
        await holder.catch(() => undefined);
        await observer.sql.end();
        await side.sql.end();
      }
    },
  );

  it("admits a provisional candidate only when the queue batch releases (waiting -> start)", async () => {
    const base = new Date(Date.now() + 60_000);
    ctx.setNow(base);
    const examId = await seedLoopExam({
      requireQueue: true,
      batchSize: 1,
      batchInterval: 60,
    });

    const issueFirst = await issueProvisional(examId, {
      operationId: `op-${randomUUID()}`,
      ttlSeconds: 3_600,
    });
    expect(issueFirst.statusCode, issueFirst.body).toBe(201);
    const firstRedeem = await redeemProvisional(
      issueFirst.json().token as string,
    );
    expect(firstRedeem.statusCode, firstRedeem.body).toBe(200);
    const firstSession = admissionSessionCookie(firstRedeem);
    const firstQueue = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/queue`,
      cookies: { "admission-session": firstSession },
    });
    expect(firstQueue.statusCode, firstQueue.body).toBe(200);
    expect(firstQueue.json().status).toBe("ready");

    const issueSecond = await issueProvisional(examId, {
      operationId: `op-${randomUUID()}`,
      ttlSeconds: 3_600,
    });
    expect(issueSecond.statusCode, issueSecond.body).toBe(201);
    const secondRedeem = await redeemProvisional(
      issueSecond.json().token as string,
    );
    expect(secondRedeem.statusCode, secondRedeem.body).toBe(200);
    const secondSession = admissionSessionCookie(secondRedeem);

    // One second later batch 2 has not released (batchInterval = 60s).
    ctx.setNow(new Date(base.getTime() + 1_000));
    const waiting = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/queue`,
      cookies: { "admission-session": secondSession },
    });
    expect(waiting.statusCode, waiting.body).toBe(200);
    expect(waiting.json().status).toBe("waiting");
    const rejectedStart = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/start`,
      cookies: { "admission-session": secondSession },
    });
    expect(rejectedStart.statusCode, rejectedStart.body).toBe(409);

    // Past one batch interval the demand-driven reconcile admits batch 2.
    ctx.setNow(new Date(base.getTime() + 61_000));
    const released = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/queue`,
      cookies: { "admission-session": secondSession },
    });
    expect(released.statusCode, released.body).toBe(200);
    expect(released.json().status).toBe("ready");
    const started = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/start`,
      cookies: { "admission-session": secondSession },
    });
    expect(started.statusCode, started.body).toBe(201);
  });

  it("keeps a live provisional attempt working after the session's natural expiry", async () => {
    ctx.setNow(null);
    const examId = await seedLoopExam();
    const issue = await issueProvisional(examId, {
      operationId: `op-${randomUUID()}`,
      ttlSeconds: 3_600,
    });
    expect(issue.statusCode, issue.body).toBe(201);
    const redeem = await redeemProvisional(issue.json().token as string);
    expect(redeem.statusCode, redeem.body).toBe(200);
    const sessionCookie = admissionSessionCookie(redeem);

    const start = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/start`,
      cookies: { "admission-session": sessionCookie },
    });
    expect(start.statusCode, start.body).toBe(201);
    const attemptId = start.json().id as string;

    // SI3: expiresAt bounds NEW entry only; once bound to a live attempt the
    // attempt deadline is the continuity authority.
    const sessions = await ctx.db
      .select()
      .from(schema.admissionSessions)
      .where(eq(schema.admissionSessions.examId, examId));
    await ctx.db
      .update(schema.admissionSessions)
      .set({
        issuedAt: new Date(Date.now() - 3_600_000),
        expiresAt: new Date(Date.now() - 60_000),
      })
      .where(eq(schema.admissionSessions.id, sessions[0]!.id));

    const me = await ctx.app.inject({
      method: "GET",
      url: "/api/auth/me",
      cookies: { "admission-session": sessionCookie },
    });
    expect(me.statusCode, me.body).toBe(200);

    const save = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${attemptId}/answers/${LOOP_QUESTION_ID}`,
      payload: {
        attemptId,
        questionId: LOOP_QUESTION_ID,
        answer: true,
        clientSeq: 1,
        clientSavedAt: new Date().toISOString(),
        baseVersion: 0,
      },
      cookies: { "admission-session": sessionCookie },
    });
    expect(save.statusCode, save.body).toBe(200);

    const heartbeat = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${attemptId}/heartbeat`,
      cookies: { "admission-session": sessionCookie },
    });
    expect(heartbeat.statusCode, heartbeat.body).toBe(200);
  });

  it("revokes the provisional session immediately while the attempt stays in_progress (SI4)", async () => {
    ctx.setNow(null);
    const examId = await seedLoopExam();
    const issue = await issueProvisional(examId, {
      operationId: `op-${randomUUID()}`,
      ttlSeconds: 3_600,
    });
    expect(issue.statusCode, issue.body).toBe(201);
    const redeem = await redeemProvisional(issue.json().token as string);
    expect(redeem.statusCode, redeem.body).toBe(200);
    const sessionCookie = admissionSessionCookie(redeem);

    const start = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/start`,
      cookies: { "admission-session": sessionCookie },
    });
    expect(start.statusCode, start.body).toBe(201);
    const attemptId = start.json().id as string;

    const sessions = await ctx.db
      .select()
      .from(schema.admissionSessions)
      .where(eq(schema.admissionSessions.examId, examId));
    const revoked = await ctx.app.inject({
      method: "DELETE",
      url: `/api/exams/${examId}/admission-sessions/${sessions[0]!.id}`,
      ...adminCookies(),
    });
    expect(revoked.statusCode, revoked.body).toBe(200);

    const me = await ctx.app.inject({
      method: "GET",
      url: "/api/auth/me",
      cookies: { "admission-session": sessionCookie },
    });
    expect(me.statusCode, me.body).toBe(401);
    expect(me.json().error.code).toBe("ADMISSION_SESSION_ENDED");

    // Revocation is not a submission (SI4).
    const attempts = await ctx.db
      .select()
      .from(schema.examAttempts)
      .where(eq(schema.examAttempts.id, attemptId));
    expect(attempts[0]!.status).toBe("in_progress");
    expect(attempts[0]!.submittedAt).toBeNull();
  });
});
