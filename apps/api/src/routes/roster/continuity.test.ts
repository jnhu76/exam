import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { schema } from "@exam/db/schema/pg";
import { resetRuntimeConfigForTest } from "../../config/runtimeConfig.js";
import { resetResolvedProductConfigurationForTest } from "../../product/compositionRoot.js";
import type { TestContext } from "../testHelpers.js";
import { buildTestApp } from "../testHelpers.js";
import admissionRosterRoutes from "../admissionRoster.js";
import admissionRedemptionRoutes from "../admissionRedemption.js";
import attemptRoutes from "../attempts.js";
import courseRoutes from "../course.js";
import questionRoutes from "../question.js";
import examRoutes from "../exam.js";

/**
 * W-01 credential natural expiry (ADR-030 D3, #645; review-notes §1.5),
 * covering the F-08 fix: the TTL judgement lives INSIDE the consume CAS.
 *
 * S0 — credential expired before redemption: rejected, no session. Staff
 *      reissue (new operationId) restores the path.
 * S1 — already redeemed: the credential's TTL no longer matters; the
 *      admission session carries continuity (queue + start still work after
 *      the credential itself has expired — nobody gets kicked out).
 *
 * The server clock is the only time authority: `ctx.setNow` drives
 * fastify.now() for both the issue and the redemption paths (no sleeps).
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
    name: "W01 Course",
    code: `W01-${courseId.slice(0, 4)}`,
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

/** Published roster+queue exam with a wide closeAt (session TTL headroom). */
async function seedRosterExam(): Promise<string> {
  const now = new Date();
  const id = randomUUID();
  await ctx.db.insert(schema.exams).values({
    id,
    organizationId: ctx.org.id,
    title: `W01 Exam ${id.slice(0, 4)}`,
    description: "",
    courseId,
    status: "published",
    timingMode: "timed_window",
    durationMinutes: 60,
    openAt: now,
    closeAt: new Date(now.getTime() + 6 * 3_600_000),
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
      requireQueue: true,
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
    payload: { registrationKey: key, snapshot: { name: "W01 考生" } },
    ...adminCookies(),
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().id as string;
}

async function issueCredential(
  examId: string,
  rosterEntryId: string,
  ttlSeconds = 60,
): Promise<string> {
  const res = await ctx.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/admission-credentials`,
    payload: {
      rosterEntryId,
      operationId: `op-${randomUUID()}`,
      ttlSeconds,
    },
    ...adminCookies(),
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().token as string;
}

function sessionCookieFrom(response: {
  headers: Record<string, unknown>;
}): string {
  const setCookie = response.headers["set-cookie"] as unknown;
  const line = (Array.isArray(setCookie) ? setCookie[0] : setCookie) as string;
  return line.split(";")[0]!.split("=").slice(1).join("=");
}

beforeAll(async () => {
  usePairAppended();
  ctx = await buildTestApp(async (fastify) => {
    await fastify.register(courseRoutes);
    await fastify.register(questionRoutes);
    await fastify.register(examRoutes, { prefix: "" });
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

describe("W-01 S0 — credential expired before redemption", () => {
  it("rejects the expired credential (same shape), leaves no session, and a staff reissue restores the path", async () => {
    const examId = await seedRosterExam();
    const entryId = await registerEntry(examId, "w01-s0");
    const token = await issueCredential(examId, entryId, 60);

    const t0 = new Date();
    ctx.setNow(t0);
    // Advance past the credential TTL (server clock is the authority).
    ctx.setNow(new Date(t0.getTime() + 2 * 60_000));

    const expired = await ctx.app.inject({
      method: "POST",
      url: "/api/admission-sessions/redeem",
      payload: { token },
    });
    const unknown = await ctx.app.inject({
      method: "POST",
      url: "/api/admission-sessions/redeem",
      payload: { token: "w01-unknown-token-000000000000" },
    });
    expect(expired.statusCode).toBe(409);
    expect(unknown.statusCode).toBe(409);
    const strip = (body: string) => {
      const parsed = JSON.parse(body) as { error: Record<string, unknown> };
      delete (parsed.error as Record<string, unknown>).requestId;
      return parsed.error;
    };
    expect(strip(expired.body)).toEqual(strip(unknown.body));

    // EV-DB: the expired credential is untouched (not consumed) and no
    // session was created from it.
    const credentials = await ctx.db
      .select()
      .from(schema.admissionCredentials)
      .where(eq(schema.admissionCredentials.examId, examId));
    expect(credentials).toHaveLength(1);
    expect(credentials[0]!.consumedAt).toBeNull();
    const sessions = await ctx.db
      .select()
      .from(schema.admissionSessions)
      .where(eq(schema.admissionSessions.examId, examId));
    expect(sessions).toHaveLength(0);

    // Reissue: a NEW credential (new operationId) redeems successfully at
    // the same advanced clock.
    const fresh = await issueCredential(examId, entryId, 3_600);
    const redeemed = await ctx.app.inject({
      method: "POST",
      url: "/api/admission-sessions/redeem",
      payload: { token: fresh },
    });
    expect(redeemed.statusCode, redeemed.body).toBe(200);
    const after = await ctx.db
      .select()
      .from(schema.admissionSessions)
      .where(eq(schema.admissionSessions.examId, examId));
    expect(after).toHaveLength(1);
    ctx.setNow(null);
  });
});

describe("W-01 S1 — an already-redeemed candidate is never kicked by credential TTL", () => {
  it("keeps queueing and starting after the credential itself has expired", async () => {
    const examId = await seedRosterExam();
    const entryId = await registerEntry(examId, "w01-s1");
    const token = await issueCredential(examId, entryId, 60);

    const t0 = new Date();
    ctx.setNow(t0);
    const redeem = await ctx.app.inject({
      method: "POST",
      url: "/api/admission-sessions/redeem",
      payload: { token },
    });
    expect(redeem.statusCode, redeem.body).toBe(200);
    const session = sessionCookieFrom(redeem);

    // Advance past the credential TTL (but well inside the session TTL,
    // which covers closeAt + late buffer).
    ctx.setNow(new Date(t0.getTime() + 5 * 60_000));

    const queue = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/queue`,
      cookies: { "admission-session": session },
    });
    expect(queue.statusCode, queue.body).toBe(200);
    expect(queue.json().status).toBe("ready");

    const start = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/start`,
      cookies: { "admission-session": session },
    });
    expect(start.statusCode, start.body).toBe(201);

    // EV-DB: the credential stays consumed (TTL never rewrites it), the
    // session stays active, and the admission is consumed with the attempt.
    const credentials = await ctx.db
      .select()
      .from(schema.admissionCredentials)
      .where(eq(schema.admissionCredentials.examId, examId));
    expect(credentials).toHaveLength(1);
    expect(credentials[0]!.consumedAt).not.toBeNull();
    const sessions = await ctx.db
      .select()
      .from(schema.admissionSessions)
      .where(eq(schema.admissionSessions.examId, examId));
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.revokedAt).toBeNull();
    const admissions = await ctx.db
      .select()
      .from(schema.examAdmissions)
      .where(eq(schema.examAdmissions.examId, examId));
    expect(admissions).toHaveLength(1);
    expect(admissions[0]!.consumedAt).not.toBeNull();
    expect(admissions[0]!.consumedAttemptId).toBe(start.json().id);
    ctx.setNow(null);
  });
});
