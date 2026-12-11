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
 * Roster enrollment convergence at the REDEMPTION transaction (audit
 * finding 1, P1; #645 PR rework):
 *
 *   R1 — two independent first-queue HTTP requests from one roster session
 *        must both get a legal response and converge to EXACTLY one
 *        enrollment row plus one durable admission row. The legacy
 *        check-then-insert in the queue handler raced here: both requests
 *        saw "no enrollment", both inserted, and the loser surfaced the
 *        enrollment unique violation (23505) as an HTTP 500.
 *   R2 — a queue-free roster exam (requireQueue=false) must work straight
 *        from redemption: the candidate opens the details page and starts
 *        with NO staff enrollment call. The legacy lazy write only lived
 *        in the queue join, so this scenario 404'd on the missing
 *        enrollment.
 *   R3 — an enrollment that already exists (staff-enrolled profile) is
 *        never reset by redemption: status, counters and history stay.
 *
 * The two requests of each race are full `app.inject` pipelines settled
 * with Promise.allSettled; the PostgreSQL unique indexes and row locks are
 * the schedule (no sleeps, no retries).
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
    name: "Convergence Course",
    code: `CV-${courseId.slice(0, 4)}`,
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
    title: `Convergence Exam ${id.slice(0, 4)}`,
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
    payload: { registrationKey: key, snapshot: { name: "CV 考生" } },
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

async function enrollmentsOf(examId: string, candidateId: string) {
  return ctx.db
    .select()
    .from(schema.examEnrollments)
    .where(
      and(
        eq(schema.examEnrollments.organizationId, ctx.org.id),
        eq(schema.examEnrollments.examId, examId),
        eq(schema.examEnrollments.candidateId, candidateId),
      ),
    );
}

async function liveAdmissionsOf(examId: string) {
  return ctx.db
    .select()
    .from(schema.examAdmissions)
    .where(eq(schema.examAdmissions.examId, examId));
}

/** The materialized roster profile id of a registered entry. */
async function profileIdOf(rosterEntryId: string): Promise<string> {
  const entry = (
    await ctx.db
      .select()
      .from(schema.examRosterEntries)
      .where(eq(schema.examRosterEntries.id, rosterEntryId))
  )[0]!;
  return entry.candidateProfileId!;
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

describe("R1 — concurrent first queue join (two independent HTTP requests)", () => {
  it("both requests get a legal response; the candidate converges to exactly one enrollment and one admission", async () => {
    const examId = await seedRosterExam(true);
    const entryId = await registerEntry(examId, "cv-r1");
    const token = await issueCredential(examId, entryId);
    const session = await redeemToSession(token);
    const candidateId = await profileIdOf(entryId);

    const queueJoin = () =>
      ctx.app.inject({
        method: "POST",
        url: `/api/attempts/${examId}/queue`,
        cookies: { "admission-session": session },
      });
    const settled = await Promise.allSettled([queueJoin(), queueJoin()]);
    const responses = settled.map((s) => {
      expect(s.status).toBe("fulfilled");
      return (
        s as PromiseFulfilledResult<Awaited<ReturnType<typeof queueJoin>>>
      ).value;
    });
    const statuses = responses.map((r) => r.statusCode);
    expect(statuses.sort()).toEqual([200, 200]);

    // EV-DB: one enrollment, one durable admission — both requests converged.
    const enrollments = await enrollmentsOf(examId, candidateId);
    expect(enrollments).toHaveLength(1);
    expect(enrollments[0]!.status).toBe("assigned");
    expect(enrollments[0]!.attemptCount).toBe(0);
    const admissions = await liveAdmissionsOf(examId);
    expect(admissions).toHaveLength(1);
    expect(admissions[0]!.candidateId).toBe(candidateId);
  });
});

describe("R2 — queue-free roster exam works straight from redemption", () => {
  it("redemption alone converges the enrollment; the details page and start need no staff enrollment call", async () => {
    const examId = await seedRosterExam(false);
    const entryId = await registerEntry(examId, "cv-r2");
    const token = await issueCredential(examId, entryId);
    const candidateId = await profileIdOf(entryId);
    const session = await redeemToSession(token);

    // The details page and the start must work with NO staff enrollment
    // call — redemption alone carries the candidate into the ordinary
    // eligibility/attempt authorities.
    const details = await ctx.app.inject({
      method: "GET",
      url: `/api/candidate/exams/${examId}`,
      cookies: { "admission-session": session },
    });
    expect(details.statusCode, details.body).toBe(200);

    const start = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/start`,
      cookies: { "admission-session": session },
    });
    expect(start.statusCode, start.body).toBe(201);
    const attempt = start.json();
    expect(attempt.questionSnapshot).toHaveLength(1);

    // EV-DB: exactly one enrollment — converged by redemption (start has
    // since advanced its lifecycle to `started`, which is the ordinary
    // engine transition, not a convergence fact).
    const enrollments = await enrollmentsOf(examId, candidateId);
    expect(enrollments).toHaveLength(1);
  });
});

describe("R3 — an existing enrollment survives redemption untouched", () => {
  it("a staff-enrolled profile keeps its enrollment row; redemption neither resets nor duplicates it", async () => {
    const examId = await seedRosterExam(true);
    const entryId = await registerEntry(examId, "cv-r3");
    const candidateId = await profileIdOf(entryId);

    // Staff enrolls the materialized profile FIRST (the documented path for
    // pre-enrolled roster candidates).
    const enroll = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/enrollments`,
      payload: { candidateIds: [candidateId] },
      ...adminCookies(),
    });
    expect(enroll.statusCode, enroll.body).toBe(200);
    const before = (await enrollmentsOf(examId, candidateId))[0]!;
    expect(before.status).toBe("assigned");

    const token = await issueCredential(examId, entryId);
    const session = await redeemToSession(token);

    const after = await enrollmentsOf(examId, candidateId);
    expect(after).toHaveLength(1);
    expect(after[0]!.id).toBe(before.id);
    expect(after[0]!.status).toBe(before.status);
    expect(after[0]!.attemptCount).toBe(before.attemptCount);
    expect(after[0]!.createdAt.getTime()).toBe(before.createdAt.getTime());

    // The queue join still works over the pre-existing enrollment.
    const queue = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/queue`,
      cookies: { "admission-session": session },
    });
    expect(queue.statusCode, queue.body).toBe(200);
  });
});
