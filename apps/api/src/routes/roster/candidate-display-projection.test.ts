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
import scoreRoutes from "../scores.js";
import { exportRoutes } from "../export.js";
import proctorMonitoringRoutes from "../proctorMonitoring.js";
import auditRoutes from "../audit.js";

/**
 * ADR-030 D6 — CandidateDisplayProjection consistency.
 *
 * A roster candidate with no account renders its frozen enrollment snapshot
 * name (or the explicit "名册考生" placeholder) on every surface reviewed by
 * D6; never "-", never a raw `candidate:<uuid>`, never a dropped row.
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
    name: "Display Course",
    code: `CD-${courseId.slice(0, 4)}`,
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
    title: `Display Exam ${id.slice(0, 4)}`,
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

async function registerAndRedeem(
  examId: string,
  snapshot: Record<string, unknown>,
): Promise<{ session: string; registrationKey: string }> {
  const registrationKey = `display-${randomUUID()}`;
  const registered = await ctx.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/roster`,
    payload: { registrationKey, snapshot },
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
  const redeemed = await ctx.app.inject({
    method: "POST",
    url: "/api/admission-sessions/redeem",
    payload: { token: issued.json().token as string },
  });
  expect(redeemed.statusCode, redeemed.body).toBe(200);
  const cookie = redeemed.cookies.find(
    (entry: { name: string }) => entry.name === SESSION_COOKIE,
  );
  expect(cookie?.value).toBeTruthy();
  return { session: cookie!.value as string, registrationKey };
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
    await fastify.register(scoreRoutes);
    await fastify.register(exportRoutes);
    await fastify.register(proctorMonitoringRoutes);
    await fastify.register(auditRoutes);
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

describe("candidate display projection (ADR-030 D6)", () => {
  it("uses the frozen roster snapshot across enrollment, proctor and results surfaces", async () => {
    const examId = await seedRosterExam();
    const { session } = await registerAndRedeem(examId, {
      name: "冻结姓名",
    });
    const started = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/start`,
      cookies: { [SESSION_COOKIE]: session },
    });
    expect(started.statusCode, started.body).toBe(201);
    const attemptId = started.json().id as string;

    // Exam enrollments.
    const enrollments = await ctx.app.inject({
      method: "GET",
      url: `/api/exams/${examId}/enrollments`,
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(enrollments.statusCode, enrollments.body).toBe(200);
    expect(enrollments.json()[0].candidateDisplayName).toBe("冻结姓名");

    // Proctor live status.
    const proctor = await ctx.app.inject({
      method: "GET",
      url: `/api/admin/exams/${examId}/proctor/attempts`,
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(proctor.statusCode, proctor.body).toBe(200);
    expect(proctor.json().items[0].candidateName).toBe("冻结姓名");

    // Submit (auto-graded), then close + publish so the results surfaces open.
    const submitted = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${attemptId}/submit`,
      cookies: { [SESSION_COOKIE]: session },
    });
    expect(submitted.statusCode, submitted.body).toBe(200);
    const now = new Date();
    await ctx.db
      .update(schema.exams)
      .set({
        status: "closed",
        closeAt: new Date(now.getTime() - 60_000),
        resultsPublishedAt: now,
        updatedAt: now,
      })
      .where(eq(schema.exams.id, examId));

    const scores = await ctx.app.inject({
      method: "GET",
      url: `/api/exams/${examId}/scores`,
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(scores.statusCode, scores.body).toBe(200);
    expect(scores.json().items[0].candidateName).toBe("冻结姓名");

    const exported = await ctx.app.inject({
      method: "GET",
      url: `/api/exams/${examId}/export/scores`,
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(exported.statusCode, exported.body).toBe(200);
    expect(exported.body).toContain("冻结姓名");

    // Audit actor: the candidate's own submit resolves to the snapshot name.
    const audit = await ctx.app.inject({
      method: "GET",
      url: "/api/admin/audit-logs?action=attempt.submit&limit=20",
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(audit.statusCode, audit.body).toBe(200);
    const candidateRow = (
      audit.json().items as Array<{
        actorId: string;
        actorName: string | null;
      }>
    ).find((item) => item.actorId.startsWith("candidate:"));
    expect(candidateRow).toBeDefined();
    // The display NAME is the frozen snapshot; the raw actorId remains the
    // machine identifier column (not a display value).
    expect(candidateRow!.actorName).toBe("冻结姓名");
    expect(candidateRow!.actorName).not.toMatch(/candidate:/);
  }, 120_000);

  it("falls back to the explicit placeholder (never '-') when the snapshot has no name", async () => {
    const examId = await seedRosterExam();
    const { session } = await registerAndRedeem(examId, { seat: "A-1" });
    const started = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/start`,
      cookies: { [SESSION_COOKIE]: session },
    });
    expect(started.statusCode, started.body).toBe(201);

    const proctor = await ctx.app.inject({
      method: "GET",
      url: `/api/admin/exams/${examId}/proctor/attempts`,
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(proctor.statusCode, proctor.body).toBe(200);
    expect(proctor.json().items[0].candidateName).toBe("名册考生");
    expect(proctor.body).not.toMatch(
      /"candidateName":"-"|candidate:[0-9a-f-]{36}/i,
    );
  }, 120_000);
});
