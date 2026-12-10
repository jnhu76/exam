import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import type { LightMyRequestResponse } from "fastify";
import { schema } from "@exam/db/schema/pg";
import { resetRuntimeConfigForTest } from "../../config/runtimeConfig.js";
import { resetResolvedProductConfigurationForTest } from "../../product/compositionRoot.js";
import type { TestContext } from "../testHelpers.js";
import { buildTestApp } from "../testHelpers.js";
import authRoutes from "../auth.js";
import notificationRoutes from "../notifications.js";
import userRoutes from "../user.js";
import admissionRosterRoutes from "../admissionRoster.js";
import admissionRedemptionRoutes from "../admissionRedemption.js";
import { registerCandidateAttemptRoutes } from "../attempts.candidate.js";

/**
 * ADR-030 D9.3 (Acceptance 13) — principal-domain isolation.
 *
 * The three authentication boundaries are not interchangeable:
 *   - account routes never accept an admission-session (a roster principal
 *     is unauthenticated there, with the zero-oracle ADMISSION_SESSION_ENDED
 *     code because the cookie was presented);
 *   - `/auth/me` and `/auth/logout` accept both but never require a candidate
 *     profile (so staff can read their session);
 *   - candidate-runtime routes accept both but reject an account with no
 *     candidate profile.
 */

const ORIGINAL_PRESET = process.env.PRODUCT_PRESET;
const ORIGINAL_APPEND = process.env.PRODUCT_CAPABILITIES_APPEND;

let ctx: TestContext;
let courseId: string;
let questionId: string;
let examId: string;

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
    name: "Boundary Course",
    code: `PB-${courseId.slice(0, 4)}`,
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

async function seedRosterExam(): Promise<string> {
  const now = new Date();
  const id = randomUUID();
  await ctx.db.insert(schema.exams).values({
    id,
    organizationId: ctx.org.id,
    title: `Boundary Exam ${id.slice(0, 4)}`,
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

async function redeemFreshSession(): Promise<string> {
  const registered = await ctx.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/roster`,
    payload: {
      registrationKey: `boundary-${randomUUID()}`,
      snapshot: { name: "边界考生" },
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
    (entry) => entry.name === "admission-session",
  );
  expect(cookie?.value).toBeTruthy();
  return cookie!.value as string;
}

function rosterInject(
  method: "GET" | "POST" | "PATCH",
  url: string,
  session: string,
  payload?: unknown,
) {
  return ctx.app.inject({
    method,
    url,
    ...(payload === undefined ? {} : { payload }),
    cookies: { "admission-session": session },
  });
}

beforeAll(async () => {
  usePairAppended();
  ctx = await buildTestApp(async (fastify) => {
    await fastify.register(authRoutes, { prefix: "/auth" });
    await fastify.register(notificationRoutes);
    await fastify.register(userRoutes);
    await fastify.register(admissionRosterRoutes);
    await fastify.register(admissionRedemptionRoutes);
    await registerCandidateAttemptRoutes(fastify);
  });
  await seedCourseAndQuestion();
  examId = await seedRosterExam();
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

describe("account-only boundaries reject a roster admission session", () => {
  it("rejects a roster session on notifications, profile, password and staff routes", async () => {
    const session = await redeemFreshSession();

    const notifications = await rosterInject(
      "GET",
      "/api/notifications",
      session,
    );
    expect(notifications.statusCode, notifications.body).toBe(401);
    expect(notifications.json().error.code).toBe("ADMISSION_SESSION_ENDED");

    const profile = await rosterInject(
      "PATCH",
      "/api/auth/me/profile",
      session,
      { name: "改名" },
    );
    expect(profile.statusCode, profile.body).toBe(401);
    expect(profile.json().error.code).toBe("ADMISSION_SESSION_ENDED");

    const password = await rosterInject(
      "PATCH",
      "/api/auth/me/password",
      session,
      { currentPassword: "unused", newPassword: "NewPassword123!" },
    );
    expect(password.statusCode, password.body).toBe(401);
    expect(password.json().error.code).toBe("ADMISSION_SESSION_ENDED");

    const users = await rosterInject("GET", "/api/users", session);
    expect(users.statusCode, users.body).toBe(401);
    expect(users.json().error.code).toBe("ADMISSION_SESSION_ENDED");
  });
});

describe("session lifecycle and candidate runtime remain reachable", () => {
  it("lets an admin without a candidate profile read /auth/me", async () => {
    const me = await ctx.app.inject({
      method: "GET",
      url: "/api/auth/me",
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(me.statusCode, me.body).toBe(200);
    expect(me.json().principal).toBe("user");
  });

  it("rejects an admin without a candidate profile at the candidate-runtime boundary", async () => {
    const start = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/start`,
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(start.statusCode, start.body).toBe(403);
    expect(start.json().error.code).toBe("PERMISSION_DENIED");
  });

  it("keeps the roster session working on /auth/me and its own exam start", async () => {
    const session = await redeemFreshSession();

    const me = await rosterInject("GET", "/api/auth/me", session);
    expect(me.statusCode, me.body).toBe(200);
    expect(me.json().principal).toBe("candidate_session");

    const start = await rosterInject(
      "POST",
      `/api/attempts/${examId}/start`,
      session,
    );
    expect(start.statusCode, start.body).toBe(201);

    // The same session never reaches another exam's surface.
    const foreign = await rosterInject(
      "POST",
      `/api/attempts/${randomUUID()}/start`,
      session,
    );
    expect(foreign.statusCode, foreign.body).toBe(403);
  });
});
