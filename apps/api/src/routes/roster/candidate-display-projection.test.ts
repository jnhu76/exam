import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { LightMyRequestResponse } from "fastify";
import { schema } from "@exam/db/schema/pg";
import type { QuestionSnapshot } from "@exam/domain";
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

describe("source-aware candidate display (ADR-031 D2.5/D2.8)", () => {
  const NOW = new Date();
  const FUTURE = new Date(NOW.getTime() + 86_400_000);
  const PAST = new Date(NOW.getTime() - 60_000);

  async function insertAccountUser(name: string): Promise<string> {
    const id = randomUUID();
    await ctx.db.insert(schema.users).values({
      id,
      organizationId: ctx.org.id,
      username: `display-${id}`,
      passwordHash: "hash",
      name,
      role: "Candidate",
      isActive: true,
      createdAt: NOW,
      updatedAt: NOW,
    });
    return id;
  }

  async function insertProfile(arg: {
    userId: string | null;
    source: "account" | "roster" | "provisional" | "federated";
    fields?: Record<string, unknown>;
  }): Promise<string> {
    const id = randomUUID();
    await ctx.db.insert(schema.candidateProfiles).values({
      id,
      organizationId: ctx.org.id,
      userId: arg.userId,
      fields: arg.fields ?? {},
      source: arg.source,
      createdAt: NOW,
      updatedAt: NOW,
    });
    return id;
  }

  async function insertRosterEntry(
    examId: string,
    candidateProfileId: string,
    snapshotName: string,
  ): Promise<void> {
    await ctx.db.insert(schema.examRosterEntries).values({
      id: randomUUID(),
      organizationId: ctx.org.id,
      examId,
      registrationKey: `display-${randomUUID()}`,
      snapshot: { name: snapshotName },
      candidateProfileId,
      status: "claimed",
      revokedAt: null,
      createdAt: NOW,
      updatedAt: NOW,
    });
  }

  async function insertEnrollment(
    examId: string,
    candidateId: string,
  ): Promise<string> {
    const id = randomUUID();
    await ctx.db.insert(schema.examEnrollments).values({
      id,
      organizationId: ctx.org.id,
      examId,
      candidateId,
      status: "completed",
      attemptCount: 1,
      createdAt: NOW,
      updatedAt: NOW,
    });
    return id;
  }

  async function insertGradedAttempt(arg: {
    examId: string;
    enrollmentId: string;
    candidateId: string;
    score: number;
  }): Promise<string> {
    const id = randomUUID();
    await ctx.db.insert(schema.examAttempts).values({
      id,
      organizationId: ctx.org.id,
      examId: arg.examId,
      enrollmentId: arg.enrollmentId,
      candidateId: arg.candidateId,
      attemptNo: 1,
      status: "graded",
      questionSnapshot: [],
      answers: [],
      gradingResult: [],
      score: arg.score,
      passed: true,
      startedAt: NOW,
      deadlineAt: FUTURE,
      submittedAt: NOW,
      gradedAt: NOW,
      lastActivityAt: NOW,
      gradingStatus: "auto_graded",
      createdAt: NOW,
      updatedAt: NOW,
    });
    return id;
  }

  function manualSnapshot(questionId: string): QuestionSnapshot {
    return {
      originalQuestionId: questionId,
      type: "text_response",
      content: "Explain the answer.",
      contentDocument: null,
      answerMode: null,
      attachments: [],
      options: [],
      standardAnswer: null,
      score: 10,
      gradingRule: {
        multiSelectScoring: "all_correct_full",
        fillBlankMatchMode: "exact",
      },
      order: 0,
      rubric: null,
    };
  }

  async function insertPendingManualAttempt(arg: {
    examId: string;
    candidateId: string;
    questionId: string;
  }): Promise<string> {
    const enrollmentId = randomUUID();
    await ctx.db.insert(schema.examEnrollments).values({
      id: enrollmentId,
      organizationId: ctx.org.id,
      examId: arg.examId,
      candidateId: arg.candidateId,
      status: "started",
      attemptCount: 1,
      createdAt: NOW,
      updatedAt: NOW,
    });
    const attemptId = randomUUID();
    await ctx.db.insert(schema.examAttempts).values({
      id: attemptId,
      organizationId: ctx.org.id,
      examId: arg.examId,
      enrollmentId,
      candidateId: arg.candidateId,
      attemptNo: 1,
      status: "in_progress",
      questionSnapshot: [manualSnapshot(arg.questionId)],
      answers: [],
      gradingResult: null,
      score: null,
      passed: null,
      startedAt: NOW,
      deadlineAt: FUTURE,
      submittedAt: null,
      gradedAt: null,
      lastActivityAt: NOW,
      gradingStatus: null,
      createdAt: NOW,
      updatedAt: NOW,
    });
    await ctx.db.insert(schema.attemptGradingEntries).values({
      id: randomUUID(),
      organizationId: ctx.org.id,
      attemptId,
      questionId: arg.questionId,
      gradingMode: "manual",
      status: "pending_manual",
      maxScore: 10,
      comment: "",
      createdAt: NOW,
      updatedAt: NOW,
    });
    return attemptId;
  }

  async function closeAndPublish(examId: string): Promise<void> {
    await ctx.db
      .update(schema.exams)
      .set({
        status: "closed",
        closeAt: PAST,
        resultsPublishedAt: NOW,
        updatedAt: NOW,
      })
      .where(eq(schema.exams.id, examId));
  }

  it("renders account, roster and provisional sources in scores, enrollment and export", async () => {
    const examId = await seedRosterExam();
    const accountUser = await insertAccountUser("账号考生");
    const accountProfile = await insertProfile({
      userId: accountUser,
      source: "account",
    });
    const rosterProfile = await insertProfile({
      userId: null,
      source: "roster",
      fields: { seat: "R-1" },
    });
    await insertRosterEntry(examId, rosterProfile, "名册冻结姓名");
    const provisionalProfile = await insertProfile({
      userId: null,
      source: "provisional",
      fields: { seat: "P-1" },
    });

    for (const profileId of [
      accountProfile,
      rosterProfile,
      provisionalProfile,
    ]) {
      const enrollmentId = await insertEnrollment(examId, profileId);
      await insertGradedAttempt({
        examId,
        enrollmentId,
        candidateId: profileId,
        score: 80,
      });
    }
    await closeAndPublish(examId);

    const scores = await ctx.app.inject({
      method: "GET",
      url: `/api/exams/${examId}/scores?pageSize=100`,
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(scores.statusCode, scores.body).toBe(200);
    const scoreItems = scores.json().items as Array<{
      candidateId: string;
      candidateName: string;
    }>;
    expect(scores.json().total).toBe(3);
    expect(scoreItems).toHaveLength(3);
    const scoreNameById = new Map(
      scoreItems.map((item) => [item.candidateId, item.candidateName]),
    );
    expect(scoreNameById.get(accountProfile)).toBe("账号考生");
    expect(scoreNameById.get(rosterProfile)).toBe("名册冻结姓名");
    expect(scoreNameById.get(provisionalProfile)).toBe("临时考生");
    for (const item of scoreItems) {
      expect(item.candidateName).not.toBe("-");
    }

    const enrollments = await ctx.app.inject({
      method: "GET",
      url: `/api/exams/${examId}/enrollments`,
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(enrollments.statusCode, enrollments.body).toBe(200);
    const enrollmentNameById = new Map(
      (
        enrollments.json() as Array<{
          candidateId: string;
          candidateDisplayName: string;
        }>
      ).map((row) => [row.candidateId, row.candidateDisplayName]),
    );
    expect(enrollmentNameById.get(accountProfile)).toBe("账号考生");
    expect(enrollmentNameById.get(rosterProfile)).toBe("名册冻结姓名");
    expect(enrollmentNameById.get(provisionalProfile)).toBe("临时考生");

    const exported = await ctx.app.inject({
      method: "GET",
      url: `/api/exams/${examId}/export/scores`,
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(exported.statusCode, exported.body).toBe(200);
    expect(exported.body).toContain("临时考生");
    expect(exported.body).toContain("名册冻结姓名");
    expect(exported.body).toContain("账号考生");
    // A "-" placeholder is escaped as "'-" by the CSV formula guard.
    expect(exported.body).not.toContain("'-");
  }, 120_000);

  it("renders source placeholders on the proctor and candidate-status surfaces", async () => {
    const examId = await seedRosterExam();
    const accountUser = await insertAccountUser("监控账号考生");
    const accountProfile = await insertProfile({
      userId: accountUser,
      source: "account",
    });
    const rosterProfile = await insertProfile({
      userId: null,
      source: "roster",
    });
    await insertRosterEntry(examId, rosterProfile, "监控名册快照");
    const provisionalProfile = await insertProfile({
      userId: null,
      source: "provisional",
    });
    const questionId = randomUUID();
    for (const candidateId of [
      accountProfile,
      rosterProfile,
      provisionalProfile,
    ]) {
      await insertPendingManualAttempt({ examId, candidateId, questionId });
    }

    const proctor = await ctx.app.inject({
      method: "GET",
      url: `/api/admin/exams/${examId}/proctor/attempts`,
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(proctor.statusCode, proctor.body).toBe(200);
    const proctorNameById = new Map(
      (
        proctor.json().items as Array<{
          candidateId: string;
          candidateName: string;
        }>
      ).map((row) => [row.candidateId, row.candidateName]),
    );
    expect(proctorNameById.get(accountProfile)).toBe("监控账号考生");
    expect(proctorNameById.get(rosterProfile)).toBe("监控名册快照");
    expect(proctorNameById.get(provisionalProfile)).toBe("临时考生");

    const candidateStatus = await ctx.app.inject({
      method: "GET",
      url: `/api/admin/exams/${examId}/candidates/status`,
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(candidateStatus.statusCode, candidateStatus.body).toBe(200);
    const statusNameById = new Map(
      (
        candidateStatus.json().candidates as Array<{
          candidateId: string;
          name: string;
        }>
      ).map((row) => [row.candidateId, row.name]),
    );
    expect(statusNameById.get(accountProfile)).toBe("监控账号考生");
    expect(statusNameById.get(rosterProfile)).toBe("监控名册快照");
    expect(statusNameById.get(provisionalProfile)).toBe("临时考生");
  }, 120_000);

  it("resolves each grading-queue row with its own exam snapshot and source", async () => {
    const examA = await seedRosterExam();
    const examB = await seedRosterExam();
    const questionA = randomUUID();
    const questionB = randomUUID();

    const rosterProfile = await insertProfile({
      userId: null,
      source: "roster",
    });
    await insertRosterEntry(examA, rosterProfile, "快照甲");
    await insertRosterEntry(examB, rosterProfile, "快照乙");
    const attemptA = await insertPendingManualAttempt({
      examId: examA,
      candidateId: rosterProfile,
      questionId: questionA,
    });
    const attemptB = await insertPendingManualAttempt({
      examId: examB,
      candidateId: rosterProfile,
      questionId: questionB,
    });

    const provisionalProfile = await insertProfile({
      userId: null,
      source: "provisional",
    });
    const provisionalAttempt = await insertPendingManualAttempt({
      examId: examA,
      candidateId: provisionalProfile,
      questionId: questionA,
    });

    const queue = await ctx.app.inject({
      method: "GET",
      url: "/api/admin/grading-queue?pageSize=100",
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(queue.statusCode, queue.body).toBe(200);
    const rows = queue.json().items as Array<{
      attemptId: string;
      examId: string;
      candidateId: string;
      candidateName: string;
    }>;
    const byAttempt = new Map(rows.map((row) => [row.attemptId, row]));
    expect(byAttempt.get(attemptA)?.candidateName).toBe("快照甲");
    expect(byAttempt.get(attemptB)?.candidateName).toBe("快照乙");
    expect(byAttempt.get(provisionalAttempt)?.candidateName).toBe("临时考生");
    expect(byAttempt.get(provisionalAttempt)?.examId).toBe(examA);
    expect(byAttempt.get(attemptB)?.examId).toBe(examB);
    for (const row of rows) {
      expect(row.candidateName).not.toBe("-");
    }
  }, 120_000);
});
