import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { schema } from "@exam/db/schema/pg";
import { hashPassword } from "@exam/auth/password";
import { signJWT } from "@exam/auth/session";
import { resetRuntimeConfigForTest } from "../../config/runtimeConfig.js";
import { resetResolvedProductConfigurationForTest } from "../../product/compositionRoot.js";
import { getRuntimeConfig } from "../../config/runtimeConfig.js";
import type { TestContext } from "../testHelpers.js";
import { buildTestApp, uniquePrefix } from "../testHelpers.js";
import admissionRosterRoutes from "../admissionRoster.js";
import admissionRedemptionRoutes from "../admissionRedemption.js";
import candidateBindingRoutes from "../candidateBinding.js";
import attemptRoutes from "../attempts.js";
import scoreRoutes from "../scores.js";
import courseRoutes from "../course.js";
import questionRoutes from "../question.js";
import examRoutes from "../exam.js";

/**
 * S5 evidence cells (ADR-030 D2/D3, #645):
 *
 *   N-03 — credential / session / roster revocations take effect on the NEXT
 *          protected operation (no cache window), each of the three audit
 *          actions lands exactly once, and revocation never changes the
 *          attempt's terminal state (revoke ≠ submit).
 *   F-11 — Q5.1/C1 behavioral proof: after unbind the original account's
 *          read of the historical attempt is 404; after a privileged
 *          correction the NEW bound account reads it under the EXISTING
 *          score-visibility rules (C1 = no per-access re-review).
 */

const ORIGINAL_PRESET = process.env.PRODUCT_PRESET;
const ORIGINAL_APPEND = process.env.PRODUCT_CAPABILITIES_APPEND;

let ctx: TestContext;
let courseId: string;
let questionId: string;

function adminCookies() {
  return { cookies: { "auth-token": ctx.adminToken } };
}

function usePairAppended(): void {
  process.env.PRODUCT_CAPABILITIES_APPEND =
    "admission.roster,attempt.single_device";
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
}

async function seedCourseAndQuestion(): Promise<void> {
  const now = new Date();
  courseId = randomUUID();
  await ctx.db.insert(schema.courses).values({
    id: courseId,
    organizationId: ctx.org.id,
    name: "N03 Course",
    code: `N03-${courseId.slice(0, 4)}`,
    description: "",
    createdAt: now,
    updatedAt: now,
  });
  questionId = randomUUID();
  await ctx.db.insert(schema.questions).values({
    id: questionId,
    organizationId: ctx.org.id,
    courseId,
    type: "single_choice",
    content: "1+1=?",
    contentDocument: null,
    answerMode: null,
    options: [
      { id: "a", content: "1" },
      { id: "b", content: "2" },
    ],
    standardAnswer: "b",
    attachments: [],
    score: 50,
    difficulty: 1,
    tags: [],
    gradingRule: {
      multiSelectScoring: "all_correct_full",
      fillBlankMatchMode: "exact",
    },
    rubric: null,
    createdAt: now,
    updatedAt: now,
  } as never);
}

async function seedRosterExam(requireQueue: boolean): Promise<string> {
  const now = new Date();
  const id = randomUUID();
  await ctx.db.insert(schema.exams).values({
    id,
    organizationId: ctx.org.id,
    title: `N03 Exam ${id.slice(0, 4)}`,
    description: "",
    courseId,
    status: "published",
    timingMode: "timed_window",
    durationMinutes: 60,
    openAt: now,
    closeAt: new Date(now.getTime() + 86_400_000),
    passingScore: 0,
    totalScore: 50,
    questionSelectionMode: "manual",
    questionIds: [questionId],
    questionSnapshot: [
      {
        originalQuestionId: questionId,
        type: "single_choice",
        content: "1+1=?",
        contentDocument: null,
        answerMode: null,
        attachments: [],
        options: [
          { id: "a", content: "1" },
          { id: "b", content: "2" },
        ],
        standardAnswer: "b",
        score: 50,
        gradingRule: {
          multiSelectScoring: "all_correct_full",
          fillBlankMatchMode: "exact",
        },
        order: 0,
        rubric: null,
      },
    ],
    controlFlags: {
      shuffleQuestions: false,
      shuffleOptions: false,
      detectTabSwitch: false,
      disableCopyPaste: false,
      requireQueue,
      requireRosterAdmission: true,
      requireSingleActiveDevice: false,
      batchSize: 1,
      batchInterval: 1,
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

async function registerEntry(examId: string, key: string): Promise<string> {
  const res = await ctx.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/roster`,
    payload: { registrationKey: key, snapshot: { name: "N03 考生" } },
    ...adminCookies(),
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().id as string;
}

async function issueCredential(
  examId: string,
  rosterEntryId: string,
): Promise<string> {
  const res = await ctx.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/admission-credentials`,
    payload: {
      rosterEntryId,
      operationId: `op-${randomUUID()}`,
      ttlSeconds: 3_600,
    },
    ...adminCookies(),
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().token as string;
}

/** Staff enrolls the materialized roster profile (non-queue exam entry). */
async function adminEnrollProfile(
  examId: string,
  rosterEntryId: string,
): Promise<string> {
  const entry = (
    await ctx.db
      .select()
      .from(schema.examRosterEntries)
      .where(eq(schema.examRosterEntries.id, rosterEntryId))
  )[0]!;
  const profileId = entry.candidateProfileId!;
  const enroll = await ctx.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/enrollments`,
    payload: { candidateIds: [profileId] },
    ...adminCookies(),
  });
  expect(enroll.statusCode, enroll.body).toBe(200);
  return profileId;
}

function sessionCookieFrom(response: {
  headers: Record<string, unknown>;
}): string {
  const setCookie = response.headers["set-cookie"] as unknown;
  const line = (Array.isArray(setCookie) ? setCookie[0] : setCookie) as string;
  return line.split(";")[0]!.split("=").slice(1).join("=");
}

function stripRequestId(body: string): Record<string, unknown> {
  const parsed = JSON.parse(body) as { error: Record<string, unknown> };
  delete (parsed.error as Record<string, unknown>).requestId;
  return parsed.error;
}

async function auditRows(action: string, targetId?: string) {
  await ctx.drainAuditWritesStrict();
  return ctx.db
    .select()
    .from(schema.auditLogs)
    .where(
      targetId === undefined
        ? eq(schema.auditLogs.action, action)
        : and(
            eq(schema.auditLogs.action, action),
            eq(schema.auditLogs.targetId, targetId),
          ),
    );
}

/** Creates an account candidate (user + role assignment + JWT). */
async function createAccountCandidate(
  name: string,
): Promise<{ userId: string; token: string }> {
  const now = new Date();
  const userId = randomUUID();
  await ctx.db.insert(schema.users).values({
    id: userId,
    organizationId: ctx.org.id,
    username: `n03-${uniquePrefix()}`,
    passwordHash: await hashPassword("password123"),
    name,
    role: "Candidate",
    isActive: true,
    createdAt: now,
    updatedAt: now,
  });
  await ctx.db.insert(schema.userRoleAssignments).values({
    id: randomUUID(),
    organizationId: ctx.org.id,
    userId,
    role: "Candidate",
    isPrimary: true,
    isActive: true,
    createdAt: now,
    updatedAt: now,
  });
  const token = signJWT(
    {
      actorId: userId,
      role: "Candidate",
      organizationId: ctx.org.id,
      authEpoch: 0,
    },
    getRuntimeConfig().authSecret.jwtSecret,
  );
  return { userId, token };
}

async function createReviewerAdmin(): Promise<string> {
  const now = new Date();
  const userId = randomUUID();
  await ctx.db.insert(schema.users).values({
    id: userId,
    organizationId: ctx.org.id,
    username: `n03-rev-${uniquePrefix()}`,
    passwordHash: await hashPassword("password123"),
    name: "N03 Reviewer Admin",
    role: "Admin",
    isActive: true,
    createdAt: now,
    updatedAt: now,
  });
  await ctx.db.insert(schema.userRoleAssignments).values({
    id: randomUUID(),
    organizationId: ctx.org.id,
    userId,
    role: "Admin",
    isPrimary: true,
    isActive: true,
    createdAt: now,
    updatedAt: now,
  });
  return userId;
}

beforeAll(async () => {
  usePairAppended();
  ctx = await buildTestApp(async (fastify) => {
    await fastify.register(courseRoutes);
    await fastify.register(questionRoutes);
    await fastify.register(examRoutes, { prefix: "" });
    await fastify.register(admissionRosterRoutes);
    await fastify.register(admissionRedemptionRoutes);
    await fastify.register(candidateBindingRoutes);
    await fastify.register(attemptRoutes);
    await fastify.register(scoreRoutes);
  });
  await seedCourseAndQuestion();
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

describe("N-03 — revocation immediacy, three audit actions, terminal state untouched", () => {
  it("session revoke blocks the NEXT protected operation while the attempt stays in_progress", async () => {
    const examId = await seedRosterExam(false);
    const entryId = await registerEntry(examId, "n03-session");
    const token = await issueCredential(examId, entryId);
    const redeemRes = await ctx.app.inject({
      method: "POST",
      url: "/api/admission-sessions/redeem",
      payload: { token },
    });
    expect(redeemRes.statusCode, redeemRes.body).toBe(200);
    const session = sessionCookieFrom(redeemRes);
    await adminEnrollProfile(examId, entryId);
    const sessionRow = (
      await ctx.db
        .select()
        .from(schema.admissionSessions)
        .where(eq(schema.admissionSessions.examId, examId))
    )[0]!;

    // The candidate is mid-exam: start + save.
    const start = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/start`,
      cookies: { "admission-session": session },
    });
    expect(start.statusCode, start.body).toBe(201);
    const attemptId = start.json().id as string;
    const save = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${attemptId}/answers/${questionId}`,
      payload: {
        attemptId,
        questionId,
        answer: "b",
        clientSeq: 1,
        clientSavedAt: new Date().toISOString(),
        baseVersion: 0,
      },
      cookies: { "admission-session": session },
    });
    expect(save.statusCode, save.body).toBe(200);

    // Staff revokes the session.
    const revoke = await ctx.app.inject({
      method: "DELETE",
      url: `/api/exams/${examId}/admission-sessions/${sessionRow.id}`,
      ...adminCookies(),
    });
    expect(revoke.statusCode, revoke.body).toBe(200);

    // NEXT protected operation: the session cookie is refused (401, the
    // same shape as an unknown session).
    const nextTake = await ctx.app.inject({
      method: "GET",
      url: `/api/candidate/attempts/${attemptId}/take`,
      cookies: { "admission-session": session },
    });
    expect(nextTake.statusCode).toBe(401);
    const nextSave = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${attemptId}/answers/${questionId}`,
      payload: {
        attemptId,
        questionId,
        answer: "b",
        clientSeq: 2,
        clientSavedAt: new Date().toISOString(),
        baseVersion: 1,
      },
      cookies: { "admission-session": session },
    });
    expect(nextSave.statusCode).toBe(401);

    // Revocation ≠ submission: the attempt keeps in_progress, unsent.
    const attempt = (
      await ctx.db
        .select()
        .from(schema.examAttempts)
        .where(eq(schema.examAttempts.id, attemptId))
    )[0]!;
    expect(attempt.status).toBe("in_progress");
    expect(attempt.submittedAt).toBeNull();

    // Audit: exactly one admission.session.revoke row for this session.
    const rows = await auditRows("admission.session.revoke", sessionRow.id);
    expect(rows).toHaveLength(1);
  });

  it("W-03 S1 — revoking a redeemed, not-started session blocks the next protected read with no attempt side effects", async () => {
    const examId = await seedRosterExam(false);
    const entryId = await registerEntry(examId, "w03-s1");
    const token = await issueCredential(examId, entryId);
    const redeemRes = await ctx.app.inject({
      method: "POST",
      url: "/api/admission-sessions/redeem",
      payload: { token },
    });
    expect(redeemRes.statusCode, redeemRes.body).toBe(200);
    const session = sessionCookieFrom(redeemRes);
    const sessionRow = (
      await ctx.db
        .select()
        .from(schema.admissionSessions)
        .where(eq(schema.admissionSessions.examId, examId))
    )[0]!;
    expect(sessionRow.revokedAt).toBeNull();

    // The redeemed session works before revocation (S1 = redeemed, not queued).
    const before = await ctx.app.inject({
      method: "GET",
      url: "/api/candidate/exams",
      cookies: { "admission-session": session },
    });
    expect(before.statusCode, before.body).toBe(200);

    const attemptsBefore = await ctx.db
      .select()
      .from(schema.examAttempts)
      .where(eq(schema.examAttempts.examId, examId));
    const leasesBefore = await ctx.db
      .select()
      .from(schema.attemptLeases)
      .where(eq(schema.attemptLeases.organizationId, ctx.org.id));
    expect(attemptsBefore).toHaveLength(0);

    const revoke = await ctx.app.inject({
      method: "DELETE",
      url: `/api/exams/${examId}/admission-sessions/${sessionRow.id}`,
      ...adminCookies(),
    });
    expect(revoke.statusCode, revoke.body).toBe(200);

    // NEXT protected operations: the revoked session is refused at authenticate.
    const nextRead = await ctx.app.inject({
      method: "GET",
      url: "/api/candidate/exams",
      cookies: { "admission-session": session },
    });
    expect(nextRead.statusCode).toBe(401);
    const nextQueue = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/queue`,
      cookies: { "admission-session": session },
    });
    expect(nextQueue.statusCode).toBe(401);

    // No attempt / lease / admission fact was created by the revoke.
    const attemptsAfter = await ctx.db
      .select()
      .from(schema.examAttempts)
      .where(eq(schema.examAttempts.examId, examId));
    const leasesAfter = await ctx.db
      .select()
      .from(schema.attemptLeases)
      .where(eq(schema.attemptLeases.organizationId, ctx.org.id));
    const admissions = await ctx.db
      .select()
      .from(schema.examAdmissions)
      .where(eq(schema.examAdmissions.examId, examId));
    expect(attemptsAfter).toHaveLength(0);
    expect(leasesAfter).toHaveLength(leasesBefore.length);
    expect(admissions).toHaveLength(0);
    const sessionAfter = (
      await ctx.db
        .select()
        .from(schema.admissionSessions)
        .where(eq(schema.admissionSessions.id, sessionRow.id))
    )[0]!;
    expect(sessionAfter.revokedAt).not.toBeNull();

    const rows = await auditRows("admission.session.revoke", sessionRow.id);
    expect(rows).toHaveLength(1);
  });

  it("W-03 S2 — revoking a queued, attempt-less session blocks the next action and leaves the admission row unconsumed", async () => {
    const examId = await seedRosterExam(true);
    const entryId = await registerEntry(examId, "w03-s2");
    const token = await issueCredential(examId, entryId);
    const redeemRes = await ctx.app.inject({
      method: "POST",
      url: "/api/admission-sessions/redeem",
      payload: { token },
    });
    expect(redeemRes.statusCode, redeemRes.body).toBe(200);
    const session = sessionCookieFrom(redeemRes);

    // S2 = admitted in the queue, still NO attempt.
    const queue = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/queue`,
      cookies: { "admission-session": session },
    });
    expect(queue.statusCode, queue.body).toBe(200);
    expect(queue.json().status).toBe("ready");
    const admission = (
      await ctx.db
        .select()
        .from(schema.examAdmissions)
        .where(eq(schema.examAdmissions.examId, examId))
    )[0]!;
    expect(admission.admittedAt).not.toBeNull();
    expect(admission.consumedAt).toBeNull();

    const sessionRow = (
      await ctx.db
        .select()
        .from(schema.admissionSessions)
        .where(eq(schema.admissionSessions.examId, examId))
    )[0]!;
    const leasesBefore = await ctx.db
      .select()
      .from(schema.attemptLeases)
      .where(eq(schema.attemptLeases.organizationId, ctx.org.id));

    const revoke = await ctx.app.inject({
      method: "DELETE",
      url: `/api/exams/${examId}/admission-sessions/${sessionRow.id}`,
      ...adminCookies(),
    });
    expect(revoke.statusCode, revoke.body).toBe(200);

    // NEXT protected action and read: both refused at authenticate.
    const nextQueue = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/queue`,
      cookies: { "admission-session": session },
    });
    expect(nextQueue.statusCode).toBe(401);
    const nextRead = await ctx.app.inject({
      method: "GET",
      url: "/api/candidate/exams",
      cookies: { "admission-session": session },
    });
    expect(nextRead.statusCode).toBe(401);

    // No attempt was created and the admitted admission row is untouched.
    const attempts = await ctx.db
      .select()
      .from(schema.examAttempts)
      .where(eq(schema.examAttempts.examId, examId));
    const leasesAfter = await ctx.db
      .select()
      .from(schema.attemptLeases)
      .where(eq(schema.attemptLeases.organizationId, ctx.org.id));
    const admissionAfter = (
      await ctx.db
        .select()
        .from(schema.examAdmissions)
        .where(eq(schema.examAdmissions.id, admission.id))
    )[0]!;
    expect(attempts).toHaveLength(0);
    expect(leasesAfter).toHaveLength(leasesBefore.length);
    expect(admissionAfter.admittedAt).toEqual(admission.admittedAt);
    expect(admissionAfter.consumedAt).toBeNull();
    const sessionAfter = (
      await ctx.db
        .select()
        .from(schema.admissionSessions)
        .where(eq(schema.admissionSessions.id, sessionRow.id))
    )[0]!;
    expect(sessionAfter.revokedAt).not.toBeNull();

    const rows = await auditRows("admission.session.revoke", sessionRow.id);
    expect(rows).toHaveLength(1);
  });

  it("credential revoke blocks the NEXT redemption (same shape) and audits admission.credential.revoke", async () => {
    const examId = await seedRosterExam(false);
    const entryId = await registerEntry(examId, "n03-cred");
    const token = await issueCredential(examId, entryId);
    const credentialRow = (
      await ctx.db
        .select()
        .from(schema.admissionCredentials)
        .where(eq(schema.admissionCredentials.examId, examId))
    )[0]!;

    const revoke = await ctx.app.inject({
      method: "DELETE",
      url: `/api/exams/${examId}/admission-credentials/${credentialRow.id}`,
      ...adminCookies(),
    });
    expect(revoke.statusCode, revoke.body).toBe(200);

    const redeem = await ctx.app.inject({
      method: "POST",
      url: "/api/admission-sessions/redeem",
      payload: { token },
    });
    const unknown = await ctx.app.inject({
      method: "POST",
      url: "/api/admission-sessions/redeem",
      payload: { token: "n03-unknown-token-000000000000" },
    });
    expect(redeem.statusCode).toBe(409);
    expect(stripRequestId(redeem.body)).toEqual(stripRequestId(unknown.body));

    const sessions = await ctx.db
      .select()
      .from(schema.admissionSessions)
      .where(eq(schema.admissionSessions.examId, examId));
    expect(sessions).toHaveLength(0);
    const rows = await auditRows(
      "admission.credential.revoke",
      credentialRow.id,
    );
    expect(rows).toHaveLength(1);
  });

  it("roster revoke blocks credential issuance for that row and audits admission.roster.revoke", async () => {
    const examId = await seedRosterExam(false);
    const entryId = await registerEntry(examId, "n03-roster");

    const revoke = await ctx.app.inject({
      method: "DELETE",
      url: `/api/exams/${examId}/roster/${entryId}`,
      ...adminCookies(),
    });
    expect(revoke.statusCode, revoke.body).toBe(200);

    const issue = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/admission-credentials`,
      payload: {
        rosterEntryId: entryId,
        operationId: `op-${randomUUID()}`,
        ttlSeconds: 3_600,
      },
      ...adminCookies(),
    });
    expect(issue.statusCode).toBe(409);

    const rows = await auditRows("admission.roster.revoke", entryId);
    expect(rows).toHaveLength(1);
  });
});

describe("F-11 — Q5.1/C1 behavioral evidence on historical attempts", () => {
  it("unbind 404s the original account; a privileged correction gives the NEW account the existing-visibility read", async () => {
    // A roster candidate with a GRADED attempt (immediate publication mode).
    const examId = await seedRosterExam(false);
    const entryId = await registerEntry(examId, "f11-entry");
    const archived = (
      await ctx.db
        .select()
        .from(schema.examRosterEntries)
        .where(eq(schema.examRosterEntries.id, entryId))
    )[0]!;
    const profileId = archived.candidateProfileId!;
    const token = await issueCredential(examId, entryId);
    const redeemRes = await ctx.app.inject({
      method: "POST",
      url: "/api/admission-sessions/redeem",
      payload: { token },
    });
    expect(redeemRes.statusCode).toBe(200);
    const session = sessionCookieFrom(redeemRes);
    await adminEnrollProfile(examId, entryId);
    const start = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/start`,
      cookies: { "admission-session": session },
    });
    expect(start.statusCode, start.body).toBe(201);
    const attemptId = start.json().id as string;
    const submit = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${attemptId}/submit`,
      payload: { attemptId },
      cookies: { "admission-session": session },
    });
    expect(submit.statusCode, submit.body).toBe(200);
    const gradedAttempt = (
      await ctx.db
        .select()
        .from(schema.examAttempts)
        .where(eq(schema.examAttempts.id, attemptId))
    )[0]!;
    expect(gradedAttempt.status).toBe("graded");

    const u1 = await createAccountCandidate("F11 U1");
    const u2 = await createAccountCandidate("F11 U2");
    const reviewerId = await createReviewerAdmin();

    const bindRes = await ctx.app.inject({
      method: "POST",
      url: `/api/candidates/${profileId}/binding/bind`,
      payload: { userId: u1.userId, basis: "F11 首次绑定" },
      ...adminCookies(),
    });
    expect(bindRes.statusCode, bindRes.body).toBe(200);

    // U1 (current binding) reads the historical attempt under the existing
    // immediate-publication visibility rules.
    const u1Before = await ctx.app.inject({
      method: "GET",
      url: `/api/scores/attempts/${attemptId}`,
      cookies: { "auth-token": u1.token },
    });
    expect(u1Before.statusCode, u1Before.body).toBe(200);

    // Privileged correction BOUND(U1) → BOUND(U2): C1 = the NEW account
    // reads under the SAME rules — no per-access re-review gate.
    const rebind = await ctx.app.inject({
      method: "POST",
      url: `/api/candidates/${profileId}/binding/rebind`,
      payload: {
        userId: u2.userId,
        basis: "F11 特权更正",
        reviewerId,
      },
      ...adminCookies(),
    });
    expect(rebind.statusCode, rebind.body).toBe(200);

    const u1AfterRebind = await ctx.app.inject({
      method: "GET",
      url: `/api/scores/attempts/${attemptId}`,
      cookies: { "auth-token": u1.token },
    });
    expect(u1AfterRebind.statusCode).toBe(404);
    const u2AfterRebind = await ctx.app.inject({
      method: "GET",
      url: `/api/scores/attempts/${attemptId}`,
      cookies: { "auth-token": u2.token },
    });
    expect(u2AfterRebind.statusCode, u2AfterRebind.body).toBe(200);

    // Q5.1: unbind returns the profile to the no-account state; the
    // previously bound account loses the historical read.
    const unbind = await ctx.app.inject({
      method: "POST",
      url: `/api/candidates/${profileId}/binding/unbind`,
      payload: { basis: "F11 解绑" },
      ...adminCookies(),
    });
    expect(unbind.statusCode, unbind.body).toBe(200);
    const u2AfterUnbind = await ctx.app.inject({
      method: "GET",
      url: `/api/scores/attempts/${attemptId}`,
      cookies: { "auth-token": u2.token },
    });
    expect(u2AfterUnbind.statusCode).toBe(404);

    // EV-DB: the attempt's stable ownership never changed; the profile's
    // live binding is null; the binding ledger has bind/rebind/unbind rows.
    const attemptAfter = (
      await ctx.db
        .select()
        .from(schema.examAttempts)
        .where(eq(schema.examAttempts.id, attemptId))
    )[0]!;
    expect(attemptAfter.candidateId).toBe(profileId);
    const profileAfter = (
      await ctx.db
        .select()
        .from(schema.candidateProfiles)
        .where(eq(schema.candidateProfiles.id, profileId))
    )[0]!;
    expect(profileAfter.userId).toBeNull();
    expect(profileAfter.source).toBe("roster");
    expect(await auditRows("candidate.binding.bind", profileId)).toHaveLength(
      1,
    );
    expect(await auditRows("candidate.binding.rebind", profileId)).toHaveLength(
      1,
    );
    expect(await auditRows("candidate.binding.unbind", profileId)).toHaveLength(
      1,
    );
  });
});
