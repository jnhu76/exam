import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import type { LightMyRequestResponse } from "fastify";
import { schema } from "@exam/db/schema/pg";
import { resetRuntimeConfigForTest } from "../../config/runtimeConfig.js";
import { resetResolvedProductConfigurationForTest } from "../../product/compositionRoot.js";
import type { TestContext } from "../testHelpers.js";
import { buildTestApp } from "../testHelpers.js";
import authRoutes from "../auth.js";
import admissionRosterRoutes from "../admissionRoster.js";
import admissionRedemptionRoutes from "../admissionRedemption.js";
import admissionRecoveryRoutes from "../admissionRecovery.js";
import attemptRoutes from "../attempts.js";
import courseRoutes from "../course.js";
import questionRoutes from "../question.js";
import examRoutes from "../exam.js";

/**
 * ADR-030 D3 (#645) — one browser holds ONE active roster session.
 *
 * `admission-session` is a single cookie, so redeeming a second exam for the
 * same browser previously overwrote the first session and broke the
 * in-progress exam's prompts (generic 403/404). The constraint is explicit:
 * a request presenting a VALID admission session cannot redeem/recover
 * another one (409 `ADMISSION_SESSION_ACTIVE`); invalid/ended cookies count as
 * absent, and the in-progress exam stays usable because its session is NOT
 * replaced.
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
    name: "Multi Exam Session Course",
    code: `MX-${courseId.slice(0, 4)}`,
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

async function seedRosterExam(title: string): Promise<string> {
  const now = new Date();
  const id = randomUUID();
  await ctx.db.insert(schema.exams).values({
    id,
    organizationId: ctx.org.id,
    title: `${title} ${id.slice(0, 4)}`,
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
  return id;
}

async function issueCredential(examId: string): Promise<string> {
  const registered = await ctx.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/roster`,
    payload: {
      registrationKey: `mx-${randomUUID()}`,
      snapshot: { name: "多场会话考生" },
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
  return issued.json().token as string;
}

function redeem(
  token: string,
  cookies?: Record<string, string>,
): Promise<LightMyRequestResponse> {
  return ctx.app.inject({
    method: "POST",
    url: "/api/admission-sessions/redeem",
    payload: { token },
    ...(cookies ? { cookies } : {}),
  });
}

function sessionCookieFrom(response: LightMyRequestResponse): string {
  const cookie = response.cookies.find(
    (entry) => entry.name === SESSION_COOKIE,
  );
  expect(cookie?.value, "admission-session cookie").toBeTruthy();
  return cookie!.value as string;
}

function logout(cookies: Record<string, string>) {
  return ctx.app.inject({
    method: "POST",
    url: "/api/auth/logout",
    cookies,
  });
}

function recoveryClaim(cookies: Record<string, string>) {
  return ctx.app.inject({
    method: "POST",
    url: "/api/admission-sessions/recovery-claim",
    payload: { requestId: randomUUID() },
    cookies,
  });
}

beforeAll(async () => {
  usePairAppended();
  ctx = await buildTestApp(async (fastify) => {
    await fastify.register(courseRoutes);
    await fastify.register(questionRoutes);
    await fastify.register(examRoutes, { prefix: "" });
    await fastify.register(attemptRoutes);
    await fastify.register(authRoutes, { prefix: "/auth" });
    await fastify.register(admissionRosterRoutes);
    await fastify.register(admissionRedemptionRoutes);
    await fastify.register(admissionRecoveryRoutes);
  });
  await seedCourseAndQuestion();
}, 180_000);

afterAll(async () => {
  await ctx.cleanup();
  if (ORIGINAL_PRESET === undefined) delete process.env.PRODUCT_PRESET;
  else process.env.PRODUCT_PRESET = ORIGINAL_PRESET;
  if (ORIGINAL_APPEND === undefined) {
    delete process.env.PRODUCT_CAPABILITIES_APPEND;
  } else {
    process.env.PRODUCT_CAPABILITIES_APPEND = ORIGINAL_APPEND;
  }
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
}, 60_000);

describe("single browser, single active roster session", () => {
  it("rejects a second redemption while a valid roster session is presented and leaves the in-progress exam usable", async () => {
    const examA = await seedRosterExam("Multi Exam A");
    const examB = await seedRosterExam("Multi Exam B");
    const credentialA = await issueCredential(examA);
    const credentialB = await issueCredential(examB);

    const redeemedA = await redeem(credentialA);
    expect(redeemedA.statusCode, redeemedA.body).toBe(200);
    const sessionA = sessionCookieFrom(redeemedA);

    const blocked = await redeem(credentialB, {
      [SESSION_COOKIE]: sessionA,
    });
    expect(blocked.statusCode, blocked.body).toBe(409);
    expect(blocked.json()).toMatchObject({
      error: { code: "ADMISSION_SESSION_ACTIVE" },
    });

    // Exam A's session was NOT replaced: starting the attempt still works.
    const startA = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examA}/start`,
      cookies: { [SESSION_COOKIE]: sessionA },
    });
    expect(startA.statusCode, startA.body).toBe(201);

    // The rejected redemption consumed nothing: after ending A, B redeems.
    const ended = await logout({ [SESSION_COOKIE]: sessionA });
    expect(ended.statusCode, ended.body).toBe(204);
    const redeemedB = await redeem(credentialB);
    expect(redeemedB.statusCode, redeemedB.body).toBe(200);
    expect(sessionCookieFrom(redeemedB)).toBeTruthy();
  });

  it("treats an ended roster cookie as absent and admits the new redemption", async () => {
    const examA = await seedRosterExam("Ended Exam A");
    const examB = await seedRosterExam("Ended Exam B");
    const credentialA = await issueCredential(examA);
    const credentialB = await issueCredential(examB);

    const redeemedA = await redeem(credentialA);
    const sessionA = sessionCookieFrom(redeemedA);
    const ended = await logout({ [SESSION_COOKIE]: sessionA });
    expect(ended.statusCode, ended.body).toBe(204);

    // The browser still presents the now-revoked cookie: it must not block
    // the next roster entry (invalid/ended tokens count as absent).
    const redeemedB = await redeem(credentialB, {
      [SESSION_COOKIE]: sessionA,
    });
    expect(redeemedB.statusCode, redeemedB.body).toBe(200);
  });

  it("rejects recovery-claim while a valid roster session is presented", async () => {
    const examA = await seedRosterExam("Recovery Exam A");
    const credentialA = await issueCredential(examA);
    const redeemedA = await redeem(credentialA);
    const sessionA = sessionCookieFrom(redeemedA);

    const blocked = await recoveryClaim({ [SESSION_COOKIE]: sessionA });
    expect(blocked.statusCode, blocked.body).toBe(409);
    expect(blocked.json()).toMatchObject({
      error: { code: "ADMISSION_SESSION_ACTIVE" },
    });

    // An invalid/ended cookie is absent, so the claim reaches its normal
    // same-shape rejection (no device cookie) instead of the single-slot one.
    const absent = await recoveryClaim({
      [SESSION_COOKIE]: "not-a-valid-admission-session",
    });
    expect(absent.statusCode, absent.body).toBe(409);
    expect(absent.json().error.code).toBe("RESOURCE_CONFLICT");
  });
});
