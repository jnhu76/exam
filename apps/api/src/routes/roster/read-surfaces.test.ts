import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import { and, eq } from "drizzle-orm";
import { schema } from "@exam/db/schema/pg";
import type { QuestionSnapshot } from "@exam/domain";
import { CANDIDATE_DISPLAY_PLACEHOLDER } from "@exam/domain";
import type { TestContext } from "../testHelpers.js";
import { buildTestApp, exportResultsCsvAsAdmin } from "../testHelpers.js";
import examRoutes from "../exam.js";
import attemptRoutes from "../attempts.js";
import scoreRoutes from "../scores.js";
import proctorMonitoringRoutes from "../proctorMonitoring.js";
import { exportRoutes } from "../export.js";
import { registerAdminIncidentRoutes } from "../incidents.admin.js";

/**
 * S2 read-surface characterization (ADR-030 D6 / D7 step 3 / N-08).
 *
 * Every read surface that joins `candidate_profiles → users` must accept an
 * unbound (account-less) roster profile without 503 and without silently
 * dropping the row: score list/export, manual-grading queue + details,
 * proctor attempts, the default admin candidate list, and the three Recovery
 * surfaces. Account-only rows keep byte-identical projections.
 *
 * The institution boundary is unchanged: the cross-org exclusion tests live
 * in `packages/db/src/repository/crossOrgJoinReads.test.ts` and still pass —
 * a BOUND profile whose same-org user does not resolve is dropped/failed
 * closed exactly as before; only `user_id IS NULL` is treated as an expected
 * unbound identity with the ADR-030 D6 explicit placeholder.
 */

const plugin: FastifyPluginAsync = async (fastify) => {
  await fastify.register(examRoutes, { prefix: "" });
  await fastify.register(attemptRoutes, { prefix: "" });
  await fastify.register(scoreRoutes, { prefix: "" });
  await fastify.register(proctorMonitoringRoutes, { prefix: "" });
  await fastify.register(exportRoutes, { prefix: "" });
  await fastify.register(registerAdminIncidentRoutes);
};

type Db = TestContext["db"];

const NOW = new Date();
const PAST = new Date(Date.now() - 3_600_000);
const FUTURE = new Date(Date.now() + 86_400_000);

function controlFlags() {
  return {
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
    showResultImmediately: true,
  };
}

async function insertCourse(
  db: Db,
  organizationId: string,
  name: string,
): Promise<string> {
  const id = randomUUID();
  await db.insert(schema.courses).values({
    id,
    organizationId,
    name,
    code: `S2-${id}`,
    description: "",
    createdAt: NOW,
    updatedAt: NOW,
  });
  return id;
}

async function insertExam(
  db: Db,
  arg: {
    organizationId: string;
    courseId: string;
    title: string;
    closeAt?: Date;
  },
): Promise<string> {
  const id = randomUUID();
  await db.insert(schema.exams).values({
    id,
    organizationId: arg.organizationId,
    title: arg.title,
    description: "",
    courseId: arg.courseId,
    status: "open",
    timingMode: "timed_window",
    durationMinutes: 60,
    openAt: new Date(NOW.getTime() - 86_400_000),
    closeAt: arg.closeAt ?? FUTURE,
    passingScore: 60,
    totalScore: 100,
    questionSelectionMode: "manual",
    questionIds: [],
    questionSnapshot: [],
    controlFlags: controlFlags(),
    retakePolicy: "unlimited",
    scoreStrategy: "highest",
    maxAttempts: 3,
    resultPublicationMode: "immediate",
    createdAt: NOW,
    updatedAt: NOW,
  });
  return id;
}

async function insertAccountUser(
  db: Db,
  organizationId: string,
  name: string,
): Promise<string> {
  const id = randomUUID();
  await db.insert(schema.users).values({
    id,
    organizationId,
    username: `s2-user-${id}`,
    passwordHash: "hash",
    name,
    role: "Candidate",
    isActive: true,
    createdAt: NOW,
    updatedAt: NOW,
  });
  return id;
}

async function insertProfile(
  db: Db,
  arg: {
    organizationId: string;
    userId: string | null;
    fields?: Record<string, unknown>;
    source?: "account" | "roster" | "provisional" | "federated";
    id?: string;
  },
): Promise<string> {
  const id = arg.id ?? randomUUID();
  await db.insert(schema.candidateProfiles).values({
    id,
    organizationId: arg.organizationId,
    userId: arg.userId,
    fields: arg.fields ?? {},
    source: arg.source ?? (arg.userId === null ? "roster" : "account"),
    createdAt: NOW,
    updatedAt: NOW,
  });
  return id;
}

async function insertRosterEntry(
  db: Db,
  arg: {
    organizationId: string;
    examId: string;
    candidateProfileId: string;
    registrationKey: string;
    snapshotName: string;
  },
): Promise<string> {
  const id = randomUUID();
  await db.insert(schema.examRosterEntries).values({
    id,
    organizationId: arg.organizationId,
    examId: arg.examId,
    registrationKey: arg.registrationKey,
    snapshot: { name: arg.snapshotName },
    candidateProfileId: arg.candidateProfileId,
    status: "claimed",
    revokedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
  });
  return id;
}

async function insertEnrollment(
  db: Db,
  arg: {
    organizationId: string;
    examId: string;
    candidateId: string;
    status?: "assigned" | "started" | "completed";
    finalAttemptId?: string | null;
    finalScore?: number | null;
    finalPassed?: boolean | null;
  },
): Promise<string> {
  const id = randomUUID();
  await db.insert(schema.examEnrollments).values({
    id,
    organizationId: arg.organizationId,
    examId: arg.examId,
    candidateId: arg.candidateId,
    status: arg.status ?? "started",
    attemptCount: 1,
    finalAttemptId: arg.finalAttemptId ?? null,
    finalScore: arg.finalScore ?? null,
    finalPassed: arg.finalPassed ?? null,
    createdAt: NOW,
    updatedAt: NOW,
  });
  return id;
}

async function insertAttempt(
  db: Db,
  arg: {
    organizationId: string;
    examId: string;
    enrollmentId: string;
    candidateId: string;
    status?: "in_progress" | "submitted" | "graded";
    score?: number | null;
    passed?: boolean | null;
    questionSnapshot?: QuestionSnapshot[];
  },
): Promise<string> {
  const id = randomUUID();
  const graded = arg.status === "graded";
  await db.insert(schema.examAttempts).values({
    id,
    organizationId: arg.organizationId,
    examId: arg.examId,
    enrollmentId: arg.enrollmentId,
    candidateId: arg.candidateId,
    attemptNo: 1,
    status: arg.status ?? "in_progress",
    questionSnapshot: arg.questionSnapshot ?? [],
    answers: [],
    gradingResult: graded ? [] : null,
    score: arg.score ?? null,
    passed: arg.passed ?? null,
    startedAt: NOW,
    deadlineAt: FUTURE,
    submittedAt: graded ? NOW : null,
    gradedAt: graded ? NOW : null,
    lastActivityAt: NOW,
    gradingStatus: graded ? "auto_graded" : null,
    createdAt: NOW,
    updatedAt: NOW,
  });
  return id;
}

async function insertGradingEntry(
  db: Db,
  arg: {
    organizationId: string;
    attemptId: string;
    questionId: string;
  },
): Promise<void> {
  await db.insert(schema.attemptGradingEntries).values({
    id: randomUUID(),
    organizationId: arg.organizationId,
    attemptId: arg.attemptId,
    questionId: arg.questionId,
    gradingMode: "manual",
    status: "pending_manual",
    maxScore: 10,
    comment: "",
    createdAt: NOW,
    updatedAt: NOW,
  });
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

describe("S2 read surfaces accept unbound candidates", () => {
  let ctx: TestContext;
  let courseId: string;

  beforeAll(async () => {
    ctx = await buildTestApp(plugin);
    courseId = await insertCourse(ctx.db, ctx.org.id, "S2 Read Course");
    // One unique identity field so the score CSV projects live candidate
    // fields (EXSEM-015) and the PATCH validator has its configured shape.
    await ctx.db.insert(schema.candidateFields).values({
      id: randomUUID(),
      organizationId: ctx.org.id,
      name: "studentNo",
      label: "学号",
      fieldType: "text",
      required: true,
      unique: true,
      sortOrder: 0,
      createdAt: NOW,
    });
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  // ── Score list + export ─────────────────────────────────────────────
  it("score list/export include an unbound graded candidate and stay consistent with stats", async () => {
    const db = ctx.db;
    const orgId = ctx.org.id;
    const examId = await insertExam(db, {
      organizationId: orgId,
      courseId,
      title: "S2 scores mixed",
      closeAt: PAST,
    });
    const boundUser = await insertAccountUser(db, orgId, "S2 Bound Scorer");
    const boundProfile = await insertProfile(db, {
      organizationId: orgId,
      userId: boundUser,
    });
    const unboundProfile = await insertProfile(db, {
      organizationId: orgId,
      userId: null,
      fields: { studentNo: "S2-UNBOUND-SCORE" },
    });
    const boundEnrollment = await insertEnrollment(db, {
      organizationId: orgId,
      examId,
      candidateId: boundProfile,
      status: "completed",
    });
    const boundAttempt = await insertAttempt(db, {
      organizationId: orgId,
      examId,
      enrollmentId: boundEnrollment,
      candidateId: boundProfile,
      status: "graded",
      score: 80,
      passed: true,
    });
    const unboundEnrollment = await insertEnrollment(db, {
      organizationId: orgId,
      examId,
      candidateId: unboundProfile,
      status: "completed",
    });
    const unboundAttempt = await insertAttempt(db, {
      organizationId: orgId,
      examId,
      enrollmentId: unboundEnrollment,
      candidateId: unboundProfile,
      status: "graded",
      score: 90,
      passed: true,
    });

    const list = await ctx.app.inject({
      method: "GET",
      url: `/api/exams/${examId}/scores?pageSize=100`,
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(list.statusCode).toBe(200);
    const body = list.json();
    expect(body.total).toBe(2);
    expect(body.items).toHaveLength(2);
    expect(body.stats.totalGraded).toBe(2);
    const unboundItem = body.items.find(
      (item: { candidateId: string }) => item.candidateId === unboundProfile,
    );
    expect(unboundItem).toMatchObject({
      attemptId: unboundAttempt,
      candidateName: "名册考生",
      candidateFields: { studentNo: "S2-UNBOUND-SCORE" },
      score: 90,
      passed: true,
    });
    const boundItem = body.items.find(
      (item: { candidateId: string }) => item.candidateId === boundProfile,
    );
    expect(boundItem).toMatchObject({
      attemptId: boundAttempt,
      candidateName: "S2 Bound Scorer",
    });

    // Null-safe candidateName sorting stays a total order.
    const sorted = await ctx.app.inject({
      method: "GET",
      url: `/api/exams/${examId}/scores?pageSize=100&sortBy=candidateName&sortOrder=asc`,
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(sorted.statusCode).toBe(200);
    expect(sorted.json().items).toHaveLength(2);

    const { body: exportedCsv } = await exportResultsCsvAsAdmin(
      ctx.app,
      ctx.adminToken,
      examId,
    );
    const csv = exportedCsv.replace(/^\uFEFF/, "");
    const lines = csv.split("\n").filter((line: string) => line.length > 0);
    expect(lines).toHaveLength(3); // header + 2 delivery rows
    expect(csv).toContain("S2 Bound Scorer");
    expect(csv).toContain("S2-UNBOUND-SCORE");
  });

  it("score list/export keep the account-only projection unchanged", async () => {
    const db = ctx.db;
    const orgId = ctx.org.id;
    const examId = await insertExam(db, {
      organizationId: orgId,
      courseId,
      title: "S2 scores account only",
      closeAt: PAST,
    });
    const userId = await insertAccountUser(db, orgId, "S2 Solo Scorer");
    const profileId = await insertProfile(db, {
      organizationId: orgId,
      userId,
      fields: { studentNo: "S2-ACCOUNT-ONLY" },
    });
    const enrollmentId = await insertEnrollment(db, {
      organizationId: orgId,
      examId,
      candidateId: profileId,
      status: "completed",
    });
    await insertAttempt(db, {
      organizationId: orgId,
      examId,
      enrollmentId,
      candidateId: profileId,
      status: "graded",
      score: 70,
      passed: true,
    });

    const list = await ctx.app.inject({
      method: "GET",
      url: `/api/exams/${examId}/scores?pageSize=100`,
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toMatchObject({
      total: 1,
      stats: { totalGraded: 1 },
    });
    expect(list.json().items[0]).toMatchObject({
      candidateName: "S2 Solo Scorer",
      candidateFields: { studentNo: "S2-ACCOUNT-ONLY" },
      score: 70,
    });

    const { body: exportedCsv } = await exportResultsCsvAsAdmin(
      ctx.app,
      ctx.adminToken,
      examId,
    );
    const lines = exportedCsv
      .replace(/^\uFEFF/, "")
      .split("\n")
      .filter((line: string) => line.length > 0);
    expect(lines).toHaveLength(2);
    expect(exportedCsv).toContain("S2 Solo Scorer");
  });

  // ── Manual grading queue + details ──────────────────────────────────
  it("grading queue/details include an unbound pending-manual attempt", async () => {
    const db = ctx.db;
    const orgId = ctx.org.id;
    const examId = await insertExam(db, {
      organizationId: orgId,
      courseId,
      title: "S2 grading mixed",
    });
    const boundUser = await insertAccountUser(db, orgId, "S2 Bound Grader");
    const boundProfile = await insertProfile(db, {
      organizationId: orgId,
      userId: boundUser,
    });
    const unboundProfile = await insertProfile(db, {
      organizationId: orgId,
      userId: null,
      fields: { studentNo: "S2-UNBOUND-GRADE" },
    });
    const questionId = randomUUID();
    const boundEnrollment = await insertEnrollment(db, {
      organizationId: orgId,
      examId,
      candidateId: boundProfile,
    });
    const boundAttempt = await insertAttempt(db, {
      organizationId: orgId,
      examId,
      enrollmentId: boundEnrollment,
      candidateId: boundProfile,
      status: "in_progress",
      questionSnapshot: [manualSnapshot(questionId)],
    });
    await insertGradingEntry(db, {
      organizationId: orgId,
      attemptId: boundAttempt,
      questionId,
    });
    const unboundEnrollment = await insertEnrollment(db, {
      organizationId: orgId,
      examId,
      candidateId: unboundProfile,
    });
    const unboundAttempt = await insertAttempt(db, {
      organizationId: orgId,
      examId,
      enrollmentId: unboundEnrollment,
      candidateId: unboundProfile,
      status: "in_progress",
      questionSnapshot: [manualSnapshot(questionId)],
    });
    await insertGradingEntry(db, {
      organizationId: orgId,
      attemptId: unboundAttempt,
      questionId,
    });

    const queue = await ctx.app.inject({
      method: "GET",
      url: `/api/admin/grading-queue?examId=${examId}&pageSize=100`,
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(queue.statusCode).toBe(200);
    expect(queue.json().total).toBe(2);
    expect(queue.json().items).toHaveLength(2);
    const unboundItem = queue
      .json()
      .items.find(
        (item: { attemptId: string }) => item.attemptId === unboundAttempt,
      );
    expect(unboundItem).toMatchObject({
      candidateId: unboundProfile,
      candidateName: "名册考生",
      pendingQuestionCount: 1,
    });

    const details = await ctx.app.inject({
      method: "GET",
      url: `/api/admin/attempts/${unboundAttempt}/grading-details`,
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(details.statusCode).toBe(200);
    expect(details.json()).toMatchObject({
      attemptId: unboundAttempt,
      candidateId: unboundProfile,
      candidateName: "名册考生",
    });
    expect(details.json().questions).toHaveLength(1);
  });

  it("grading queue keeps the account-only projection unchanged", async () => {
    const db = ctx.db;
    const orgId = ctx.org.id;
    const examId = await insertExam(db, {
      organizationId: orgId,
      courseId,
      title: "S2 grading account only",
    });
    const userId = await insertAccountUser(db, orgId, "S2 Solo Grader");
    const profileId = await insertProfile(db, {
      organizationId: orgId,
      userId,
    });
    const questionId = randomUUID();
    const enrollmentId = await insertEnrollment(db, {
      organizationId: orgId,
      examId,
      candidateId: profileId,
    });
    const attemptId = await insertAttempt(db, {
      organizationId: orgId,
      examId,
      enrollmentId,
      candidateId: profileId,
      status: "in_progress",
      questionSnapshot: [manualSnapshot(questionId)],
    });
    await insertGradingEntry(db, {
      organizationId: orgId,
      attemptId,
      questionId,
    });

    const queue = await ctx.app.inject({
      method: "GET",
      url: `/api/admin/grading-queue?examId=${examId}&pageSize=100`,
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(queue.statusCode).toBe(200);
    expect(queue.json()).toMatchObject({ total: 1 });
    expect(queue.json().items[0]).toMatchObject({
      attemptId,
      candidateName: "S2 Solo Grader",
    });
  });

  // ── Proctor attempts ────────────────────────────────────────────────
  it("proctor attempt list includes an unbound active attempt", async () => {
    const db = ctx.db;
    const orgId = ctx.org.id;
    const examId = await insertExam(db, {
      organizationId: orgId,
      courseId,
      title: "S2 proctor mixed",
    });
    const boundUser = await insertAccountUser(db, orgId, "S2 Bound Proctor");
    const boundProfile = await insertProfile(db, {
      organizationId: orgId,
      userId: boundUser,
    });
    const unboundProfile = await insertProfile(db, {
      organizationId: orgId,
      userId: null,
      fields: { studentNo: "S2-UNBOUND-PROCTOR" },
    });
    const boundEnrollment = await insertEnrollment(db, {
      organizationId: orgId,
      examId,
      candidateId: boundProfile,
    });
    await insertAttempt(db, {
      organizationId: orgId,
      examId,
      enrollmentId: boundEnrollment,
      candidateId: boundProfile,
    });
    const unboundEnrollment = await insertEnrollment(db, {
      organizationId: orgId,
      examId,
      candidateId: unboundProfile,
    });
    await insertAttempt(db, {
      organizationId: orgId,
      examId,
      enrollmentId: unboundEnrollment,
      candidateId: unboundProfile,
    });

    const response = await ctx.app.inject({
      method: "GET",
      url: `/api/admin/exams/${examId}/proctor/attempts`,
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().total).toBe(2);
    const unboundItem = response
      .json()
      .items.find(
        (item: { candidateId: string }) => item.candidateId === unboundProfile,
      );
    expect(unboundItem).toMatchObject({ candidateName: "名册考生" });
  });

  // ── Own-scope fail-closed (null owner) ──────────────────────────────
  it("an authenticated candidate cannot reach an unbound attempt via own-scope surfaces", async () => {
    const db = ctx.db;
    const orgId = ctx.org.id;
    const examId = await insertExam(db, {
      organizationId: orgId,
      courseId,
      title: "S2 own scope mixed",
    });
    // Control: the seeded candidate owns a bound profile + graded attempt.
    const ownProfile = await insertProfile(db, {
      organizationId: orgId,
      userId: ctx.candidate.id,
    });
    const ownEnrollment = await insertEnrollment(db, {
      organizationId: orgId,
      examId,
      candidateId: ownProfile,
      status: "completed",
    });
    const ownAttempt = await insertAttempt(db, {
      organizationId: orgId,
      examId,
      enrollmentId: ownEnrollment,
      candidateId: ownProfile,
      status: "graded",
      score: 75,
      passed: true,
    });
    // Untrusted: an unbound profile's graded attempt.
    const unboundProfile = await insertProfile(db, {
      organizationId: orgId,
      userId: null,
    });
    const unboundEnrollment = await insertEnrollment(db, {
      organizationId: orgId,
      examId,
      candidateId: unboundProfile,
      status: "completed",
    });
    const unboundAttempt = await insertAttempt(db, {
      organizationId: orgId,
      examId,
      enrollmentId: unboundEnrollment,
      candidateId: unboundProfile,
      status: "graded",
      score: 95,
      passed: true,
    });

    const own = await ctx.app.inject({
      method: "GET",
      url: `/api/scores/attempts/${ownAttempt}`,
      cookies: { "auth-token": ctx.candidateToken },
    });
    expect(own.statusCode).toBe(200);

    const scoreProbe = await ctx.app.inject({
      method: "GET",
      url: `/api/scores/attempts/${unboundAttempt}`,
      cookies: { "auth-token": ctx.candidateToken },
    });
    expect(scoreProbe.statusCode).toBe(404);

    const attemptProbe = await ctx.app.inject({
      method: "GET",
      url: `/api/attempts/${unboundAttempt}`,
      cookies: { "auth-token": ctx.candidateToken },
    });
    expect(attemptProbe.statusCode).toBe(404);
  });

  // ── Recovery surfaces ───────────────────────────────────────────────
  it("recovery queue/aggregate/attempt-context accept unbound candidates with the placeholder", async () => {
    const db = ctx.db;
    const orgId = ctx.org.id;
    const examId = await insertExam(db, {
      organizationId: orgId,
      courseId,
      title: "S2 recovery mixed",
    });
    const boundUser = await insertAccountUser(db, orgId, "S2 Recovery Bound");
    const boundProfile = await insertProfile(db, {
      organizationId: orgId,
      userId: boundUser,
    });
    const unboundProfile = await insertProfile(db, {
      organizationId: orgId,
      userId: null,
      fields: { studentNo: "S2-RECOVERY-UNBOUND" },
    });
    const snapshotProfile = await insertProfile(db, {
      organizationId: orgId,
      userId: null,
      fields: { studentNo: "S2-RECOVERY-SNAPSHOT" },
    });
    const ambiguousProfile = await insertProfile(db, {
      organizationId: orgId,
      userId: null,
      fields: { studentNo: "S2-RECOVERY-AMBIGUOUS" },
    });
    await insertRosterEntry(db, {
      organizationId: orgId,
      examId,
      candidateProfileId: snapshotProfile,
      registrationKey: `S2-SNAPSHOT-${snapshotProfile}`,
      snapshotName: "S2 冻结名册快照",
    });
    await insertRosterEntry(db, {
      organizationId: orgId,
      examId,
      candidateProfileId: ambiguousProfile,
      registrationKey: `S2-AMBIGUOUS-A-${ambiguousProfile}`,
      snapshotName: "S2 歧义快照甲",
    });
    await insertRosterEntry(db, {
      organizationId: orgId,
      examId,
      candidateProfileId: ambiguousProfile,
      registrationKey: `S2-AMBIGUOUS-B-${ambiguousProfile}`,
      snapshotName: "S2 歧义快照乙",
    });
    const boundEnrollment = await insertEnrollment(db, {
      organizationId: orgId,
      examId,
      candidateId: boundProfile,
    });
    const boundAttempt = await insertAttempt(db, {
      organizationId: orgId,
      examId,
      enrollmentId: boundEnrollment,
      candidateId: boundProfile,
    });
    const unboundEnrollment = await insertEnrollment(db, {
      organizationId: orgId,
      examId,
      candidateId: unboundProfile,
    });
    const unboundAttempt = await insertAttempt(db, {
      organizationId: orgId,
      examId,
      enrollmentId: unboundEnrollment,
      candidateId: unboundProfile,
    });
    const snapshotEnrollment = await insertEnrollment(db, {
      organizationId: orgId,
      examId,
      candidateId: snapshotProfile,
    });
    const snapshotAttempt = await insertAttempt(db, {
      organizationId: orgId,
      examId,
      enrollmentId: snapshotEnrollment,
      candidateId: snapshotProfile,
    });
    const ambiguousEnrollment = await insertEnrollment(db, {
      organizationId: orgId,
      examId,
      candidateId: ambiguousProfile,
    });
    const ambiguousAttempt = await insertAttempt(db, {
      organizationId: orgId,
      examId,
      enrollmentId: ambiguousEnrollment,
      candidateId: ambiguousProfile,
    });

    async function insertIncident(
      attemptId: string,
      candidateId: string,
    ): Promise<string> {
      const id = randomUUID();
      await db.insert(schema.examIncidents).values({
        id,
        organizationId: orgId,
        examId,
        attemptId,
        candidateId,
        type: "network_interruption",
        severity: "major",
        status: "open",
        occurredAt: null,
        description: `S2 recovery incident ${candidateId}`,
        resolutionSummary: null,
        resolvedAt: null,
        resolvedBy: null,
        reportedBy: ctx.admin.id,
        version: 1,
        createdAt: NOW,
        updatedAt: NOW,
      });
      return id;
    }
    const boundIncident = await insertIncident(boundAttempt, boundProfile);
    const unboundIncident = await insertIncident(
      unboundAttempt,
      unboundProfile,
    );
    const snapshotIncident = await insertIncident(
      snapshotAttempt,
      snapshotProfile,
    );
    const ambiguousIncident = await insertIncident(
      ambiguousAttempt,
      ambiguousProfile,
    );

    const queue = await ctx.app.inject({
      method: "GET",
      url: "/api/admin/recovery/incidents?limit=100",
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(queue.statusCode).toBe(200);
    const queueItemFor = (incidentId: string) =>
      queue
        .json()
        .items.find(
          (item: { incident: { id: string } }) =>
            item.incident.id === incidentId,
        );
    const unboundQueueItem = queueItemFor(unboundIncident);
    expect(unboundQueueItem).toMatchObject({
      primaryCandidate: {
        id: unboundProfile,
        displayName: CANDIDATE_DISPLAY_PLACEHOLDER,
      },
    });
    expect(unboundQueueItem.primaryCandidate.displayName).not.toBe("-");
    const boundQueueItem = queueItemFor(boundIncident);
    expect(boundQueueItem).toMatchObject({
      primaryCandidate: { id: boundProfile, displayName: "S2 Recovery Bound" },
    });
    const snapshotQueueItem = queueItemFor(snapshotIncident);
    expect(snapshotQueueItem).toMatchObject({
      primaryCandidate: {
        id: snapshotProfile,
        displayName: "S2 冻结名册快照",
      },
    });
    const ambiguousQueueItem = queueItemFor(ambiguousIncident);
    expect(ambiguousQueueItem.primaryCandidate.displayName).toBe(
      CANDIDATE_DISPLAY_PLACEHOLDER,
    );
    expect(ambiguousQueueItem.primaryCandidate.displayName).not.toBe(
      "S2 歧义快照甲",
    );
    expect(ambiguousQueueItem.primaryCandidate.displayName).not.toBe(
      "S2 歧义快照乙",
    );

    const aggregateFor = async (incidentId: string) => {
      const response = await ctx.app.inject({
        method: "GET",
        url: `/api/admin/recovery/incidents/${incidentId}`,
        cookies: { "auth-token": ctx.adminToken },
      });
      expect(response.statusCode).toBe(200);
      return response.json();
    };
    const unboundAggregate = await aggregateFor(unboundIncident);
    expect(
      unboundAggregate.candidateSummaries.find(
        (summary: { id: string }) => summary.id === unboundProfile,
      ),
    ).toMatchObject({ displayName: CANDIDATE_DISPLAY_PLACEHOLDER });
    const snapshotAggregate = await aggregateFor(snapshotIncident);
    expect(
      snapshotAggregate.candidateSummaries.find(
        (summary: { id: string }) => summary.id === snapshotProfile,
      ),
    ).toMatchObject({ displayName: "S2 冻结名册快照" });
    const ambiguousAggregate = await aggregateFor(ambiguousIncident);
    const ambiguousSummary = ambiguousAggregate.candidateSummaries.find(
      (summary: { id: string }) => summary.id === ambiguousProfile,
    );
    expect(ambiguousSummary.displayName).toBe(CANDIDATE_DISPLAY_PLACEHOLDER);
    expect(ambiguousSummary.displayName).not.toBe("S2 歧义快照甲");
    expect(ambiguousSummary.displayName).not.toBe("S2 歧义快照乙");

    const attemptContextFor = async (attemptId: string) => {
      const response = await ctx.app.inject({
        method: "GET",
        url: `/api/admin/recovery/attempts/${attemptId}`,
        cookies: { "auth-token": ctx.adminToken },
      });
      expect(response.statusCode).toBe(200);
      return response.json();
    };
    const unboundAttemptContext = await attemptContextFor(unboundAttempt);
    expect(unboundAttemptContext.candidateSummary).toMatchObject({
      id: unboundProfile,
      displayName: CANDIDATE_DISPLAY_PLACEHOLDER,
    });
    expect(unboundAttemptContext.candidateSummary.displayName).not.toBe("-");
    const snapshotAttemptContext = await attemptContextFor(snapshotAttempt);
    expect(snapshotAttemptContext.candidateSummary).toMatchObject({
      id: snapshotProfile,
      displayName: "S2 冻结名册快照",
    });
    const ambiguousAttemptContext = await attemptContextFor(ambiguousAttempt);
    expect(ambiguousAttemptContext.candidateSummary.displayName).toBe(
      CANDIDATE_DISPLAY_PLACEHOLDER,
    );

    const boundAttemptContext = await attemptContextFor(boundAttempt);
    expect(boundAttemptContext.candidateSummary).toMatchObject({
      id: boundProfile,
      displayName: "S2 Recovery Bound",
    });
  });

  // ADR-031 D2.5: the recovery read surfaces must map the placeholder from the
  // profile's source. A provisional profile has no roster snapshot and must
  // render "临时考生" — not the roster placeholder and never "-".
  it("recovery surfaces render the provisional source placeholder", async () => {
    const db = ctx.db;
    const orgId = ctx.org.id;
    const examId = await insertExam(db, {
      organizationId: orgId,
      courseId,
      title: "S2 recovery provisional",
    });
    const provisionalProfile = await insertProfile(db, {
      organizationId: orgId,
      userId: null,
      source: "provisional",
      fields: { studentNo: "S2-RECOVERY-PROVISIONAL" },
    });
    const enrollmentId = await insertEnrollment(db, {
      organizationId: orgId,
      examId,
      candidateId: provisionalProfile,
    });
    const attemptId = await insertAttempt(db, {
      organizationId: orgId,
      examId,
      enrollmentId,
      candidateId: provisionalProfile,
    });
    const incidentId = randomUUID();
    await db.insert(schema.examIncidents).values({
      id: incidentId,
      organizationId: orgId,
      examId,
      attemptId,
      candidateId: provisionalProfile,
      type: "network_interruption",
      severity: "major",
      status: "open",
      occurredAt: null,
      description: "S2 recovery provisional incident",
      resolutionSummary: null,
      resolvedAt: null,
      resolvedBy: null,
      reportedBy: ctx.admin.id,
      version: 1,
      createdAt: NOW,
      updatedAt: NOW,
    });

    const queue = await ctx.app.inject({
      method: "GET",
      url: "/api/admin/recovery/incidents?limit=100",
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(queue.statusCode).toBe(200);
    const queueItem = (
      queue.json().items as Array<{
        incident: { id: string };
        primaryCandidate: { id: string; displayName: string };
      }>
    ).find((item) => item.incident.id === incidentId);
    expect(queueItem?.primaryCandidate).toMatchObject({
      id: provisionalProfile,
      displayName: "临时考生",
    });
    expect(queueItem?.primaryCandidate.displayName).not.toBe("-");
    expect(queueItem?.primaryCandidate.displayName).not.toBe("名册考生");

    const aggregate = await ctx.app.inject({
      method: "GET",
      url: `/api/admin/recovery/incidents/${incidentId}`,
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(aggregate.statusCode).toBe(200);
    const summary = (
      aggregate.json().candidateSummaries as Array<{
        id: string;
        displayName: string;
      }>
    ).find((row) => row.id === provisionalProfile);
    expect(summary).toMatchObject({ displayName: "临时考生" });

    const attemptContext = await ctx.app.inject({
      method: "GET",
      url: `/api/admin/recovery/attempts/${attemptId}`,
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(attemptContext.statusCode).toBe(200);
    expect(attemptContext.json().candidateSummary).toMatchObject({
      id: provisionalProfile,
      displayName: "临时考生",
    });
  });
});
