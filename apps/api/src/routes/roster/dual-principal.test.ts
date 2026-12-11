import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { LightMyRequestResponse } from "fastify";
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
 * ADR-030 D3 (2026-12-10/11 revisions, Acceptance 16) — single-browser
 * dual-principal contract:
 *   - redeem/recovery-claim fail closed (409 ACCOUNT_SESSION_ACTIVE) when a
 *     VALID account session is present; invalid tokens count as absent;
 *   - login CLEARS residual roster cookies (clear-only, no revocation);
 *   - logout revokes auth-token and admission-session and clears all three
 *     cookies, while attempt-lease is clear-only (no revoked_at, no
 *     generation advance);
 *   - a presented admission-session without auth-token always yields
 *     ADMISSION_SESSION_ENDED (zero existence oracle).
 */

const ORIGINAL_PRESET = process.env.PRODUCT_PRESET;
const ORIGINAL_APPEND = process.env.PRODUCT_CAPABILITIES_APPEND;

const SESSION_COOKIE = "admission-session";
const LEASE_COOKIE = "attempt-lease";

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
    name: "Dual Principal Course",
    code: `DP-${courseId.slice(0, 4)}`,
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

async function seedRosterExam(
  requireSingleActiveDevice: boolean,
): Promise<string> {
  const now = new Date();
  const id = randomUUID();
  await ctx.db.insert(schema.exams).values({
    id,
    organizationId: ctx.org.id,
    title: `Dual Principal Exam ${id.slice(0, 4)}`,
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
      requireSingleActiveDevice,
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
      registrationKey: `dual-${randomUUID()}`,
      snapshot: { name: "双主体考生" },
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

async function redeem(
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
  expect(cookie?.value).toBeTruthy();
  return cookie!.value as string;
}

function leaseCookieFrom(
  response: LightMyRequestResponse,
  attemptId: string,
): string {
  const name = `${LEASE_COOKIE}.${attemptId}`;
  const cookie = response.cookies.find((entry) => entry.name === name);
  expect(cookie?.value, name).toBeTruthy();
  return cookie!.value as string;
}

function clearedCookie(
  response: LightMyRequestResponse,
  name: string,
): { value: string; expired: boolean } | undefined {
  const entry = response.cookies.find((cookie) => cookie.name === name);
  if (!entry) return undefined;
  return {
    value: entry.value,
    expired:
      entry.expires instanceof Date && entry.expires.getTime() < Date.now(),
  };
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

describe("redeem mutual exclusion", () => {
  it("rejects a valid account session and leaves the credential redeemable", async () => {
    const examId = await seedRosterExam(false);
    const token = await issueCredential(examId);

    const blocked = await redeem(token, { "auth-token": ctx.adminToken });
    expect(blocked.statusCode, blocked.body).toBe(409);
    expect(blocked.json().error.code).toBe("ACCOUNT_SESSION_ACTIVE");

    // The failed attempt consumed nothing: the credential still redeems.
    const ok = await redeem(token);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(sessionCookieFrom(ok)).toBeTruthy();
  });

  it("treats an invalid auth-token as absent and admits the roster candidate", async () => {
    const examId = await seedRosterExam(false);
    const token = await issueCredential(examId);
    const ok = await redeem(token, { "auth-token": "not-a-valid-jwt" });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(sessionCookieFrom(ok)).toBeTruthy();
  });
});

describe("login clear-only purge", () => {
  it("clears residual roster cookies without revoking the server session", async () => {
    const examId = await seedRosterExam(false);
    const token = await issueCredential(examId);
    const redeemed = await redeem(token);
    const session = sessionCookieFrom(redeemed);
    const sessionRow = (
      await ctx.db
        .select()
        .from(schema.admissionSessions)
        .where(eq(schema.admissionSessions.examId, examId))
    )[0]!;
    expect(sessionRow.revokedAt).toBeNull();

    const login = await ctx.app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { username: "admin", password: "admin123" },
      cookies: { [SESSION_COOKIE]: session, [LEASE_COOKIE]: "residual" },
    });
    expect(login.statusCode, login.body).toBe(200);
    expect(
      login.cookies.some(
        (cookie: { name: string }) => cookie.name === "auth-token",
      ),
    ).toBe(true);
    expect(clearedCookie(login, SESSION_COOKIE)).toEqual({
      value: "",
      expired: true,
    });
    expect(clearedCookie(login, LEASE_COOKIE)).toEqual({
      value: "",
      expired: true,
    });

    // Clear-only: the roster session row is STILL active server-side.
    const after = (
      await ctx.db
        .select()
        .from(schema.admissionSessions)
        .where(eq(schema.admissionSessions.id, sessionRow.id))
    )[0]!;
    expect(after.revokedAt).toBeNull();
  });
});

describe("login clear-only purge of attempt-scoped leases", () => {
  it("clears every per-attempt lease cookie presented at login", async () => {
    const attemptA = randomUUID();
    const attemptB = randomUUID();
    const login = await ctx.app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { username: "admin", password: "admin123" },
      cookies: {
        [`attempt-lease.${attemptA}`]: "residual-lease-a",
        [`attempt-lease.${attemptB}`]: "residual-lease-b",
      },
    });
    expect(login.statusCode, login.body).toBe(200);

    // The 2026-12-11 Owner ruling (login clears residual attempt-lease
    // cookies, clear-only) applies to every attempt-scoped delivery name.
    for (const name of [
      `attempt-lease.${attemptA}`,
      `attempt-lease.${attemptB}`,
    ]) {
      expect(clearedCookie(login, name), name).toEqual({
        value: "",
        expired: true,
      });
    }
  });
});

describe("logout dual revocation and clear-only lease", () => {
  it("revokes both principals, clears all cookies, and never advances the lease", async () => {
    const examId = await seedRosterExam(true);
    const token = await issueCredential(examId);
    const redeemed = await redeem(token);
    const session = sessionCookieFrom(redeemed);

    const started = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/start`,
      cookies: { [SESSION_COOKIE]: session },
    });
    expect(started.statusCode, started.body).toBe(201);
    const attemptId = started.json().id as string;
    const lease = leaseCookieFrom(started, attemptId);

    const beforeUser = (
      await ctx.db
        .select()
        .from(schema.users)
        .where(eq(schema.users.id, ctx.admin.id))
    )[0]!;
    const beforeAttempt = (
      await ctx.db
        .select()
        .from(schema.examAttempts)
        .where(eq(schema.examAttempts.id, attemptId))
    )[0]!;
    const beforeLeases = await ctx.db
      .select()
      .from(schema.attemptLeases)
      .where(eq(schema.attemptLeases.attemptId, attemptId));
    const activeLease = beforeLeases.find(
      (row) => row.revokedAt === null && row.supersededAt === null,
    )!;
    expect(activeLease).toBeDefined();

    const logout = await ctx.app.inject({
      method: "POST",
      url: "/api/auth/logout",
      cookies: {
        "auth-token": ctx.adminToken,
        [SESSION_COOKIE]: session,
        [`${LEASE_COOKIE}.${attemptId}`]: lease,
      },
    });
    expect(logout.statusCode, logout.body).toBe(204);
    for (const name of [
      "auth-token",
      SESSION_COOKIE,
      `${LEASE_COOKIE}.${attemptId}`,
    ]) {
      expect(clearedCookie(logout, name), name).toEqual({
        value: "",
        expired: true,
      });
    }

    const afterUser = (
      await ctx.db
        .select()
        .from(schema.users)
        .where(eq(schema.users.id, ctx.admin.id))
    )[0]!;
    expect(afterUser.authEpoch).toBe(beforeUser.authEpoch + 1);

    const sessionRow = (
      await ctx.db
        .select()
        .from(schema.admissionSessions)
        .where(eq(schema.admissionSessions.examId, examId))
    )[0]!;
    expect(sessionRow.revokedAt).not.toBeNull();

    // attempt-lease is CLEAR-ONLY: no revoked_at/superseded_at and no
    // generation advance.
    const afterLeases = await ctx.db
      .select()
      .from(schema.attemptLeases)
      .where(eq(schema.attemptLeases.attemptId, attemptId));
    const afterActive = afterLeases.find((row) => row.id === activeLease.id)!;
    expect(afterActive.revokedAt).toBeNull();
    expect(afterActive.supersededAt).toBeNull();
    expect(afterActive.generation).toBe(activeLease.generation);
    const afterAttempt = (
      await ctx.db
        .select()
        .from(schema.examAttempts)
        .where(eq(schema.examAttempts.id, attemptId))
    )[0]!;
    expect(afterAttempt.leaseGeneration).toBe(beforeAttempt.leaseGeneration);

    // The account token is now revoked: a replay is unauthenticated.
    const replay = await ctx.app.inject({
      method: "GET",
      url: "/api/auth/me",
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(replay.statusCode).toBe(401);
  });
});

describe("zero existence oracle", () => {
  it("returns ADMISSION_SESSION_ENDED for any presented admission cookie and AUTH_REQUIRED only without one", async () => {
    for (const value of ["unknown-token", "revoked-or-expired-token"]) {
      const res = await ctx.app.inject({
        method: "GET",
        url: "/api/auth/me",
        cookies: { [SESSION_COOKIE]: value },
      });
      expect(res.statusCode, res.body).toBe(401);
      expect(res.json().error.code).toBe("ADMISSION_SESSION_ENDED");
    }
    const none = await ctx.app.inject({ method: "GET", url: "/api/auth/me" });
    expect(none.statusCode).toBe(401);
    expect(none.json().error.code).toBe("AUTH_REQUIRED");
  });
});
