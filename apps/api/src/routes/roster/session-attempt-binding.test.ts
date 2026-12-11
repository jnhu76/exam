import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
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
 * Session ↔ attempt binding at start (audit finding 3, P2; ADR-030
 * D3:412 "bound_attempt_id（start 时原子回填）" / D8:512 "同一事务回填
 * bound_attempt_id 并铸造租约"):
 *
 *   B1 — the first successful start binds the credential session to the
 *        attempt it actually returned, in the SAME transaction (a start
 *        that fails leaves the session unbound);
 *   B2 — a repeated start returns the same paper and never re-binds
 *        (write-once, `bound_attempt_id IS NULL`);
 *   B3 — a failed start (admission not released yet) commits no binding.
 *
 * The retake branch (a later legal retake returning a different paper)
 * intentionally does NOT re-bind: the ADR does not define the semantics of
 * an already-bound session across retakes, so the first binding is kept as
 * history and the open question is recorded in the delivery notes instead
 * of silently overwriting it or forbidding the retake.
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
    name: "Binding Course",
    code: `BD-${courseId.slice(0, 4)}`,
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

async function seedRosterQueueExam(): Promise<string> {
  const now = new Date();
  const id = randomUUID();
  await ctx.db.insert(schema.exams).values({
    id,
    organizationId: ctx.org.id,
    title: `Binding Exam ${id.slice(0, 4)}`,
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
    payload: { registrationKey: key, snapshot: { name: "BD 考生" } },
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

function sessionCookieFrom(response: {
  headers: Record<string, unknown>;
}): string {
  const setCookie = response.headers["set-cookie"] as unknown;
  const line = (Array.isArray(setCookie) ? setCookie[0] : setCookie) as string;
  return line.split(";")[0]!.split("=").slice(1).join("=");
}

async function redeemToSession(token: string): Promise<string> {
  const res = await ctx.app.inject({
    method: "POST",
    url: "/api/admission-sessions/redeem",
    payload: { token },
  });
  expect(res.statusCode, res.body).toBe(200);
  return sessionCookieFrom(res);
}

async function queueJoin(examId: string, session: string) {
  return ctx.app.inject({
    method: "POST",
    url: `/api/attempts/${examId}/queue`,
    cookies: { "admission-session": session },
  });
}

async function startAttempt(examId: string, session: string) {
  return ctx.app.inject({
    method: "POST",
    url: `/api/attempts/${examId}/start`,
    cookies: { "admission-session": session },
  });
}

/** The one admission-session row of this test's exam (one credential each). */
async function sessionRowOf(examId: string) {
  const rows = await ctx.db
    .select()
    .from(schema.admissionSessions)
    .where(eq(schema.admissionSessions.examId, examId));
  expect(rows).toHaveLength(1);
  return rows[0]!;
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

describe("B1/B2 — successful starts bind the session to the returned attempt", () => {
  it("the first start backfills bound_attempt_id in the same transaction; a repeated start keeps the same binding", async () => {
    const examId = await seedRosterQueueExam();
    const entryId = await registerEntry(examId, "bd-b1");
    const token = await issueCredential(examId, entryId);
    const session = await redeemToSession(token);

    // No binding exists before any start.
    expect((await sessionRowOf(examId)).boundAttemptId).toBeNull();

    const queue = await queueJoin(examId, session);
    expect(queue.statusCode, queue.body).toBe(200);

    const first = await startAttempt(examId, session);
    expect(first.statusCode, first.body).toBe(201);
    const attemptId = first.json().id as string;

    // The session is bound to the attempt the start actually returned.
    const bound = await sessionRowOf(examId);
    expect(bound.boundAttemptId).toBe(attemptId);

    // Repeated start: the same paper comes back (200), and the write-once
    // binding is not re-deriven or overwritten.
    const second = await startAttempt(examId, session);
    expect(second.statusCode, second.body).toBe(200);
    expect(second.json().id).toBe(attemptId);
    expect((await sessionRowOf(examId)).boundAttemptId).toBe(attemptId);
  });
});

describe("B3 — a failed start commits no binding", () => {
  it("a start rejected by the admission gate leaves bound_attempt_id null and creates no attempt", async () => {
    const examId = await seedRosterQueueExam();
    const entryId = await registerEntry(examId, "bd-b3");
    const token = await issueCredential(examId, entryId);
    const session = await redeemToSession(token);

    // NO queue join: the admission gate must refuse the start and the whole
    // transaction — including any binding — must roll back.
    const start = await startAttempt(examId, session);
    expect(start.statusCode).toBe(409);

    const bound = await sessionRowOf(examId);
    expect(bound.boundAttemptId).toBeNull();
    const attempts = await ctx.db
      .select()
      .from(schema.examAttempts)
      .where(eq(schema.examAttempts.examId, examId));
    expect(attempts).toHaveLength(0);
  });
});

describe("B4 — first binding is fail-closed across retakes (ADR-030 D9.2)", () => {
  it("rolls back a second attempt when the session is already bound to another paper", async () => {
    const examId = await seedRosterQueueExam();
    const entryId = await registerEntry(examId, "bd-b4");
    const token = await issueCredential(examId, entryId);
    const session = await redeemToSession(token);

    const queue = await queueJoin(examId, session);
    expect(queue.statusCode, queue.body).toBe(200);
    const first = await startAttempt(examId, session);
    expect(first.statusCode, first.body).toBe(201);
    const firstAttemptId = first.json().id as string;

    const submitted = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${firstAttemptId}/submit`,
      cookies: { "admission-session": session },
    });
    expect(submitted.statusCode, submitted.body).toBe(200);

    // A retake now returns a DIFFERENT attempt. The onAttemptCreated hook's
    // first-binding CAS must reject the different attempt and roll back the
    // whole start transaction: no attempt row, no lease, binding unchanged.
    const second = await startAttempt(examId, session);
    expect(second.statusCode, second.body).toBe(409);
    expect(second.json().error.code).toBe("RESOURCE_CONFLICT");

    const attempts = await ctx.db
      .select()
      .from(schema.examAttempts)
      .where(eq(schema.examAttempts.examId, examId));
    expect(attempts).toHaveLength(1);
    expect(attempts[0]!.id).toBe(firstAttemptId);

    const bound = await sessionRowOf(examId);
    expect(bound.boundAttemptId).toBe(firstAttemptId);
  });
});
