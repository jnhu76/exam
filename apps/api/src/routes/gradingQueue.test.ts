import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { schema } from "@exam/db/schema/pg";
import { createAttemptRepo } from "@exam/db/repository/attemptRepo";
import { createEnrollmentRepo } from "@exam/db/repository/enrollmentRepo";
import {
  createAttemptGradingEntryRepo,
  toDomainEntry,
} from "@exam/db/repository/attemptGradingEntryRepo";
import { createAuditLogRepo } from "@exam/db/repository/auditLogRepo";
import type { AnswerRecord, QuestionSnapshot } from "@exam/domain";
import { gradeAnswers } from "@exam/domain";
import type { TestContext } from "./testHelpers.js";
import { buildTestApp, uniquePrefix } from "./testHelpers.js";
import examRoutes from "./exam.js";
import attemptRoutes from "./attempts.js";
import scoreRoutes from "./scores.js";

/**
 * Builds a subjective (manual-graded) question snapshot.
 * Per protocol §1.4, manual-graded questions are `text_response` by
 * QuestionType semantics, NOT by `standardAnswer == null`. The default
 * fixture carries a null standardAnswer; a non-null reference answer is
 * exercised in exam-engine's manualGradingCompletion.test.ts.
 */
function subjectiveQuestion(id: string, score = 10): QuestionSnapshot {
  return {
    originalQuestionId: id,
    type: "text_response",
    content: `Subjective ${id}`,
    contentDocument: null,
    answerMode: null,
    attachments: [],
    options: [],
    standardAnswer: null,
    score,
    gradingRule: {
      multiSelectScoring: "all_correct_full",
      fillBlankMatchMode: "exact",
    },
    order: 0,
    rubric: null,
  };
}

/** Builds an objective (auto-graded, has standardAnswer) question snapshot. */
function objectiveQuestion(id: string, score = 10): QuestionSnapshot {
  return {
    originalQuestionId: id,
    type: "single_choice",
    content: `Objective ${id}`,
    contentDocument: null,
    answerMode: null,
    attachments: [],
    options: [],
    standardAnswer: "a",
    score,
    gradingRule: {
      multiSelectScoring: "all_correct_full",
      fillBlankMatchMode: "exact",
    },
    order: 0,
    rubric: null,
  };
}

/**
 * Seeds an attempt with the given question snapshot and gradingStatus.
 * Subjective questions cannot be created via the question API (which
 * requires a non-null standardAnswer), so attempts are seeded directly.
 *
 * The route sources ALL grading state from the durable
 * `attempt_grading_entries` workset, so callers must also materialize grading
 * entries via {@link seedGradingEntries} for the queue / grading-details /
 * grade-question paths to observe the work. An attempt with
 * `gradingStatus=pending_manual` but NO grading entries is intentionally
 * invisible to the queue (queue work comes from entries, not lifecycle state).
 */
async function seedAttempt(
  ctx: TestContext,
  opts: {
    questions: QuestionSnapshot[];
    gradingStatus?: "pending_manual" | "fully_graded" | "auto_graded";
    title?: string;
    candidateName?: string;
    answers?: AnswerRecord[];
    passingScore?: number;
    /** Seeds an account-less profile (Mode C) instead of a bound account. */
    unbound?: {
      source: "provisional" | "roster";
      rosterSnapshotName?: string;
    };
  },
): Promise<{ attemptId: string; examId: string }> {
  const now = new Date();
  const courseId = crypto.randomUUID();
  const examId = crypto.randomUUID();
  const candidateProfileId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const orgId = ctx.org.id;
  const isObjective = opts.questions.every((q) => q.standardAnswer != null);

  await ctx.db.insert(schema.courses).values({
    id: courseId,
    organizationId: orgId,
    name: opts.title ?? "Course",
    code: `GQ-${uniquePrefix()}`,
    description: "",
    createdAt: now,
    updatedAt: now,
  });
  await ctx.db.insert(schema.exams).values({
    id: examId,
    organizationId: orgId,
    title: opts.title ?? "Grading Queue Exam",
    description: "",
    courseId,
    status: "open",
    timingMode: "timed_window",
    durationMinutes: 60,
    openAt: now,
    closeAt: new Date(Date.now() + 86400000),
    passingScore: opts.passingScore ?? 0,
    totalScore: opts.questions.reduce((s, q) => s + q.score, 0),
    questionSelectionMode: "manual",
    questionIds: opts.questions.map((q) => q.originalQuestionId),
    questionSnapshot: opts.questions,
    controlFlags: {
      shuffleQuestions: false,
      shuffleOptions: false,
      detectTabSwitch: false,
      disableCopyPaste: false,
      requireQueue: false,
      requireRosterAdmission: false,
      requireSingleActiveDevice: false,
      batchSize: 10,
      batchInterval: 3,
      restrictIp: false,
      requireLockdown: false,
      showResultImmediately: false,
    },
    retakePolicy: "unlimited",
    scoreStrategy: "highest",
    maxAttempts: 3,
    createdAt: now,
    updatedAt: now,
  });
  if (!opts.unbound) {
    await ctx.db.insert(schema.users).values({
      id: userId,
      organizationId: orgId,
      username: `cand-${uniquePrefix()}`,
      passwordHash: "hash",
      name: opts.candidateName ?? "Candidate One",
      role: "Candidate",
      isActive: true,
      createdAt: now,
      updatedAt: now,
    });
  }
  await ctx.db.insert(schema.candidateProfiles).values({
    id: candidateProfileId,
    organizationId: orgId,
    userId: opts.unbound ? null : userId,
    source: opts.unbound?.source,
    fields: {},
    createdAt: now,
    updatedAt: now,
  });
  if (opts.unbound?.rosterSnapshotName) {
    await ctx.db.insert(schema.examRosterEntries).values({
      id: crypto.randomUUID(),
      organizationId: orgId,
      examId,
      registrationKey: `gq-${candidateProfileId.slice(0, 8)}`,
      snapshot: { name: opts.unbound.rosterSnapshotName },
      candidateProfileId,
      status: "claimed",
      revokedAt: null,
      createdAt: now,
      updatedAt: now,
    });
  }

  const requestContext = {
    actorId: ctx.admin.id,
    organizationId: orgId,
    targetOrganizationId: orgId,
    role: "Admin" as const,
    permissions: [] as import("@exam/domain").Permission[],
    sessionId: "test",
  };
  const enrollmentRepo = createEnrollmentRepo(ctx.db);
  const attemptRepo = createAttemptRepo(ctx.db);
  const enr = await enrollmentRepo.create(requestContext, {
    examId,
    candidateId: candidateProfileId,
    status: "started",
    attemptCount: 1,
  });
  // When answers are provided, simulate the auto-grade step (mirrors the real
  // submit → finalizeGrading path) so attempts carry gradingResult/score/passed.
  const answers = opts.answers ?? [];
  const autoGraded =
    answers.length > 0
      ? gradeAnswers(
          "00000000-0000-0000-0000-000000000000",
          opts.questions,
          answers,
          opts.passingScore ?? 0,
          now,
        )
      : null;

  const attempt = await attemptRepo.create(requestContext, {
    examId,
    enrollmentId: enr.id,
    candidateId: candidateProfileId,
    attemptNo: 1,
    // Manual grading is only permitted while the attempt is at
    // `submitted + pending_manual`. Test fixtures seed attempts at the correct
    // lifecycle state; the tests below that need a terminal `graded`
    // attempt reach it by grading the last pending question.
    status: "submitted",
    gradingStatus:
      opts.gradingStatus ?? (isObjective ? "auto_graded" : "pending_manual"),
    questionSnapshot: opts.questions,
    answers,
    submittedAnswers: {
      schemaVersion: 1,
      answers: answers.map((a) => ({
        questionId: a.questionId,
        value: a.answer,
      })),
    },
    ...(autoGraded
      ? {
          gradingResult: autoGraded.questionResults,
          score: autoGraded.totalScore,
          passed: autoGraded.passed,
        }
      : {}),
    submittedAt: now,
    gradedAt: now,
  });
  return { attemptId: attempt.id, examId };
}

/**
 * Test helper: materializes the durable grading workset for
 * an attempt, mirroring what `submitAttempt` would have produced. Each frozen
 * question gets exactly one `attempt_grading_entries` row: objective questions
 * are `completed_auto` with their auto-graded score; text_response questions
 * are `pending_manual` with null earnedScore. This is the queue's work source.
 */
async function seedGradingEntries(
  ctx: TestContext,
  attemptId: string,
  questions: QuestionSnapshot[],
  answers: AnswerRecord[],
): Promise<void> {
  const requestContext = {
    actorId: ctx.admin.id,
    organizationId: ctx.org.id,
    targetOrganizationId: ctx.org.id,
    role: "Admin" as const,
    permissions: [] as import("@exam/domain").Permission[],
    sessionId: "test",
  };
  const entryRepo = createAttemptGradingEntryRepo(ctx.db);
  const answerMap = new Map(answers.map((a) => [a.questionId, a.answer]));
  await entryRepo.bulkCreate(
    requestContext,
    questions.map((q) => {
      const candidateAnswer = answerMap.get(q.originalQuestionId) ?? null;
      if (q.type === "text_response") {
        return {
          attemptId,
          questionId: q.originalQuestionId,
          gradingMode: "manual" as const,
          status: "pending_manual" as const,
          maxScore: q.score,
          earnedScore: null,
          candidateAnswer,
          standardAnswer: q.standardAnswer ?? null,
          correct: null,
        };
      }
      const result = gradeAnswers(
        "00000000-0000-0000-0000-000000000000",
        [q],
        [
          {
            questionId: q.originalQuestionId,
            answer: candidateAnswer,
            version: 1,
            savedAt: new Date(),
          },
        ],
        0,
        new Date(),
      );
      const row = result.questionResults[0]!;
      return {
        attemptId,
        questionId: q.originalQuestionId,
        gradingMode: "auto" as const,
        status: "completed_auto" as const,
        maxScore: q.score,
        earnedScore: row.score,
        candidateAnswer,
        standardAnswer: q.standardAnswer ?? null,
        correct: row.correct,
      };
    }),
  );
}

describe("grading queue routes", () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await buildTestApp(async (fastify) => {
      await fastify.register(examRoutes, { prefix: "" });
      await fastify.register(attemptRoutes, { prefix: "" });
      await fastify.register(scoreRoutes, { prefix: "" });
    });
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  // ── tracer bullet: first end-to-end queue read ─────────────────
  it("lists an attempt with a pending_manual grading entry in the queue", async () => {
    const { attemptId, examId } = await seedAttempt(ctx, {
      questions: [subjectiveQuestion("q-essay")],
      title: "Queue Tracer",
      candidateName: "Tracer Candidate",
    });
    await seedGradingEntries(
      ctx,
      attemptId,
      [subjectiveQuestion("q-essay")],
      [],
    );

    const res = await ctx.app.inject({
      method: "GET",
      url: "/api/admin/grading-queue",
      cookies: { "auth-token": ctx.adminToken },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    const mine = body.items.find(
      (i: { attemptId: string }) => i.attemptId === attemptId,
    );
    expect(mine).toBeDefined();
    expect(mine).toMatchObject({
      attemptId,
      examId,
      examTitle: "Queue Tracer",
      candidateName: "Tracer Candidate",
      gradingStatus: "pending_manual",
      pendingQuestionCount: 1,
    });
    expect(body.total).toBeGreaterThanOrEqual(1);
  });

  // ── pure-objective attempt NOT in queue ─────────────────
  it("does not list an attempt whose grading entries are all completed_auto", async () => {
    const { attemptId } = await seedAttempt(ctx, {
      questions: [objectiveQuestion("q-obj")],
      title: "Objective Only",
      candidateName: "Objective Candidate",
    });
    await seedGradingEntries(
      ctx,
      attemptId,
      [objectiveQuestion("q-obj")],
      [{ questionId: "q-obj", answer: "a", version: 1, savedAt: new Date() }],
    );

    const res = await ctx.app.inject({
      method: "GET",
      url: "/api/admin/grading-queue",
      cookies: { "auth-token": ctx.adminToken },
    });

    expect(res.statusCode).toBe(200);
    const mine = res
      .json()
      .items.find((i: { attemptId: string }) => i.attemptId === attemptId);
    expect(mine).toBeUndefined();
  });

  // ── lifecycle state alone cannot create work ──
  it("does not fabricate queue work from gradingStatus=pending_manual when no grading entry exists", async () => {
    // Attempt is pending_manual but has ZERO grading entries. The
    // queue MUST NOT reconstruct work from questionSnapshot / lifecycle state.
    const { attemptId } = await seedAttempt(ctx, {
      questions: [subjectiveQuestion("q-ghost")],
      gradingStatus: "pending_manual",
      title: "Ghost Queue",
    });
    // Deliberately do NOT call seedGradingEntries.

    const res = await ctx.app.inject({
      method: "GET",
      url: "/api/admin/grading-queue",
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(res.statusCode).toBe(200);
    const mine = res
      .json()
      .items.find((i: { attemptId: string }) => i.attemptId === attemptId);
    expect(mine).toBeUndefined();
  });

  // ── tenant isolation ───────────────────────────────────
  it("does not expose another organization's pending grading entries", async () => {
    const now = new Date();
    const foreignOrgId = crypto.randomUUID();
    await ctx.db.insert(schema.organizations).values({
      id: foreignOrgId,
      name: "Foreign",
      displayName: "Foreign",
      slug: `foreign-${foreignOrgId.slice(0, 8)}`,
      createdAt: now,
      updatedAt: now,
    });
    const foreignAttemptId = crypto.randomUUID();
    const foreignExamId = crypto.randomUUID();
    const foreignCourseId = crypto.randomUUID();
    const foreignCandidateId = crypto.randomUUID();
    const foreignUserId = crypto.randomUUID();
    await ctx.db.insert(schema.courses).values({
      id: foreignCourseId,
      organizationId: foreignOrgId,
      name: "F",
      code: `FC-${uniquePrefix()}`,
      description: "",
      createdAt: now,
      updatedAt: now,
    });
    await ctx.db.insert(schema.exams).values({
      id: foreignExamId,
      organizationId: foreignOrgId,
      title: "Foreign Exam",
      description: "",
      courseId: foreignCourseId,
      status: "open",
      timingMode: "timed_window",
      durationMinutes: 60,
      openAt: now,
      closeAt: new Date(Date.now() + 86400000),
      passingScore: 0,
      totalScore: 10,
      questionSelectionMode: "manual",
      questionIds: ["q"],
      questionSnapshot: [subjectiveQuestion("q")],
      controlFlags: {
        shuffleQuestions: false,
        shuffleOptions: false,
        detectTabSwitch: false,
        disableCopyPaste: false,
        requireQueue: false,
        requireRosterAdmission: false,
        requireSingleActiveDevice: false,
        batchSize: 10,
        batchInterval: 3,
        restrictIp: false,
        requireLockdown: false,
        showResultImmediately: false,
      },
      retakePolicy: "unlimited",
      scoreStrategy: "highest",
      maxAttempts: 3,
      createdAt: now,
      updatedAt: now,
    });
    await ctx.db.insert(schema.users).values({
      id: foreignUserId,
      organizationId: foreignOrgId,
      username: `fu-${uniquePrefix()}`,
      passwordHash: "h",
      name: "Foreign User",
      role: "Candidate",
      isActive: true,
      createdAt: now,
      updatedAt: now,
    });
    await ctx.db.insert(schema.candidateProfiles).values({
      id: foreignCandidateId,
      organizationId: foreignOrgId,
      userId: foreignUserId,
      fields: {},
      createdAt: now,
      updatedAt: now,
    });
    await ctx.db.insert(schema.examEnrollments).values({
      id: crypto.randomUUID(),
      organizationId: foreignOrgId,
      examId: foreignExamId,
      candidateId: foreignCandidateId,
      status: "started",
      attemptCount: 1,
      createdAt: now,
      updatedAt: now,
    });
    await ctx.db.insert(schema.examAttempts).values({
      id: foreignAttemptId,
      organizationId: foreignOrgId,
      examId: foreignExamId,
      candidateId: foreignCandidateId,
      enrollmentId: (
        await ctx.db
          .select()
          .from(schema.examEnrollments)
          .where(eq(schema.examEnrollments.examId, foreignExamId))
      )[0]!.id,
      attemptNo: 1,
      status: "graded",
      questionSnapshot: [subjectiveQuestion("q")],
      answers: [],
      gradingStatus: "pending_manual",
      submittedAt: now,
      gradedAt: now,
      createdAt: now,
      updatedAt: now,
    });
    // Foreign pending manual grading entry — must be invisible to our tenant.
    await ctx.db.insert(schema.attemptGradingEntries).values({
      id: crypto.randomUUID(),
      organizationId: foreignOrgId,
      attemptId: foreignAttemptId,
      questionId: "q",
      gradingMode: "manual",
      status: "pending_manual",
      maxScore: 10,
      earnedScore: null,
      candidateAnswer: null,
      standardAnswer: null,
      correct: null,
      comment: "",
      createdAt: now,
      updatedAt: now,
    });

    const res = await ctx.app.inject({
      method: "GET",
      url: "/api/admin/grading-queue",
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(res.statusCode).toBe(200);
    const mine = res
      .json()
      .items.find(
        (i: { attemptId: string }) => i.attemptId === foreignAttemptId,
      );
    expect(mine).toBeUndefined();
  });

  // ── resource-aware capability resolver wiring ──
  // The grading-details + grade-question routes use requireScopedCapability,
  // which runs a DB-backed attempt resolver BEFORE the handler. The attempt
  // resolver loads via attemptRepo.findById(ctx), which already filters by the
  // actor's organizationId — so a foreign-org attempt is invisible to the
  // resolver (returns resource_not_found). Per ADR §3.9 + the anti-enumeration
  // norm, that maps to 404 (never leak existence). This is the resolver-layer
  // proof; the handler's own findById is defense-in-depth (ADR §3.4).
  it("scoped-capability resolver hides a foreign-org attempt on grading-details (404, anti-enumeration)", async () => {
    const now = new Date();
    const foreignOrgId = crypto.randomUUID();
    await ctx.db.insert(schema.organizations).values({
      id: foreignOrgId,
      name: "Foreign2",
      displayName: "Foreign2",
      slug: `foreign2-${foreignOrgId.slice(0, 8)}`,
      createdAt: now,
      updatedAt: now,
    });
    const foreignCourseId = crypto.randomUUID();
    const foreignExamId = crypto.randomUUID();
    const foreignCandidateId = crypto.randomUUID();
    const foreignUserId = crypto.randomUUID();
    const foreignAttemptId = crypto.randomUUID();
    await ctx.db.insert(schema.courses).values({
      id: foreignCourseId,
      organizationId: foreignOrgId,
      name: "F2",
      code: `F2-${uniquePrefix()}`,
      description: "",
      createdAt: now,
      updatedAt: now,
    });
    await ctx.db.insert(schema.exams).values({
      id: foreignExamId,
      organizationId: foreignOrgId,
      title: "Foreign2 Exam",
      description: "",
      courseId: foreignCourseId,
      status: "open",
      timingMode: "timed_window",
      durationMinutes: 60,
      openAt: now,
      closeAt: new Date(Date.now() + 86400000),
      passingScore: 0,
      totalScore: 10,
      questionSelectionMode: "manual",
      questionIds: ["q"],
      questionSnapshot: [subjectiveQuestion("q")],
      controlFlags: {
        shuffleQuestions: false,
        shuffleOptions: false,
        detectTabSwitch: false,
        disableCopyPaste: false,
        requireQueue: false,
        requireRosterAdmission: false,
        requireSingleActiveDevice: false,
        batchSize: 10,
        batchInterval: 3,
        restrictIp: false,
        requireLockdown: false,
        showResultImmediately: false,
      },
      retakePolicy: "unlimited",
      scoreStrategy: "highest",
      maxAttempts: 3,
      createdAt: now,
      updatedAt: now,
    });
    await ctx.db.insert(schema.users).values({
      id: foreignUserId,
      organizationId: foreignOrgId,
      username: `fu2-${uniquePrefix()}`,
      passwordHash: "h",
      name: "Foreign2 User",
      role: "Candidate",
      isActive: true,
      createdAt: now,
      updatedAt: now,
    });
    await ctx.db.insert(schema.candidateProfiles).values({
      id: foreignCandidateId,
      organizationId: foreignOrgId,
      userId: foreignUserId,
      fields: {},
      createdAt: now,
      updatedAt: now,
    });
    const enrollmentId = crypto.randomUUID();
    await ctx.db.insert(schema.examEnrollments).values({
      id: enrollmentId,
      organizationId: foreignOrgId,
      examId: foreignExamId,
      candidateId: foreignCandidateId,
      status: "started",
      attemptCount: 1,
      createdAt: now,
      updatedAt: now,
    });
    await ctx.db.insert(schema.examAttempts).values({
      id: foreignAttemptId,
      organizationId: foreignOrgId,
      examId: foreignExamId,
      candidateId: foreignCandidateId,
      enrollmentId,
      attemptNo: 1,
      status: "submitted",
      questionSnapshot: [subjectiveQuestion("q")],
      answers: [],
      gradingStatus: "pending_manual",
      submittedAt: now,
      createdAt: now,
      updatedAt: now,
    });

    // Our Admin (org-1) requests the foreign-org (org-2) attempt's details.
    // The resolver loads via findById(ctx) which filters by organizationId, so
    // the foreign attempt is not found -> 404 (anti-enumeration). If the repo
    // ever stopped filtering by org, the resolver's explicit organizationId
    // anchor check (attemptResolver.ts:86) would catch it -> 403. Both paths
    // deny; existence is never leaked.
    const res = await ctx.app.inject({
      method: "GET",
      url: `/api/admin/attempts/${foreignAttemptId}/grading-details`,
      cookies: { "auth-token": ctx.adminToken },
    });
    expect([403, 404]).toContain(res.statusCode);
    // In the current (org-filtering repo) configuration the resolver sees
    // resource_not_found -> 404. Pin the live behavior so a future repo change
    // that broke org filtering would flip this to 403 and surface here.
    expect(res.statusCode).toBe(404);
  });

  it("scoped-capability resolver returns 404 for a missing attempt on grading-details", async () => {
    const missingId = "00000000-0000-4000-8000-0000000000ee";
    const res = await ctx.app.inject({
      method: "GET",
      url: `/api/admin/attempts/${missingId}/grading-details`,
      cookies: { "auth-token": ctx.adminToken },
    });
    // resource_not_found maps to 404 (anti-enumeration; handler's canonical
    // not-found), NOT 403 — a missing resource must not leak existence.
    expect(res.statusCode).toBe(404);
  });

  // ── GET grading-details returns subjective questions + state ──
  it("returns manual-mode questions and their grading state in details", async () => {
    const { attemptId } = await seedAttempt(ctx, {
      questions: [subjectiveQuestion("q-essay-1")],
      title: "Details Exam",
      candidateName: "Details Candidate",
    });
    await seedGradingEntries(
      ctx,
      attemptId,
      [subjectiveQuestion("q-essay-1")],
      [],
    );

    const res = await ctx.app.inject({
      method: "GET",
      url: `/api/admin/attempts/${attemptId}/grading-details`,
      cookies: { "auth-token": ctx.adminToken },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      attemptId,
      examTitle: "Details Exam",
      candidateName: "Details Candidate",
      gradingStatus: "pending_manual",
      questions: [
        {
          questionId: "q-essay-1",
          content: "Subjective q-essay-1",
          maxScore: 10,
          entry: null,
        },
      ],
    });
  });

  it("projects the unbound profile's exam snapshot or source placeholder in details", async () => {
    const withSnapshot = await seedAttempt(ctx, {
      questions: [subjectiveQuestion("q-essay-1")],
      unbound: { source: "provisional", rosterSnapshotName: "临时冻结姓名" },
    });
    const snapshotRes = await ctx.app.inject({
      method: "GET",
      url: `/api/admin/attempts/${withSnapshot.attemptId}/grading-details`,
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(snapshotRes.statusCode, snapshotRes.body).toBe(200);
    expect(snapshotRes.json().candidateName).toBe("临时冻结姓名");

    // The source must be passed through: a fixed "roster" default would
    // render 名册考生 here instead of the provisional placeholder.
    const placeholder = await seedAttempt(ctx, {
      questions: [subjectiveQuestion("q-essay-2")],
      unbound: { source: "provisional" },
    });
    const placeholderRes = await ctx.app.inject({
      method: "GET",
      url: `/api/admin/attempts/${placeholder.attemptId}/grading-details`,
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(placeholderRes.statusCode, placeholderRes.body).toBe(200);
    expect(placeholderRes.json().candidateName).toBe("临时考生");
  });

  // ── POST grade-question saves score + comment ───────────
  it("saves a manual score and comment for a subjective question", async () => {
    const { attemptId } = await seedAttempt(ctx, {
      questions: [subjectiveQuestion("q-a"), subjectiveQuestion("q-b")],
      title: "Grade One",
    });
    await seedGradingEntries(
      ctx,
      attemptId,
      [subjectiveQuestion("q-a"), subjectiveQuestion("q-b")],
      [],
    );

    const res = await ctx.app.inject({
      method: "POST",
      url: `/api/admin/attempts/${attemptId}/grade-question`,
      payload: { questionId: "q-a", score: 7, comment: "good" },
      cookies: { "auth-token": ctx.adminToken },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      attemptId,
      gradingStatus: "pending_manual",
      questionId: "q-a",
      score: 7,
      fullyGraded: false,
    });

    const requestContext = {
      actorId: ctx.admin.id,
      organizationId: ctx.org.id,
      targetOrganizationId: ctx.org.id,
      role: "Admin" as const,
      permissions: [] as import("@exam/domain").Permission[],
      sessionId: "test",
    };
    const entry = await createAttemptGradingEntryRepo(
      ctx.db,
    ).findByAttemptAndQuestion(requestContext, attemptId, "q-a");
    expect(entry).toMatchObject({
      status: "completed_manual",
      earnedScore: 7,
      comment: "good",
      gradingMode: "manual",
    });
  });

  // ── last subjective graded -> fully_graded ──────────────
  it("flips gradingStatus to fully_graded when the last question is graded", async () => {
    const { attemptId } = await seedAttempt(ctx, {
      questions: [subjectiveQuestion("q-only")],
      title: "Single Subjective",
    });
    // Force the attempt to the submitted lifecycle state so the command's
    // submitted→graded terminal transition fires.
    await ctx.db
      .update(schema.examAttempts)
      .set({ status: "submitted" })
      .where(eq(schema.examAttempts.id, attemptId));
    await seedGradingEntries(
      ctx,
      attemptId,
      [subjectiveQuestion("q-only")],
      [],
    );

    const res = await ctx.app.inject({
      method: "POST",
      url: `/api/admin/attempts/${attemptId}/grade-question`,
      payload: { questionId: "q-only", score: 9, comment: "" },
      cookies: { "auth-token": ctx.adminToken },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      gradingStatus: "fully_graded",
      fullyGraded: true,
    });
  });

  // ── explicit zero as the last manual score is a real grade ──
  // INVARIANT: 0 is a legal terminal score. Any truthiness shortcut on score
  // (validation, persistence, or pending-count) would strand the attempt in
  // pending_manual and withhold an after_grading result indefinitely.
  it("closes grading when the last manual score is an explicit zero", async () => {
    const { attemptId } = await seedAttempt(ctx, {
      questions: [subjectiveQuestion("q-zero")],
      title: "Zero Score Terminal",
    });
    await ctx.db
      .update(schema.examAttempts)
      .set({ status: "submitted" })
      .where(eq(schema.examAttempts.id, attemptId));
    await seedGradingEntries(
      ctx,
      attemptId,
      [subjectiveQuestion("q-zero")],
      [],
    );

    const res = await ctx.app.inject({
      method: "POST",
      url: `/api/admin/attempts/${attemptId}/grade-question`,
      payload: { questionId: "q-zero", score: 0, comment: "" },
      cookies: { "auth-token": ctx.adminToken },
    });

    // Validation truthiness (`if (!score)` → 400) is caught here.
    expect(res.statusCode).toBe(200);
    // Closure-skip mutation (zero treated as not-yet-graded) is caught here.
    expect(res.json()).toMatchObject({
      gradingStatus: "fully_graded",
      fullyGraded: true,
    });

    // Persistence falsiness (`score || null`) is caught here.
    const requestContext = {
      actorId: ctx.admin.id,
      organizationId: ctx.org.id,
      targetOrganizationId: ctx.org.id,
      role: "Admin" as const,
      permissions: [] as import("@exam/domain").Permission[],
      sessionId: "test",
    };
    const entry = await createAttemptGradingEntryRepo(
      ctx.db,
    ).findByAttemptAndQuestion(requestContext, attemptId, "q-zero");
    expect(entry).toMatchObject({
      status: "completed_manual",
      earnedScore: 0,
    });
  });

  // ── a completed_manual entry is terminal — no overwrite ──
  it("does not overwrite a completed_manual entry and keeps exactly one row", async () => {
    const { attemptId } = await seedAttempt(ctx, {
      questions: [
        subjectiveQuestion("q-re"),
        subjectiveQuestion("q-other", 10),
      ],
      title: "Re-grade Rejected",
    });
    await seedGradingEntries(
      ctx,
      attemptId,
      [subjectiveQuestion("q-re"), subjectiveQuestion("q-other", 10)],
      [],
    );

    const first = await ctx.app.inject({
      method: "POST",
      url: `/api/admin/attempts/${attemptId}/grade-question`,
      payload: { questionId: "q-re", score: 5, comment: "first" },
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(first.statusCode).toBe(200);

    // Re-grading q-re is rejected (entry already completed_manual).
    const second = await ctx.app.inject({
      method: "POST",
      url: `/api/admin/attempts/${attemptId}/grade-question`,
      payload: { questionId: "q-re", score: 8, comment: "second" },
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(second.statusCode).toBe(409);

    const requestContext = {
      actorId: ctx.admin.id,
      organizationId: ctx.org.id,
      targetOrganizationId: ctx.org.id,
      role: "Admin" as const,
      permissions: [] as import("@exam/domain").Permission[],
      sessionId: "test",
    };
    const entries = await createAttemptGradingEntryRepo(ctx.db).findByAttempt(
      requestContext,
      attemptId,
    );
    // Exactly one entry for q-re, and it keeps the ORIGINAL score (5).
    const qreEntries = entries.filter((e) => e.questionId === "q-re");
    expect(qreEntries).toHaveLength(1);
    expect(qreEntries[0]).toMatchObject({
      status: "completed_manual",
      earnedScore: 5,
      comment: "first",
    });
    // The other pending question is still gradable (multi-manual preserved).
    const qother = entries.find((e) => e.questionId === "q-other");
    expect(qother).toMatchObject({ status: "pending_manual" });
  });

  // ── error contract ──────────────────────────────────────
  it("returns 404 grading an unknown attempt", async () => {
    const res = await ctx.app.inject({
      method: "POST",
      url: `/api/admin/attempts/${crypto.randomUUID()}/grade-question`,
      payload: { questionId: "q-x", score: 1 },
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(res.statusCode).toBe(404);
  });

  // ── missing grading entry fails closed ─────────────────
  it("returns 404 when the grading entry is missing (fail closed, no lazy create)", async () => {
    const { attemptId } = await seedAttempt(ctx, {
      questions: [subjectiveQuestion("q-missing-entry")],
      title: "Missing Entry",
    });
    // Deliberately do NOT seed grading entries — the command must fail closed
    // rather than lazily create an entry or write a legacy row.
    const res = await ctx.app.inject({
      method: "POST",
      url: `/api/admin/attempts/${attemptId}/grade-question`,
      payload: { questionId: "q-missing-entry", score: 5 },
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(res.statusCode).toBe(404);

    // And no grading entry was lazily created.
    const requestContext = {
      actorId: ctx.admin.id,
      organizationId: ctx.org.id,
      targetOrganizationId: ctx.org.id,
      role: "Admin" as const,
      permissions: [] as import("@exam/domain").Permission[],
      sessionId: "test",
    };
    const entry = await createAttemptGradingEntryRepo(
      ctx.db,
    ).findByAttemptAndQuestion(requestContext, attemptId, "q-missing-entry");
    expect(entry).toBeNull();
  });

  // ── an auto_graded attempt is not in the manual-grading lifecycle ──
  it("rejects manual grading on an auto_graded attempt (not pending_manual)", async () => {
    const { attemptId } = await seedAttempt(ctx, {
      questions: [objectiveQuestion("q-obj")],
      title: "Auto Only",
    });
    await seedGradingEntries(
      ctx,
      attemptId,
      [objectiveQuestion("q-obj")],
      [{ questionId: "q-obj", answer: "a", version: 1, savedAt: new Date() }],
    );

    const res = await ctx.app.inject({
      method: "POST",
      url: `/api/admin/attempts/${attemptId}/grade-question`,
      payload: { questionId: "q-obj", score: 5 },
      cookies: { "auth-token": ctx.adminToken },
    });
    // The attempt is submitted + auto_graded, not pending_manual —
    // manual grading is rejected at the lifecycle guard.
    expect(res.statusCode).toBe(409);
  });

  it("returns 400 when score exceeds the question maxScore", async () => {
    const { attemptId } = await seedAttempt(ctx, {
      questions: [subjectiveQuestion("q-sub", 10)],
      title: "Over Max",
    });
    await seedGradingEntries(
      ctx,
      attemptId,
      [subjectiveQuestion("q-sub", 10)],
      [],
    );
    const res = await ctx.app.inject({
      method: "POST",
      url: `/api/admin/attempts/${attemptId}/grade-question`,
      payload: { questionId: "q-sub", score: 11 },
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(res.statusCode).toBe(400);
  });

  // ── audit row grading.score_entered ────────────────────
  it("records a grading.score_entered audit row with full metadata", async () => {
    const { attemptId } = await seedAttempt(ctx, {
      questions: [subjectiveQuestion("q-aud", 10)],
      title: "Audit Exam",
    });
    await seedGradingEntries(
      ctx,
      attemptId,
      [subjectiveQuestion("q-aud", 10)],
      [],
    );
    const res = await ctx.app.inject({
      method: "POST",
      url: `/api/admin/attempts/${attemptId}/grade-question`,
      payload: { questionId: "q-aud", score: 6, comment: "audited" },
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(res.statusCode).toBe(200);

    const requestContext = {
      actorId: ctx.admin.id,
      organizationId: ctx.org.id,
      targetOrganizationId: ctx.org.id,
      role: "Admin" as const,
      permissions: [] as import("@exam/domain").Permission[],
      sessionId: "test",
    };
    const { items } = await createAuditLogRepo(ctx.db).listPaginatedFiltered(
      requestContext,
      1,
      50,
      { action: "grading.score_entered" },
    );
    const mine = items.find((i) => i.auditLog.targetId === attemptId);
    expect(mine).toBeDefined();
    expect(mine).toMatchObject({
      auditLog: {
        action: "grading.score_entered",
        targetType: "attempt",
        targetId: attemptId,
        metadata: {
          questionId: "q-aud",
          score: 6,
          maxScore: 10,
          graderId: ctx.admin.id,
        },
      },
      actorName: ctx.admin.name,
    });
  });

  // ── Privacy: grading audit metadata must not contain candidate answers ──
  it("grading.score_entered audit metadata excludes candidate answer content", async () => {
    const { attemptId } = await seedAttempt(ctx, {
      questions: [subjectiveQuestion("q-priv", 10)],
      answers: [
        {
          questionId: "q-priv",
          answer: "SECRET_CANDIDATE_ANSWER",
          version: 1,
          savedAt: new Date(),
        },
      ],
      title: "Privacy Exam",
    });
    await seedGradingEntries(
      ctx,
      attemptId,
      [subjectiveQuestion("q-priv", 10)],
      [
        {
          questionId: "q-priv",
          answer: "SECRET_CANDIDATE_ANSWER",
          version: 1,
          savedAt: new Date(),
        },
      ],
    );
    await ctx.app.inject({
      method: "POST",
      url: `/api/admin/attempts/${attemptId}/grade-question`,
      payload: { questionId: "q-priv", score: 5, comment: "ok" },
      cookies: { "auth-token": ctx.adminToken },
    });
    const requestContext = {
      actorId: ctx.admin.id,
      organizationId: ctx.org.id,
      targetOrganizationId: ctx.org.id,
      role: "Admin" as const,
      permissions: [] as import("@exam/domain").Permission[],
      sessionId: "test",
    };
    const { items } = await createAuditLogRepo(ctx.db).listPaginatedFiltered(
      requestContext,
      1,
      50,
      { action: "grading.score_entered" },
    );
    const mine = items.find((i) => i.auditLog.targetId === attemptId);
    expect(mine).toBeDefined();
    const serialized = JSON.stringify(mine!.auditLog.metadata);
    expect(serialized).not.toContain("SECRET_CANDIDATE_ANSWER");
    expect(serialized).not.toContain("candidateAnswer");
    expect(serialized).not.toContain("answer");
  });

  // ── audit row grading.finalized ────────────────────────
  it("records a grading.finalized audit when last question is graded", async () => {
    const { attemptId } = await seedAttempt(ctx, {
      questions: [subjectiveQuestion("q-fin", 10)],
      title: "Finalize Exam",
    });
    await ctx.db
      .update(schema.examAttempts)
      .set({ status: "submitted" })
      .where(eq(schema.examAttempts.id, attemptId));
    await seedGradingEntries(
      ctx,
      attemptId,
      [subjectiveQuestion("q-fin", 10)],
      [],
    );
    const res = await ctx.app.inject({
      method: "POST",
      url: `/api/admin/attempts/${attemptId}/grade-question`,
      payload: { questionId: "q-fin", score: 8 },
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.fullyGraded).toBe(true);
    expect(body.gradingStatus).toBe("fully_graded");

    const requestContext = {
      actorId: ctx.admin.id,
      organizationId: ctx.org.id,
      targetOrganizationId: ctx.org.id,
      role: "Admin" as const,
      permissions: [] as import("@exam/domain").Permission[],
      sessionId: "test",
    };
    const { items } = await createAuditLogRepo(ctx.db).listPaginatedFiltered(
      requestContext,
      1,
      50,
      { action: "grading.finalized" },
    );
    const mine = items.find((i) => i.auditLog.targetId === attemptId);
    expect(mine).toBeDefined();
    expect(mine).toMatchObject({
      auditLog: {
        action: "grading.finalized",
        targetType: "attempt",
        targetId: attemptId,
        metadata: {
          gradingStatus: "fully_graded",
          graderId: ctx.admin.id,
        },
      },
      actorName: ctx.admin.name,
    });

    const scoreAudits = await createAuditLogRepo(ctx.db).listPaginatedFiltered(
      requestContext,
      1,
      50,
      {
        action: "grading.score_entered",
        targetId: attemptId,
      },
    );
    const finalizedAudits = await createAuditLogRepo(
      ctx.db,
    ).listPaginatedFiltered(requestContext, 1, 50, {
      action: "grading.finalized",
      targetId: attemptId,
    });
    expect(scoreAudits.total).toBe(1);
    expect(finalizedAudits.total).toBe(1);
  });

  // ── #613 GAP-02: successful grading-details read persists audit ──
  it("records a grading.detail_viewed audit row for a successful authorized details read", async () => {
    const { attemptId, examId } = await seedAttempt(ctx, {
      questions: [subjectiveQuestion("q-view")],
      title: "Detail View Audit Exam",
    });
    await seedGradingEntries(
      ctx,
      attemptId,
      [subjectiveQuestion("q-view")],
      [],
    );

    const res = await ctx.app.inject({
      method: "GET",
      url: `/api/admin/attempts/${attemptId}/grading-details`,
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(res.statusCode).toBe(200);

    // INVARIANT: sensitive-read audit rows are persisted synchronously
    // before the response (recordSensitiveReadAudit), so the row is
    // queryable immediately — no eventual-consistency drain needed.
    const requestContext = {
      actorId: ctx.admin.id,
      organizationId: ctx.org.id,
      targetOrganizationId: ctx.org.id,
      role: "Admin" as const,
      permissions: [] as import("@exam/domain").Permission[],
      sessionId: "test",
    };
    const { items } = await createAuditLogRepo(ctx.db).listPaginatedFiltered(
      requestContext,
      1,
      50,
      { action: "grading.detail_viewed", targetId: attemptId },
    );
    const mine = items.find((i) => i.auditLog.actorId === ctx.admin.id);
    expect(mine).toBeDefined();
    expect(mine).toMatchObject({
      auditLog: {
        action: "grading.detail_viewed",
        targetType: "attempt",
        targetId: attemptId,
        actorId: ctx.admin.id,
        organizationId: ctx.org.id,
        metadata: { examId },
      },
      actorName: ctx.admin.name,
    });
  });

  // ── grading-details surfaces the candidate's answer ────
  it("returns the candidate's answer for a subjective question in details", async () => {
    const { attemptId } = await seedAttempt(ctx, {
      questions: [subjectiveQuestion("q-ans")],
      title: "Candidate Answer Exam",
      answers: [
        {
          questionId: "q-ans",
          answer: "my essay response",
          version: 1,
          savedAt: new Date(),
        } satisfies AnswerRecord,
      ],
    });
    await seedGradingEntries(
      ctx,
      attemptId,
      [subjectiveQuestion("q-ans")],
      [
        {
          questionId: "q-ans",
          answer: "my essay response",
          version: 1,
          savedAt: new Date(),
        },
      ],
    );

    const res = await ctx.app.inject({
      method: "GET",
      url: `/api/admin/attempts/${attemptId}/grading-details`,
      cookies: { "auth-token": ctx.adminToken },
    });

    expect(res.statusCode).toBe(200);
    const questions = res.json().questions as Array<{
      questionId: string;
      candidateAnswer: unknown;
    }>;
    expect(questions[0]!.candidateAnswer).toBe("my essay response");
  });

  // ── full grading reconciles objective + manual total ───
  it("reconciles objective + manual into the attempt total on full grading", async () => {
    const { attemptId } = await seedAttempt(ctx, {
      questions: [
        objectiveQuestion("q-obj", 40),
        subjectiveQuestion("q-sub", 60),
      ],
      answers: [
        {
          questionId: "q-obj",
          answer: "a",
          version: 1,
          savedAt: new Date(),
        } satisfies AnswerRecord,
      ],
      gradingStatus: "pending_manual",
      passingScore: 50,
    });
    await ctx.db
      .update(schema.examAttempts)
      .set({ status: "submitted" })
      .where(eq(schema.examAttempts.id, attemptId));
    await seedGradingEntries(
      ctx,
      attemptId,
      [objectiveQuestion("q-obj", 40), subjectiveQuestion("q-sub", 60)],
      [
        {
          questionId: "q-obj",
          answer: "a",
          version: 1,
          savedAt: new Date(),
        },
      ],
    );

    const res = await ctx.app.inject({
      method: "POST",
      url: `/api/admin/attempts/${attemptId}/grade-question`,
      payload: { questionId: "q-sub", score: 50, comment: "good" },
      cookies: { "auth-token": ctx.adminToken },
    });

    expect(res.statusCode).toBe(200);
    // Objective auto (40) + manual (50) = 90; passed (>= 50).
    expect(res.json()).toMatchObject({
      gradingStatus: "fully_graded",
      fullyGraded: true,
      totalScore: 90,
      passed: true,
    });
  });

  // ── terminal truth is immutable ───────────
  it("rejects manual grading after the attempt reaches graded + fully_graded and preserves terminal truth", async () => {
    const { attemptId } = await seedAttempt(ctx, {
      questions: [subjectiveQuestion("q-re", 60)],
      passingScore: 50,
      title: "Terminal Immutable",
    });
    await seedGradingEntries(
      ctx,
      attemptId,
      [subjectiveQuestion("q-re", 60)],
      [],
    );

    // Reach terminal: single manual question graded 60 → graded + fully_graded.
    const first = await ctx.app.inject({
      method: "POST",
      url: `/api/admin/attempts/${attemptId}/grade-question`,
      payload: { questionId: "q-re", score: 60, comment: "" },
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({
      gradingStatus: "fully_graded",
      totalScore: 60,
      passed: true,
    });

    // Post-terminal re-grade (different value) must be rejected.
    const second = await ctx.app.inject({
      method: "POST",
      url: `/api/admin/attempts/${attemptId}/grade-question`,
      payload: { questionId: "q-re", score: 45, comment: "re-grade" },
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(second.statusCode).toBe(409);

    // Terminal truth persists — score is NOT recomputed to 45.
    const requestContext = {
      actorId: ctx.admin.id,
      organizationId: ctx.org.id,
      targetOrganizationId: ctx.org.id,
      role: "Admin" as const,
      permissions: [] as import("@exam/domain").Permission[],
      sessionId: "test",
    };
    const attempt = await createAttemptRepo(ctx.db).findById(
      requestContext,
      attemptId,
    );
    expect(attempt?.score).toBe(60);
    expect(attempt?.passed).toBe(true);
    expect(attempt?.status).toBe("graded");
    expect(attempt?.gradingStatus).toBe("fully_graded");
    const entry = await createAttemptGradingEntryRepo(
      ctx.db,
    ).findByAttemptAndQuestion(requestContext, attemptId, "q-re");
    expect(entry?.earnedScore).toBe(60);
  });

  // ── multi-manual queue behavior ──────────────────────
  it("returns two queue items for two pending manual questions, then one after grading the first", async () => {
    const { attemptId } = await seedAttempt(ctx, {
      questions: [
        subjectiveQuestion("q-text-1", 30),
        subjectiveQuestion("q-text-2", 30),
      ],
      title: "Multi Manual",
    });
    await seedGradingEntries(
      ctx,
      attemptId,
      [subjectiveQuestion("q-text-1", 30), subjectiveQuestion("q-text-2", 30)],
      [],
    );

    const before = await ctx.app.inject({
      method: "GET",
      url: "/api/admin/grading-queue",
      cookies: { "auth-token": ctx.adminToken },
    });
    const beforeMine = before
      .json()
      .items.find((i: { attemptId: string }) => i.attemptId === attemptId);
    expect(beforeMine).toMatchObject({ pendingQuestionCount: 2 });

    // Grade the first — queue must then show exactly one pending item.
    await ctx.app.inject({
      method: "POST",
      url: `/api/admin/attempts/${attemptId}/grade-question`,
      payload: { questionId: "q-text-1", score: 20 },
      cookies: { "auth-token": ctx.adminToken },
    });

    const after = await ctx.app.inject({
      method: "GET",
      url: "/api/admin/grading-queue",
      cookies: { "auth-token": ctx.adminToken },
    });
    const afterMine = after
      .json()
      .items.find((i: { attemptId: string }) => i.attemptId === attemptId);
    expect(afterMine).toMatchObject({
      pendingQuestionCount: 1,
      gradingStatus: "pending_manual",
    });
  });

  // ── completed_manual immediately leaves the queue ────
  it("removes the attempt from the queue once all manual entries are completed", async () => {
    const { attemptId } = await seedAttempt(ctx, {
      questions: [subjectiveQuestion("q-done")],
      title: "Done Queue",
    });
    await ctx.db
      .update(schema.examAttempts)
      .set({ status: "submitted" })
      .where(eq(schema.examAttempts.id, attemptId));
    await seedGradingEntries(
      ctx,
      attemptId,
      [subjectiveQuestion("q-done")],
      [],
    );

    await ctx.app.inject({
      method: "POST",
      url: `/api/admin/attempts/${attemptId}/grade-question`,
      payload: { questionId: "q-done", score: 8 },
      cookies: { "auth-token": ctx.adminToken },
    });

    const res = await ctx.app.inject({
      method: "GET",
      url: "/api/admin/grading-queue",
      cookies: { "auth-token": ctx.adminToken },
    });
    const mine = res
      .json()
      .items.find((i: { attemptId: string }) => i.attemptId === attemptId);
    expect(mine).toBeUndefined();
  });

  // ── #784 B3 — total is the DISTINCT-attempt workset count ──
  // The dashboard todo card renders this `total` verbatim, so the count unit
  // is pinned here: one attempt holding SEVERAL pending entries must move the
  // total by exactly 1 (an entry-count mutant would move it by 2+), and
  // completing that work moves it back by exactly 1.
  it("total counts DISTINCT attempts, not grading entries (B01 anchor)", async () => {
    const before = await ctx.app.inject({
      method: "GET",
      url: "/api/admin/grading-queue?page=1&pageSize=1",
      cookies: { "auth-token": ctx.adminToken },
    });
    const beforeTotal = before.json().total as number;

    // Attempt A carries TWO pending manual entries; attempt B carries one.
    const multi = await seedAttempt(ctx, {
      questions: [
        subjectiveQuestion("q-multi-1"),
        subjectiveQuestion("q-multi-2"),
      ],
      title: "Multi Entry Total",
    });
    await seedGradingEntries(
      ctx,
      multi.attemptId,
      [subjectiveQuestion("q-multi-1"), subjectiveQuestion("q-multi-2")],
      [],
    );
    const single = await seedAttempt(ctx, {
      questions: [subjectiveQuestion("q-single-1")],
      title: "Single Entry Total",
    });
    await seedGradingEntries(
      ctx,
      single.attemptId,
      [subjectiveQuestion("q-single-1")],
      [],
    );

    const after = await ctx.app.inject({
      method: "GET",
      url: "/api/admin/grading-queue?page=1&pageSize=1",
      cookies: { "auth-token": ctx.adminToken },
    });
    // 3 pending entries, but only 2 distinct attempts.
    expect(after.json().total).toBe(beforeTotal + 2);

    // Completing one attempt's whole workset removes exactly that attempt.
    for (const q of ["q-multi-1", "q-multi-2"]) {
      const graded = await ctx.app.inject({
        method: "POST",
        url: `/api/admin/attempts/${multi.attemptId}/grade-question`,
        payload: { questionId: q, score: 5 },
        cookies: { "auth-token": ctx.adminToken },
      });
      expect(graded.statusCode).toBe(200);
    }
    const settled = await ctx.app.inject({
      method: "GET",
      url: "/api/admin/grading-queue?page=1&pageSize=1",
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(settled.json().total).toBe(beforeTotal + 1);
  });

  // ── mixed exam exposes only text_response work; non-null std answer ok ──
  it("exposes only text_response work in a mixed exam, including a text_response with non-null standardAnswer", async () => {
    const textWithRef: QuestionSnapshot = {
      ...subjectiveQuestion("q-ref", 20),
      standardAnswer: "参考答案：评分要点",
    };
    const { attemptId } = await seedAttempt(ctx, {
      questions: [objectiveQuestion("q-obj", 40), textWithRef],
      title: "Mixed",
    });
    await seedGradingEntries(
      ctx,
      attemptId,
      [objectiveQuestion("q-obj", 40), textWithRef],
      [],
    );

    const res = await ctx.app.inject({
      method: "GET",
      url: "/api/admin/grading-queue",
      cookies: { "auth-token": ctx.adminToken },
    });
    const mine = res
      .json()
      .items.find((i: { attemptId: string }) => i.attemptId === attemptId);
    expect(mine).toMatchObject({ pendingQuestionCount: 1 });
  });

  // ── gradeQuestion updates the SAME grading entry (id stable) ──
  it("resolves the grader display name in grading details (org-scoped batch)", async () => {
    const { attemptId } = await seedAttempt(ctx, {
      questions: [subjectiveQuestion("q-name")],
      title: "Grader Name Exam",
    });
    await seedGradingEntries(
      ctx,
      attemptId,
      [subjectiveQuestion("q-name")],
      [],
    );

    const grade = await ctx.app.inject({
      method: "POST",
      url: `/api/admin/attempts/${attemptId}/grade-question`,
      payload: { questionId: "q-name", score: 6, comment: "ok" },
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(grade.statusCode).toBe(200);

    const res = await ctx.app.inject({
      method: "GET",
      url: `/api/admin/attempts/${attemptId}/grading-details`,
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(res.statusCode).toBe(200);
    const questions = res.json().questions as Array<{
      questionId: string;
      entry: { gradedBy: string; gradedByName: string | null } | null;
    }>;
    const entry = questions.find((q) => q.questionId === "q-name")!.entry!;
    expect(entry.gradedBy).toBe(ctx.admin.id);
    expect(entry.gradedByName).toBe(ctx.admin.name);
  });

  it("returns gradedByName null and keeps the audit id when the grader user is unresolvable", async () => {
    const { attemptId } = await seedAttempt(ctx, {
      questions: [subjectiveQuestion("q-gone")],
      title: "Unresolvable Grader Exam",
    });
    // graded_by carries no users FK (historical actor id), so a
    // completed_manual entry whose grader row no longer resolves is
    // representable; the response must degrade to explicit null, never an
    // empty-name stub.
    const missingGraderId = crypto.randomUUID();
    await ctx.db.insert(schema.attemptGradingEntries).values({
      id: crypto.randomUUID(),
      organizationId: ctx.org.id,
      attemptId,
      questionId: "q-gone",
      gradingMode: "manual",
      status: "completed_manual",
      maxScore: 10,
      earnedScore: 5,
      candidateAnswer: "answer",
      standardAnswer: null,
      correct: null,
      comment: "",
      gradedBy: missingGraderId,
      gradedAt: new Date(),
    });

    const res = await ctx.app.inject({
      method: "GET",
      url: `/api/admin/attempts/${attemptId}/grading-details`,
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(res.statusCode).toBe(200);
    const questions = res.json().questions as Array<{
      questionId: string;
      entry: { gradedBy: string; gradedByName: string | null } | null;
    }>;
    const entry = questions.find((q) => q.questionId === "q-gone")!.entry!;
    expect(entry.gradedByName).toBeNull();
    expect(entry.gradedBy).toBe(missingGraderId);
  });

  it("gradeQuestion updates the SAME grading entry — id stable, status completed_manual", async () => {
    const { attemptId } = await seedAttempt(ctx, {
      questions: [subjectiveQuestion("q-same", 10)],
      title: "Same Entry",
    });
    await seedGradingEntries(
      ctx,
      attemptId,
      [subjectiveQuestion("q-same", 10)],
      [],
    );

    const requestContext = {
      actorId: ctx.admin.id,
      organizationId: ctx.org.id,
      targetOrganizationId: ctx.org.id,
      role: "Admin" as const,
      permissions: [] as import("@exam/domain").Permission[],
      sessionId: "test",
    };
    const before = await createAttemptGradingEntryRepo(
      ctx.db,
    ).findByAttemptAndQuestion(requestContext, attemptId, "q-same");
    expect(before).toMatchObject({
      status: "pending_manual",
      gradingMode: "manual",
      earnedScore: null,
    });

    await ctx.app.inject({
      method: "POST",
      url: `/api/admin/attempts/${attemptId}/grade-question`,
      payload: { questionId: "q-same", score: 7, comment: "first" },
      cookies: { "auth-token": ctx.adminToken },
    });

    const after = await createAttemptGradingEntryRepo(
      ctx.db,
    ).findByAttemptAndQuestion(requestContext, attemptId, "q-same");
    expect(after).toMatchObject({
      id: before!.id,
      status: "completed_manual",
      gradingMode: "manual",
      earnedScore: 7,
      comment: "first",
      gradedBy: ctx.admin.id,
    });
    expect(toDomainEntry(after!)).toMatchObject({ status: "completed_manual" });
  });
});

// ── frozen grading-metadata projection ───────────────
//
// The grader needs frozen standardAnswer + rubric (from QuestionSnapshot),
// not from a live question row. These RED-first tests prove the projection
// exists and is stable across live-question edits, without joining live
// questions or reading draft answers.
describe("grading-details frozen metadata projection", () => {
  let ctxp1: TestContext;

  beforeAll(async () => {
    ctxp1 = await buildTestApp(async (fastify) => {
      await fastify.register(examRoutes, { prefix: "" });
      await fastify.register(attemptRoutes, { prefix: "" });
      await fastify.register(scoreRoutes, { prefix: "" });
    });
  });

  afterAll(async () => {
    await ctxp1.cleanup();
  });

  /**
   * Builds a text_response snapshot with BOTH a frozen reference answer and a
   * frozen rubric — the grader's two missing frozen bases per the rebaseline.
   */
  function textResponseWithRubric(id: string, score = 20): QuestionSnapshot {
    return {
      ...subjectiveQuestion(id, score),
      standardAnswer: `REFERENCE_ANSWER_${id}`,
      rubric: `RUBRIC_${id}\n第二行评分要点`,
    };
  }

  it("projects frozen standardAnswer and rubric from the QuestionSnapshot", async () => {
    const { attemptId } = await seedAttempt(ctxp1, {
      questions: [textResponseWithRubric("q-frozen", 20)],
      title: "Frozen Meta",
    });
    await seedGradingEntries(
      ctxp1,
      attemptId,
      [textResponseWithRubric("q-frozen", 20)],
      [],
    );

    const res = await ctxp1.app.inject({
      method: "GET",
      url: `/api/admin/attempts/${attemptId}/grading-details`,
      cookies: { "auth-token": ctxp1.adminToken },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().questions[0]).toMatchObject({
      questionId: "q-frozen",
      standardAnswer: "REFERENCE_ANSWER_q-frozen",
      rubric: "RUBRIC_q-frozen\n第二行评分要点",
    });
  });

  it("keeps frozen metadata even when the live question row changes", async () => {
    // Seed a real live question row, then mutate it AFTER the attempt's
    // QuestionSnapshot was frozen — the grading detail must keep the frozen
    // values and never reflect the live edit.
    const { attemptId } = await seedAttempt(ctxp1, {
      questions: [textResponseWithRubric("q-stable", 20)],
      title: "Stable Meta",
    });
    await seedGradingEntries(
      ctxp1,
      attemptId,
      [textResponseWithRubric("q-stable", 20)],
      [],
    );

    // Mutate a live questions row that shares the originalQuestionId. The
    // grading-details projection must NOT join live questions, so this change
    // must be invisible to the response.
    await ctxp1.db
      .update(schema.questions)
      .set({
        standardAnswer: "LIVE_EDIT_SHOULD_NOT_LEAK",
        rubric: "LIVE_RUBRIC_EDIT_SHOULD_NOT_LEAK",
      })
      .where(eq(schema.questions.id, "q-stable"));

    const res = await ctxp1.app.inject({
      method: "GET",
      url: `/api/admin/attempts/${attemptId}/grading-details`,
      cookies: { "auth-token": ctxp1.adminToken },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().questions[0]).toMatchObject({
      questionId: "q-stable",
      standardAnswer: "REFERENCE_ANSWER_q-stable",
      rubric: "RUBRIC_q-stable\n第二行评分要点",
    });
    const serialized = JSON.stringify(res.json().questions[0]);
    expect(serialized).not.toContain("LIVE_EDIT_SHOULD_NOT_LEAK");
    expect(serialized).not.toContain("LIVE_RUBRIC_EDIT_SHOULD_NOT_LEAK");
  });

  it("projects null standardAnswer/rubric for a text_response without them", async () => {
    const { attemptId } = await seedAttempt(ctxp1, {
      questions: [subjectiveQuestion("q-null", 10)],
      title: "Null Meta",
    });
    await seedGradingEntries(
      ctxp1,
      attemptId,
      [subjectiveQuestion("q-null", 10)],
      [],
    );

    const res = await ctxp1.app.inject({
      method: "GET",
      url: `/api/admin/attempts/${attemptId}/grading-details`,
      cookies: { "auth-token": ctxp1.adminToken },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().questions[0]).toMatchObject({
      questionId: "q-null",
      standardAnswer: null,
      rubric: null,
    });
  });

  it("renders a multiline candidate answer and rubric as frozen plain text", async () => {
    const multilineAnswer = "第一段答案\n第二段答案\n<script>x</script>";
    const { attemptId } = await seedAttempt(ctxp1, {
      questions: [textResponseWithRubric("q-multi", 20)],
      title: "Multiline",
      answers: [
        {
          questionId: "q-multi",
          answer: multilineAnswer,
          version: 1,
          savedAt: new Date(),
        } satisfies AnswerRecord,
      ],
    });
    await seedGradingEntries(
      ctxp1,
      attemptId,
      [textResponseWithRubric("q-multi", 20)],
      [
        {
          questionId: "q-multi",
          answer: multilineAnswer,
          version: 1,
          savedAt: new Date(),
        },
      ],
    );

    const res = await ctxp1.app.inject({
      method: "GET",
      url: `/api/admin/attempts/${attemptId}/grading-details`,
      cookies: { "auth-token": ctxp1.adminToken },
    });

    expect(res.statusCode).toBe(200);
    const q = res.json().questions[0];
    expect(q.candidateAnswer).toBe(multilineAnswer);
    expect(q.rubric).toBe("RUBRIC_q-multi\n第二行评分要点");
  });
});

// Note: the tests below were appended; the preceding "});" closed the
// describe block, so we re-open a sibling describe for the strict
// boundary tests to keep them grouped.
describe("grading queue — strict manual-work completion boundary", () => {
  let strictCtx: TestContext;

  beforeAll(async () => {
    strictCtx = await buildTestApp(async (fastify) => {
      await fastify.register(examRoutes, { prefix: "" });
      await fastify.register(attemptRoutes, { prefix: "" });
      await fastify.register(scoreRoutes, { prefix: "" });
    });
  });

  afterAll(async () => {
    await strictCtx.cleanup();
  });

  async function readEntry(attemptId: string, questionId: string) {
    const requestContext = {
      actorId: strictCtx.admin.id,
      organizationId: strictCtx.org.id,
      targetOrganizationId: strictCtx.org.id,
      role: "Admin" as const,
      permissions: [] as import("@exam/domain").Permission[],
      sessionId: "test",
    };
    return createAttemptGradingEntryRepo(strictCtx.db).findByAttemptAndQuestion(
      requestContext,
      attemptId,
      questionId,
    );
  }

  it("rejects same-value re-grade of a completed_manual entry before terminal completion", async () => {
    const { attemptId } = await seedAttempt(strictCtx, {
      questions: [subjectiveQuestion("q1", 60), subjectiveQuestion("q2", 40)],
      title: "Pre-Terminal Same",
    });
    await seedGradingEntries(
      strictCtx,
      attemptId,
      [subjectiveQuestion("q1", 60), subjectiveQuestion("q2", 40)],
      [],
    );

    const first = await strictCtx.app.inject({
      method: "POST",
      url: `/api/admin/attempts/${attemptId}/grade-question`,
      payload: { questionId: "q1", score: 30 },
      cookies: { "auth-token": strictCtx.adminToken },
    });
    expect(first.statusCode).toBe(200);

    const retry = await strictCtx.app.inject({
      method: "POST",
      url: `/api/admin/attempts/${attemptId}/grade-question`,
      payload: { questionId: "q1", score: 30 },
      cookies: { "auth-token": strictCtx.adminToken },
    });
    expect(retry.statusCode).toBe(409);

    const entry = await readEntry(attemptId, "q1");
    expect(entry).toMatchObject({
      status: "completed_manual",
      earnedScore: 30,
    });
  });

  it("rejects different-value re-grade of a completed_manual entry before terminal completion", async () => {
    const { attemptId } = await seedAttempt(strictCtx, {
      questions: [subjectiveQuestion("q1", 60), subjectiveQuestion("q2", 40)],
      title: "Pre-Terminal Diff",
    });
    await seedGradingEntries(
      strictCtx,
      attemptId,
      [subjectiveQuestion("q1", 60), subjectiveQuestion("q2", 40)],
      [],
    );

    await strictCtx.app.inject({
      method: "POST",
      url: `/api/admin/attempts/${attemptId}/grade-question`,
      payload: { questionId: "q1", score: 30 },
      cookies: { "auth-token": strictCtx.adminToken },
    });

    const revise = await strictCtx.app.inject({
      method: "POST",
      url: `/api/admin/attempts/${attemptId}/grade-question`,
      payload: { questionId: "q1", score: 50 },
      cookies: { "auth-token": strictCtx.adminToken },
    });
    expect(revise.statusCode).toBe(409);

    const entry = await readEntry(attemptId, "q1");
    expect(entry).toMatchObject({
      status: "completed_manual",
      earnedScore: 30,
      comment: "",
    });
  });

  it("rejects post-terminal re-grade (same value) and preserves terminal state", async () => {
    const { attemptId } = await seedAttempt(strictCtx, {
      questions: [subjectiveQuestion("q1", 60)],
      passingScore: 50,
      title: "Post-Terminal Same",
    });
    await strictCtx.db
      .update(schema.examAttempts)
      .set({ status: "submitted" })
      .where(eq(schema.examAttempts.id, attemptId));
    await seedGradingEntries(
      strictCtx,
      attemptId,
      [subjectiveQuestion("q1", 60)],
      [],
    );

    const first = await strictCtx.app.inject({
      method: "POST",
      url: `/api/admin/attempts/${attemptId}/grade-question`,
      payload: { questionId: "q1", score: 60 },
      cookies: { "auth-token": strictCtx.adminToken },
    });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({
      gradingStatus: "fully_graded",
      fullyGraded: true,
      totalScore: 60,
      passed: true,
    });

    const reqCtx = {
      actorId: strictCtx.admin.id,
      organizationId: strictCtx.org.id,
      targetOrganizationId: strictCtx.org.id,
      role: "Admin" as const,
      permissions: [] as import("@exam/domain").Permission[],
      sessionId: "test",
    };
    const preAttempt = await createAttemptRepo(strictCtx.db).findById(
      reqCtx,
      attemptId,
    );
    const retry = await strictCtx.app.inject({
      method: "POST",
      url: `/api/admin/attempts/${attemptId}/grade-question`,
      payload: { questionId: "q1", score: 60 },
      cookies: { "auth-token": strictCtx.adminToken },
    });
    expect(retry.statusCode).toBe(409);

    const postAttempt = await createAttemptRepo(strictCtx.db).findById(
      reqCtx,
      attemptId,
    );
    expect(postAttempt?.score).toBe(preAttempt?.score);
    expect(postAttempt?.passed).toBe(preAttempt?.passed);
    expect(postAttempt?.gradingResult).toEqual(preAttempt?.gradingResult);
    expect(postAttempt?.status).toBe("graded");
    expect(postAttempt?.gradingStatus).toBe("fully_graded");
    const entry = await readEntry(attemptId, "q1");
    expect(entry?.earnedScore).toBe(60);
  });

  it("rejects post-terminal score revision (different value) and preserves terminal state", async () => {
    const { attemptId } = await seedAttempt(strictCtx, {
      questions: [subjectiveQuestion("q1", 60)],
      passingScore: 50,
      title: "Post-Terminal Diff",
    });
    await strictCtx.db
      .update(schema.examAttempts)
      .set({ status: "submitted" })
      .where(eq(schema.examAttempts.id, attemptId));
    await seedGradingEntries(
      strictCtx,
      attemptId,
      [subjectiveQuestion("q1", 60)],
      [],
    );

    await strictCtx.app.inject({
      method: "POST",
      url: `/api/admin/attempts/${attemptId}/grade-question`,
      payload: { questionId: "q1", score: 60 },
      cookies: { "auth-token": strictCtx.adminToken },
    });

    const revise = await strictCtx.app.inject({
      method: "POST",
      url: `/api/admin/attempts/${attemptId}/grade-question`,
      payload: { questionId: "q1", score: 45 },
      cookies: { "auth-token": strictCtx.adminToken },
    });
    expect(revise.statusCode).toBe(409);

    const entry = await readEntry(attemptId, "q1");
    expect(entry?.earnedScore).toBe(60);
    const reqCtx = {
      actorId: strictCtx.admin.id,
      organizationId: strictCtx.org.id,
      targetOrganizationId: strictCtx.org.id,
      role: "Admin" as const,
      permissions: [] as import("@exam/domain").Permission[],
      sessionId: "test",
    };
    const attempt = await createAttemptRepo(strictCtx.db).findById(
      reqCtx,
      attemptId,
    );
    expect(attempt?.score).toBe(60);
    expect(attempt?.passed).toBe(true);
    expect(attempt?.status).toBe("graded");
    expect(attempt?.gradingStatus).toBe("fully_graded");
  });
});
