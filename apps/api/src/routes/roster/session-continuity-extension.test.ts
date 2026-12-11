import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import type { LightMyRequestResponse } from "fastify";
import { eq } from "drizzle-orm";
import { schema } from "@exam/db/schema/pg";
import { resetRuntimeConfigForTest } from "../../config/runtimeConfig.js";
import { resetResolvedProductConfigurationForTest } from "../../product/compositionRoot.js";
import type { TestContext } from "../testHelpers.js";
import { buildTestApp } from "../testHelpers.js";
import authRoutes from "../auth.js";
import admissionRosterRoutes from "../admissionRoster.js";
import admissionRedemptionRoutes from "../admissionRedemption.js";
import attemptRoutes from "../attempts.js";
import courseRoutes from "../course.js";
import questionRoutes from "../question.js";
import examRoutes from "../exam.js";

/**
 * ADR-030 D3 (2026-12-10 revision, Acceptance 16) — exam-session continuity
 * across an operator-extended `closeAt`.
 *
 * The session row's `expiresAt` (closeAt + 30min at redemption) bounds NEW
 * entry only. Once the session is bound to a non-terminal attempt, the
 * attempt's frozen deadline is the continuity authority: extending `closeAt`
 * past the old window must not 401 the candidate out at the old
 * `expiresAt`.
 */

const ORIGINAL_PRESET = process.env.PRODUCT_PRESET;
const ORIGINAL_APPEND = process.env.PRODUCT_CAPABILITIES_APPEND;

const SESSION_COOKIE = "admission-session";

let ctx: TestContext;
let courseId: string;
let questionId: string;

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
    name: "Continuity Course",
    code: `CE-${courseId.slice(0, 4)}`,
    description: "",
    createdAt: now,
    updatedAt: now,
  });
  questionId = randomUUID();
  await ctx.db.insert(schema.questions).values({
    id: questionId,
    organizationId: ctx.org.id,
    courseId,
    type: "true_false",
    content: "1+1=2",
    contentDocument: null,
    answerMode: null,
    options: [],
    standardAnswer: "true",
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

/**
 * A long personal duration (48h) with a short exam window (60min). At start
 * the effective deadline is the window's closeAt, but the frozen personal
 * deadline remains start + 48h; extending closeAt therefore revives the
 * effective deadline without rewriting the attempt.
 */
async function seedExtendableRosterExam(
  overrides: { openAt?: Date; closeAt?: Date } = {},
): Promise<{
  examId: string;
  oldCloseAt: Date;
}> {
  const now = new Date();
  const id = randomUUID();
  const openAt = overrides.openAt ?? now;
  const oldCloseAt =
    overrides.closeAt ?? new Date(now.getTime() + 60 * 60 * 1_000);
  await ctx.db.insert(schema.exams).values({
    id,
    organizationId: ctx.org.id,
    title: `Continuity Exam ${id.slice(0, 4)}`,
    description: "",
    courseId,
    status: "published",
    timingMode: "timed_window",
    durationMinutes: 48 * 60,
    openAt,
    closeAt: oldCloseAt,
    passingScore: 0,
    totalScore: 50,
    questionSelectionMode: "manual",
    questionIds: [questionId],
    questionSnapshot: [
      {
        originalQuestionId: questionId,
        type: "true_false",
        content: "1+1=2",
        contentDocument: null,
        answerMode: null,
        attachments: [],
        options: [],
        standardAnswer: "true",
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
      requireQueue: false,
      requireRosterAdmission: true,
      requireSingleActiveDevice: false,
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
  return { examId: id, oldCloseAt };
}

async function redeemFreshSession(examId: string): Promise<string> {
  const registered = await ctx.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/roster`,
    payload: {
      registrationKey: `continuity-${randomUUID()}`,
      snapshot: { name: "延考考生" },
    },
    cookies: { "auth-token": ctx.adminToken },
  });
  expect(registered.statusCode, registered.body).toBe(201);
  const issued = await ctx.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/admission-credentials`,
    payload: {
      rosterEntryId: registered.json().id as string,
      operationId: `op-${randomUUID()}`,
      ttlSeconds: 3_600,
    },
    cookies: { "auth-token": ctx.adminToken },
  });
  expect(issued.statusCode, issued.body).toBe(201);
  const redeemed: LightMyRequestResponse = await ctx.app.inject({
    method: "POST",
    url: "/api/admission-sessions/redeem",
    payload: { token: issued.json().token as string },
  });
  expect(redeemed.statusCode, redeemed.body).toBe(200);
  const cookie = redeemed.cookies.find(
    (entry) => entry.name === SESSION_COOKIE,
  );
  expect(cookie?.value).toBeTruthy();
  return cookie!.value as string;
}

beforeAll(async () => {
  usePairAppended();
  ctx = await buildTestApp(async (fastify) => {
    await fastify.register(courseRoutes);
    await fastify.register(questionRoutes);
    await fastify.register(examRoutes, { prefix: "" });
    await fastify.register(authRoutes, { prefix: "/auth" });
    await fastify.register(admissionRosterRoutes);
    await fastify.register(admissionRedemptionRoutes);
    await fastify.register(attemptRoutes);
  });
  await seedCourseAndQuestion();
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

describe("extended closeAt keeps a bound in-flight session alive", () => {
  it("accepts /auth/me, save, heartbeat and submit after the old expiresAt", async () => {
    ctx.setNow(null);
    const { examId, oldCloseAt } = await seedExtendableRosterExam();
    const session = await redeemFreshSession(examId);

    const started = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/start`,
      cookies: { [SESSION_COOKIE]: session },
    });
    expect(started.statusCode, started.body).toBe(201);
    const attemptId = started.json().id as string;

    // Operator extends the window by two hours AFTER the attempt started.
    const extended = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/extend`,
      payload: { extendMinutes: 120 },
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(extended.statusCode, extended.body).toBe(200);

    // Past the redemption-time expiresAt (old closeAt + 30min), before the
    // extended closeAt and before the frozen personal deadline.
    ctx.setNow(new Date(oldCloseAt.getTime() + 35 * 60 * 1_000));

    const me = await ctx.app.inject({
      method: "GET",
      url: "/api/auth/me",
      cookies: { [SESSION_COOKIE]: session },
    });
    expect(me.statusCode, me.body).toBe(200);
    expect(me.json().principal).toBe("candidate_session");

    const save = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${attemptId}/answers/${questionId}`,
      payload: {
        attemptId,
        questionId,
        answer: true,
        clientSeq: 1,
        clientSavedAt: new Date().toISOString(),
        baseVersion: 0,
      },
      cookies: { [SESSION_COOKIE]: session },
    });
    expect(save.statusCode, save.body).toBe(200);
    expect(save.json()).toMatchObject({ accepted: true });

    const heartbeat = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${attemptId}/heartbeat`,
      cookies: { [SESSION_COOKIE]: session },
    });
    expect(heartbeat.statusCode, heartbeat.body).toBe(200);

    const submit = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${attemptId}/submit`,
      cookies: { [SESSION_COOKIE]: session },
    });
    expect(submit.statusCode, submit.body).toBe(200);
  });

  it("still ends the session at expiresAt when the attempt is already terminal", async () => {
    ctx.setNow(null);
    const { examId, oldCloseAt } = await seedExtendableRosterExam();
    const session = await redeemFreshSession(examId);
    const started = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/start`,
      cookies: { [SESSION_COOKIE]: session },
    });
    expect(started.statusCode, started.body).toBe(201);
    const attemptId = started.json().id as string;
    const submitted = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${attemptId}/submit`,
      cookies: { [SESSION_COOKIE]: session },
    });
    expect(submitted.statusCode, submitted.body).toBe(200);

    ctx.setNow(new Date(oldCloseAt.getTime() + 35 * 60 * 1_000));
    const me = await ctx.app.inject({
      method: "GET",
      url: "/api/auth/me",
      cookies: { [SESSION_COOKIE]: session },
    });
    expect(me.statusCode, me.body).toBe(401);
    expect(me.json().error.code).toBe("ADMISSION_SESSION_ENDED");
  });
});

describe("a long-closed exam does not mint a new entry window", () => {
  it("redeems into an already-ended session instead of failing the expiry invariant", async () => {
    ctx.setNow(null);
    const now = Date.now();
    const { examId } = await seedExtendableRosterExam({
      openAt: new Date(now - 3 * 60 * 60 * 1_000),
      closeAt: new Date(now - 2 * 60 * 60 * 1_000),
    });

    const session = await redeemFreshSession(examId);

    const sessions = await ctx.db
      .select()
      .from(schema.admissionSessions)
      .where(eq(schema.admissionSessions.examId, examId));
    expect(sessions).toHaveLength(1);
    // The late-entry window is over: the session is born expired, not
    // `now + 60s` (which would extend new entry) and not a past timestamp
    // (which would violate `expires_at >= issued_at`).
    expect(sessions[0]!.expiresAt.getTime()).toBeLessThanOrEqual(Date.now());

    const me = await ctx.app.inject({
      method: "GET",
      url: "/api/auth/me",
      cookies: { [SESSION_COOKIE]: session },
    });
    expect(me.statusCode, me.body).toBe(401);
    expect(me.json().error.code).toBe("ADMISSION_SESSION_ENDED");
  });
});
