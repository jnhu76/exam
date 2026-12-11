import { randomUUID } from "node:crypto";
import type { RequestContext } from "@exam/domain";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { schema } from "../schema/pg.js";
import { getIsolatedTestDb } from "../testDb.js";
import type { Database } from "../types.js";
import { createAttemptGradingEntryRepo } from "./attemptGradingEntryRepo.js";
import { createAttemptRepo } from "./attemptRepo.js";
import { createGradingQueueRepo } from "./gradingQueueRepo.js";
import { createRecoveryRepo } from "./recoveryRepo.js";

/**
 * Cross-org join-read contract (R-DB-1).
 *
 * The linked columns (candidate_profiles.user_id, exam_attempts.candidate_id,
 * attempt_grading_entries.attempt_id) are foreign keys across tables that may
 * be org-partitioned, so every read path that joins across those edges carries
 * the same-org predicate on the joined table (or fails closed) — an org-scoped
 * WHERE on the driving table alone does not stop a foreign-org joined row
 * from being projected. Migration 0054 seals candidate_profiles.user_id at the
 * composite-FK level; the cross-org fixtures below therefore materialize the
 * legacy anomaly inside a rolled-back transaction (defense in depth for data
 * written before the constraint or by a constraint-disabled repair path).
 *
 * The recovery aggregate already implements the convention (same-org User join
 * + null-displayName fail-closed); these tests pin the same contract for the
 * four read paths that still project foreign-org identity into the caller's
 * process, plus an in-org control row proving the read paths keep working.
 */

function context(organizationId: string, actorId: string): RequestContext {
  return {
    actorId,
    organizationId,
    role: "Admin",
    permissions: [],
    sessionId: randomUUID(),
  };
}

const NOW = new Date("2026-01-01T00:00:00.000Z");
const LEGACY_ROLLBACK = Symbol("legacy-cross-org-profile-rollback");

/**
 * Materializes a legacy cross-org candidate-profile anomaly for the read-guard
 * tests. Migration 0054 makes the row unrepresentable in the live schema, so
 * this fixture transaction drops the constraint, runs `fn` on the SAME
 * transaction, then rolls the DDL and every row back.
 */
async function withLegacyCrossOrgProfile<T>(
  handle: Database,
  fn: (tx: Database) => Promise<T>,
): Promise<T> {
  let result!: T;
  try {
    await handle.transaction(async (tx) => {
      await tx.execute(
        sql`ALTER TABLE "candidate_profiles" DROP CONSTRAINT "candidate_profiles_org_user_fk"`,
      );
      result = await fn(tx as unknown as Database);
      throw LEGACY_ROLLBACK;
    });
  } catch (err) {
    if (err !== LEGACY_ROLLBACK) throw err;
  }
  return result;
}

interface Fixture {
  organizationId: string;
  actorId: string;
  examId: string;
  candidateId: string;
  enrollmentId: string;
  gradedAttemptId: string;
  pendingAttemptId: string;
  ctx: RequestContext;
}

async function insertOrganization(
  db: Database,
  id: string,
  label: string,
): Promise<void> {
  await db.insert(schema.organizations).values({
    id,
    name: label,
    displayName: label,
    slug: `${label}-${id}`,
    createdAt: NOW,
    updatedAt: NOW,
  });
}

async function insertUser(
  db: Database,
  seed: {
    id?: string;
    organizationId: string;
    name: string;
    role: string;
    passwordHash?: string;
  },
): Promise<string> {
  const id = seed.id ?? randomUUID();
  await db.insert(schema.users).values({
    id,
    organizationId: seed.organizationId,
    username: `${seed.name.replace(/\s+/g, "-").toLowerCase()}-${id}`,
    passwordHash: seed.passwordHash ?? "hash",
    name: seed.name,
    role: seed.role,
    isActive: true,
    createdAt: NOW,
    updatedAt: NOW,
  });
  return id;
}

async function insertCourse(
  db: Database,
  seed: { organizationId: string },
): Promise<string> {
  const id = randomUUID();
  await db.insert(schema.courses).values({
    id,
    organizationId: seed.organizationId,
    name: "Course",
    code: `C-${id}`,
    description: "",
    createdAt: NOW,
    updatedAt: NOW,
  });
  return id;
}

async function insertExam(
  db: Database,
  seed: { organizationId: string; courseId: string },
  opts: { id?: string; title?: string } = {},
): Promise<string> {
  const id = opts.id ?? randomUUID();
  await db.insert(schema.exams).values({
    id,
    organizationId: seed.organizationId,
    title: opts.title ?? "Exam",
    description: "",
    courseId: seed.courseId,
    status: "open",
    timingMode: "timed_window",
    durationMinutes: 60,
    openAt: NOW,
    closeAt: new Date("2026-01-02T00:00:00.000Z"),
    passingScore: 60,
    totalScore: 100,
    questionSelectionMode: "manual",
    questionIds: [],
    questionSnapshot: [],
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
      showResultImmediately: true,
    },
    retakePolicy: "unlimited",
    scoreStrategy: "highest",
    maxAttempts: 1,
    createdAt: NOW,
    updatedAt: NOW,
  });
  return id;
}

async function insertEnrollment(
  db: Database,
  seed: {
    organizationId: string;
    examId: string;
    candidateId: string;
    attemptCount?: number;
  },
): Promise<string> {
  const id = randomUUID();
  await db.insert(schema.examEnrollments).values({
    id,
    organizationId: seed.organizationId,
    examId: seed.examId,
    candidateId: seed.candidateId,
    status: "started",
    attemptCount: seed.attemptCount ?? 1,
    createdAt: NOW,
    updatedAt: NOW,
  });
  return id;
}

async function insertAttempt(
  db: Database,
  seed: {
    organizationId: string;
    examId: string;
    enrollmentId: string;
    candidateId: string;
  },
  opts: {
    attemptNo?: number;
    status?: "in_progress" | "graded";
    score?: number;
    passed?: boolean;
  } = {},
): Promise<string> {
  const id = randomUUID();
  const graded = opts.status === "graded";
  await db.insert(schema.examAttempts).values({
    id,
    organizationId: seed.organizationId,
    examId: seed.examId,
    enrollmentId: seed.enrollmentId,
    candidateId: seed.candidateId,
    attemptNo: opts.attemptNo ?? 1,
    status: opts.status ?? "in_progress",
    questionSnapshot: [],
    answers: [],
    startedAt: NOW,
    deadlineAt: new Date("2026-01-01T01:00:00.000Z"),
    submittedAt: graded ? NOW : null,
    gradedAt: graded ? NOW : null,
    score: opts.score,
    passed: opts.passed,
    lastActivityAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
  });
  return id;
}

async function insertPendingManualEntry(
  db: Database,
  seed: { organizationId: string; attemptId: string; questionId: string },
): Promise<string> {
  const id = randomUUID();
  await db.insert(schema.attemptGradingEntries).values({
    id,
    organizationId: seed.organizationId,
    attemptId: seed.attemptId,
    questionId: seed.questionId,
    gradingMode: "manual",
    status: "pending_manual",
    maxScore: 10,
    comment: "",
    createdAt: NOW,
    updatedAt: NOW,
  });
  return id;
}

interface IncidentSeed {
  examId: string;
  attemptId?: string | null;
  candidateId?: string | null;
  description?: string;
}

async function insertIncident(
  db: Database,
  fx: Fixture,
  seed: IncidentSeed,
): Promise<string> {
  const id = randomUUID();
  await db.insert(schema.examIncidents).values({
    id,
    organizationId: fx.organizationId,
    examId: seed.examId,
    attemptId: seed.attemptId ?? null,
    candidateId: seed.candidateId ?? null,
    type: "network_interruption",
    severity: "info",
    status: "open",
    occurredAt: null,
    description: seed.description ?? "cross-org join read test incident",
    resolutionSummary: null,
    resolvedAt: null,
    resolvedBy: null,
    reportedBy: fx.actorId,
    version: 1,
    createdAt: NOW,
    updatedAt: NOW,
  });
  return id;
}

describe("cross-org join reads stay tenant-scoped", () => {
  let db: Database;
  let cleanup: () => Promise<void>;
  let fx: Fixture;

  beforeAll(async () => {
    const result = await getIsolatedTestDb("cross-org-join");
    db = result.db;
    cleanup = result.cleanup;

    const organizationId = randomUUID();
    await insertOrganization(db, organizationId, "Caller Org");
    const courseId = await insertCourse(db, { organizationId });
    const actorId = await insertUser(db, {
      organizationId,
      name: "Actor",
      role: "Admin",
    });
    const candidateUserId = await insertUser(db, {
      organizationId,
      name: "Candidate A",
      role: "Candidate",
    });
    const proctorUserId = await insertUser(db, {
      organizationId,
      name: "Proctor A",
      role: "Proctor",
    });
    const candidateId = randomUUID();
    await db.insert(schema.candidateProfiles).values({
      id: candidateId,
      organizationId,
      userId: candidateUserId,
      fields: {},
      createdAt: NOW,
      updatedAt: NOW,
    });
    const examId = await insertExam(db, { organizationId, courseId });
    const enrollmentId = await insertEnrollment(db, {
      organizationId,
      examId,
      candidateId,
      attemptCount: 2,
    });
    const gradedAttemptId = await insertAttempt(
      db,
      { organizationId, examId, enrollmentId, candidateId },
      { attemptNo: 1, status: "graded", score: 85, passed: true },
    );
    const pendingAttemptId = await insertAttempt(
      db,
      { organizationId, examId, enrollmentId, candidateId },
      { attemptNo: 2 },
    );
    await db.insert(schema.examProctorAssignments).values({
      id: randomUUID(),
      organizationId,
      examId,
      proctorUserId,
      status: "active",
      assignedBy: actorId,
      assignedAt: NOW,
      revokedBy: null,
      revokedAt: null,
      createdAt: NOW,
      updatedAt: NOW,
    });

    fx = {
      organizationId,
      actorId,
      examId,
      candidateId,
      enrollmentId,
      gradedAttemptId,
      pendingAttemptId,
      ctx: context(organizationId, actorId),
    };
  }, 30_000);

  afterAll(async () => {
    await cleanup();
  }, 30_000);

  it("findCandidateWithUser does not project a foreign-org User through the candidate-profile join", async () => {
    const foreignOrgId = randomUUID();
    const foreignUserId = randomUUID();
    const brokenProfileId = randomUUID();
    await insertOrganization(db, foreignOrgId, "Foreign Candidate Org");
    await insertUser(db, {
      id: foreignUserId,
      organizationId: foreignOrgId,
      name: "FOREIGN-CANDIDATE-B-NAME",
      role: "Candidate",
      passwordHash: "FOREIGN-HASH-B",
    });
    try {
      const { control, broken } = await withLegacyCrossOrgProfile(
        db,
        async (tx) => {
          // Legacy anomaly: the profile is in the caller org, but its
          // user_id points at another org's User.
          await tx.insert(schema.candidateProfiles).values({
            id: brokenProfileId,
            organizationId: fx.organizationId,
            userId: foreignUserId,
            fields: {},
            createdAt: NOW,
            updatedAt: NOW,
          });
          const repo = createGradingQueueRepo(tx);
          return {
            control: await repo.findCandidateWithUser(fx.ctx, fx.candidateId),
            broken: await repo.findCandidateWithUser(fx.ctx, brokenProfileId),
          };
        },
      );

      expect(control).not.toBeNull();
      expect(control!.user?.organizationId).toBe(fx.organizationId);
      expect(control!.user?.name).toBe("Candidate A");

      // The foreign User's identity (name, passwordHash) must never be
      // projected into the caller's process through this join.
      expect(broken).toBeNull();
    } finally {
      await db.delete(schema.users).where(eq(schema.users.id, foreignUserId));
      await db
        .delete(schema.organizations)
        .where(eq(schema.organizations.id, foreignOrgId));
    }
  });

  it("listGradedByExam does not project a foreign-org candidate profile or user", async () => {
    const repo = createAttemptRepo(db);
    const foreignOrgId = randomUUID();
    const foreignUserId = randomUUID();
    const foreignProfileId = randomUUID();
    await insertOrganization(db, foreignOrgId, "Foreign Profile Org");
    await insertUser(db, {
      id: foreignUserId,
      organizationId: foreignOrgId,
      name: "FOREIGN-CANDIDATE-B-NAME",
      role: "Candidate",
    });
    await db.insert(schema.candidateProfiles).values({
      id: foreignProfileId,
      organizationId: foreignOrgId,
      userId: foreignUserId,
      fields: { studentNo: "FOREIGN-IDENTITY-777" },
      createdAt: NOW,
      updatedAt: NOW,
    });
    // FK-legitimate anomaly: the graded attempt belongs to the caller org,
    // but its candidateId points at another org's candidate profile.
    const foreignEnrollmentId = await insertEnrollment(db, {
      organizationId: fx.organizationId,
      examId: fx.examId,
      candidateId: foreignProfileId,
    });
    const foreignAttemptId = await insertAttempt(
      db,
      {
        organizationId: fx.organizationId,
        examId: fx.examId,
        enrollmentId: foreignEnrollmentId,
        candidateId: foreignProfileId,
      },
      { status: "graded", score: 90, passed: true },
    );
    try {
      const rows = await repo.listGradedByExam(fx.ctx, fx.examId);

      const control = rows.find((r) => r.attempt.id === fx.gradedAttemptId);
      expect(control).toBeDefined();
      expect(control!.candidateUser?.organizationId).toBe(fx.organizationId);

      // The foreign attempt must not be projected with the foreign org's
      // profile (identity fields) or user (display name).
      expect(
        rows.find((r) => r.attempt.id === foreignAttemptId),
      ).toBeUndefined();
      for (const row of rows) {
        expect(row.candidateProfile.organizationId).toBe(fx.organizationId);
        expect(row.candidateUser?.organizationId).toBe(fx.organizationId);
      }
    } finally {
      await db
        .delete(schema.examAttempts)
        .where(eq(schema.examAttempts.id, foreignAttemptId));
      await db
        .delete(schema.examEnrollments)
        .where(eq(schema.examEnrollments.id, foreignEnrollmentId));
      await db
        .delete(schema.candidateProfiles)
        .where(eq(schema.candidateProfiles.id, foreignProfileId));
      await db.delete(schema.users).where(eq(schema.users.id, foreignUserId));
      await db
        .delete(schema.organizations)
        .where(eq(schema.organizations.id, foreignOrgId));
    }
  });

  it("listPendingManualQueue does not project a foreign-org attempt, exam, or candidate", async () => {
    const repo = createAttemptGradingEntryRepo(db);
    // The caller org holds the pending grading entry, but the referenced
    // attempt (and through it the exam, profile, and user) lives in another
    // org — every link is a global FK, so plain INSERTs make this state.
    const foreignOrgId = randomUUID();
    await insertOrganization(db, foreignOrgId, "Foreign Exam Org");
    const foreignCourseId = await insertCourse(db, {
      organizationId: foreignOrgId,
    });
    const foreignExamId = await insertExam(
      db,
      { organizationId: foreignOrgId, courseId: foreignCourseId },
      { title: "FOREIGN-EXAM-B" },
    );
    const foreignUserId = await insertUser(db, {
      organizationId: foreignOrgId,
      name: "FOREIGN-CANDIDATE-B-NAME",
      role: "Candidate",
    });
    const foreignProfileId = randomUUID();
    await db.insert(schema.candidateProfiles).values({
      id: foreignProfileId,
      organizationId: foreignOrgId,
      userId: foreignUserId,
      fields: { studentNo: "FOREIGN-IDENTITY-777" },
      createdAt: NOW,
      updatedAt: NOW,
    });
    const foreignEnrollmentId = await insertEnrollment(db, {
      organizationId: foreignOrgId,
      examId: foreignExamId,
      candidateId: foreignProfileId,
    });
    const foreignAttemptId = await insertAttempt(db, {
      organizationId: foreignOrgId,
      examId: foreignExamId,
      enrollmentId: foreignEnrollmentId,
      candidateId: foreignProfileId,
    });
    const foreignEntryId = await insertPendingManualEntry(db, {
      organizationId: fx.organizationId,
      attemptId: foreignAttemptId,
      questionId: "q-foreign",
    });
    const controlEntryId = await insertPendingManualEntry(db, {
      organizationId: fx.organizationId,
      attemptId: fx.pendingAttemptId,
      questionId: "q-control",
    });
    try {
      const groups = await repo.listPendingManualQueue(fx.ctx);

      const control = groups.find((g) => g.attempt.id === fx.pendingAttemptId);
      expect(control).toBeDefined();
      expect(control!.exam.id).toBe(fx.examId);
      expect(control!.candidateUser?.organizationId).toBe(fx.organizationId);

      // The foreign attempt must not surface in the caller's grading queue
      // with the foreign exam title, profile fields, or user name.
      expect(
        groups.find((g) => g.attempt.id === foreignAttemptId),
      ).toBeUndefined();
      for (const group of groups) {
        expect(group.exam.organizationId).toBe(fx.organizationId);
        expect(group.candidateProfile.organizationId).toBe(fx.organizationId);
        expect(group.candidateUser?.organizationId).toBe(fx.organizationId);
      }
    } finally {
      await db
        .delete(schema.attemptGradingEntries)
        .where(eq(schema.attemptGradingEntries.id, foreignEntryId));
      await db
        .delete(schema.attemptGradingEntries)
        .where(eq(schema.attemptGradingEntries.id, controlEntryId));
      await db
        .delete(schema.examAttempts)
        .where(eq(schema.examAttempts.id, foreignAttemptId));
      await db
        .delete(schema.examEnrollments)
        .where(eq(schema.examEnrollments.id, foreignEnrollmentId));
      await db.delete(schema.exams).where(eq(schema.exams.id, foreignExamId));
      await db
        .delete(schema.courses)
        .where(eq(schema.courses.id, foreignCourseId));
      await db
        .delete(schema.candidateProfiles)
        .where(eq(schema.candidateProfiles.id, foreignProfileId));
      await db.delete(schema.users).where(eq(schema.users.id, foreignUserId));
      await db
        .delete(schema.organizations)
        .where(eq(schema.organizations.id, foreignOrgId));
    }
  });

  it("countPendingManualQueue agrees with listPendingManualQueue when a caller-org entry links a fully foreign attempt", async () => {
    const repo = createAttemptGradingEntryRepo(db);
    const foreignOrgId = randomUUID();
    await insertOrganization(db, foreignOrgId, "Foreign Queue Org");
    const foreignCourseId = await insertCourse(db, {
      organizationId: foreignOrgId,
    });
    const foreignExamId = await insertExam(
      db,
      { organizationId: foreignOrgId, courseId: foreignCourseId },
      { title: "FOREIGN-EXAM-X" },
    );
    const foreignUserId = await insertUser(db, {
      organizationId: foreignOrgId,
      name: "FOREIGN-CANDIDATE-X",
      role: "Candidate",
    });
    const foreignProfileId = randomUUID();
    await db.insert(schema.candidateProfiles).values({
      id: foreignProfileId,
      organizationId: foreignOrgId,
      userId: foreignUserId,
      fields: { studentNo: "FOREIGN-IDENTITY-X" },
      createdAt: NOW,
      updatedAt: NOW,
    });
    const foreignEnrollmentId = await insertEnrollment(db, {
      organizationId: foreignOrgId,
      examId: foreignExamId,
      candidateId: foreignProfileId,
    });
    const foreignAttemptId = await insertAttempt(db, {
      organizationId: foreignOrgId,
      examId: foreignExamId,
      enrollmentId: foreignEnrollmentId,
      candidateId: foreignProfileId,
    });
    const foreignEntryId = await insertPendingManualEntry(db, {
      organizationId: fx.organizationId,
      attemptId: foreignAttemptId,
      questionId: "q-x",
    });
    const healthyEntryId = await insertPendingManualEntry(db, {
      organizationId: fx.organizationId,
      attemptId: fx.pendingAttemptId,
      questionId: "q-x-control",
    });
    try {
      const groups = await repo.listPendingManualQueue(fx.ctx);
      const total = await repo.countPendingManualQueue(fx.ctx);

      // The list drops the foreign-linked entry (identity joins fail closed).
      expect(
        groups.find((g) => g.attempt.id === foreignAttemptId),
      ).toBeUndefined();
      expect(groups.map((g) => g.attempt.id)).toEqual([fx.pendingAttemptId]);
      // The pagination total MUST equal the unpaginated filtered row count:
      // count and list receive the same filter BY CONTRACT, so a count that
      // still sees the dropped attempt makes total disagree with the page.
      expect(total).toBe(groups.length);

      // Non-empty examIds scope: list and count still agree.
      const scopedRows = await repo.listPendingManualQueue(fx.ctx, {
        examIds: [fx.examId],
      });
      const scopedTotal = await repo.countPendingManualQueue(fx.ctx, {
        examIds: [fx.examId],
      });
      expect(scopedTotal).toBe(scopedRows.length);
      const foreignScopedRows = await repo.listPendingManualQueue(fx.ctx, {
        examIds: [foreignExamId],
      });
      const foreignScopedTotal = await repo.countPendingManualQueue(fx.ctx, {
        examIds: [foreignExamId],
      });
      expect(foreignScopedTotal).toBe(foreignScopedRows.length);
      expect(foreignScopedTotal).toBe(0);

      // Empty scope contract: zero rows AND zero total.
      const emptyRows = await repo.listPendingManualQueue(fx.ctx, {
        examIds: [],
      });
      const emptyTotal = await repo.countPendingManualQueue(fx.ctx, {
        examIds: [],
      });
      expect(emptyRows).toHaveLength(0);
      expect(emptyTotal).toBe(0);
    } finally {
      await db
        .delete(schema.attemptGradingEntries)
        .where(eq(schema.attemptGradingEntries.id, foreignEntryId));
      await db
        .delete(schema.attemptGradingEntries)
        .where(eq(schema.attemptGradingEntries.id, healthyEntryId));
      await db
        .delete(schema.examAttempts)
        .where(eq(schema.examAttempts.id, foreignAttemptId));
      await db
        .delete(schema.examEnrollments)
        .where(eq(schema.examEnrollments.id, foreignEnrollmentId));
      await db.delete(schema.exams).where(eq(schema.exams.id, foreignExamId));
      await db
        .delete(schema.courses)
        .where(eq(schema.courses.id, foreignCourseId));
      await db
        .delete(schema.candidateProfiles)
        .where(eq(schema.candidateProfiles.id, foreignProfileId));
      await db.delete(schema.users).where(eq(schema.users.id, foreignUserId));
      await db
        .delete(schema.organizations)
        .where(eq(schema.organizations.id, foreignOrgId));
    }
  });

  it("countPendingManualQueue agrees with listPendingManualQueue when a caller-org attempt links a foreign candidate", async () => {
    const repo = createAttemptGradingEntryRepo(db);
    const foreignOrgId = randomUUID();
    const foreignUserId = randomUUID();
    await insertOrganization(db, foreignOrgId, "Foreign Candidate Org Y");
    await insertUser(db, {
      id: foreignUserId,
      organizationId: foreignOrgId,
      name: "FOREIGN-CANDIDATE-Y",
      role: "Candidate",
    });
    const foreignProfileId = randomUUID();
    await db.insert(schema.candidateProfiles).values({
      id: foreignProfileId,
      organizationId: foreignOrgId,
      userId: foreignUserId,
      fields: { studentNo: "FOREIGN-IDENTITY-Y" },
      createdAt: NOW,
      updatedAt: NOW,
    });
    // FK-legitimate anomaly: the attempt is the caller org's, but its
    // candidateId points at another org's profile (global FK, no org
    // composite) — the list drops the attempt, so the count must drop it too.
    const brokenEnrollmentId = await insertEnrollment(db, {
      organizationId: fx.organizationId,
      examId: fx.examId,
      candidateId: foreignProfileId,
    });
    const brokenAttemptId = await insertAttempt(db, {
      organizationId: fx.organizationId,
      examId: fx.examId,
      enrollmentId: brokenEnrollmentId,
      candidateId: foreignProfileId,
    });
    const brokenEntryId = await insertPendingManualEntry(db, {
      organizationId: fx.organizationId,
      attemptId: brokenAttemptId,
      questionId: "q-y",
    });
    const healthyEntryId = await insertPendingManualEntry(db, {
      organizationId: fx.organizationId,
      attemptId: fx.pendingAttemptId,
      questionId: "q-y-control",
    });
    try {
      const rows = await repo.listPendingManualQueue(fx.ctx, {
        examId: fx.examId,
      });
      const total = await repo.countPendingManualQueue(fx.ctx, {
        examId: fx.examId,
      });

      expect(
        rows.find((r) => r.attempt.id === brokenAttemptId),
      ).toBeUndefined();
      expect(rows.map((r) => r.attempt.id)).toEqual([fx.pendingAttemptId]);
      expect(total).toBe(rows.length);
    } finally {
      await db
        .delete(schema.attemptGradingEntries)
        .where(eq(schema.attemptGradingEntries.id, brokenEntryId));
      await db
        .delete(schema.attemptGradingEntries)
        .where(eq(schema.attemptGradingEntries.id, healthyEntryId));
      await db
        .delete(schema.examAttempts)
        .where(eq(schema.examAttempts.id, brokenAttemptId));
      await db
        .delete(schema.examEnrollments)
        .where(eq(schema.examEnrollments.id, brokenEnrollmentId));
      await db
        .delete(schema.candidateProfiles)
        .where(eq(schema.candidateProfiles.id, foreignProfileId));
      await db.delete(schema.users).where(eq(schema.users.id, foreignUserId));
      await db
        .delete(schema.organizations)
        .where(eq(schema.organizations.id, foreignOrgId));
    }
  });

  it("listPendingManualQueue does not project a foreign-org attempt whose exam and candidate resolve in the caller org", async () => {
    const repo = createAttemptGradingEntryRepo(db);
    const rogueOrgId = randomUUID();
    await insertOrganization(db, rogueOrgId, "Rogue Attempt Org");
    // FK-legitimate anomaly: the attempt ROW itself belongs to another org,
    // but its examId and candidateId point back into the caller org (global
    // FKs). The entry/exam/profile/user same-org predicates all pass, so
    // only the attempt's own organizationId can stop the projection.
    const rogueEnrollmentId = await insertEnrollment(db, {
      organizationId: rogueOrgId,
      examId: fx.examId,
      candidateId: fx.candidateId,
    });
    const rogueAttemptId = await insertAttempt(db, {
      organizationId: rogueOrgId,
      examId: fx.examId,
      enrollmentId: rogueEnrollmentId,
      candidateId: fx.candidateId,
    });
    const rogueEntryId = await insertPendingManualEntry(db, {
      organizationId: fx.organizationId,
      attemptId: rogueAttemptId,
      questionId: "q-z",
    });
    const healthyEntryId = await insertPendingManualEntry(db, {
      organizationId: fx.organizationId,
      attemptId: fx.pendingAttemptId,
      questionId: "q-z-control",
    });
    try {
      const groups = await repo.listPendingManualQueue(fx.ctx);
      const total = await repo.countPendingManualQueue(fx.ctx);

      // The foreign-org attempt row must not surface in the caller's queue
      // at all, under any join path.
      expect(
        groups.find((g) => g.attempt.id === rogueAttemptId),
      ).toBeUndefined();
      for (const group of groups) {
        expect(group.attempt.organizationId).toBe(fx.organizationId);
      }
      // Healthy in-org control row keeps working.
      expect(
        groups.find((g) => g.attempt.id === fx.pendingAttemptId),
      ).toBeDefined();
      expect(total).toBe(groups.length);
    } finally {
      await db
        .delete(schema.attemptGradingEntries)
        .where(eq(schema.attemptGradingEntries.id, rogueEntryId));
      await db
        .delete(schema.attemptGradingEntries)
        .where(eq(schema.attemptGradingEntries.id, healthyEntryId));
      await db
        .delete(schema.examAttempts)
        .where(eq(schema.examAttempts.id, rogueAttemptId));
      await db
        .delete(schema.examEnrollments)
        .where(eq(schema.examEnrollments.id, rogueEnrollmentId));
      await db
        .delete(schema.organizations)
        .where(eq(schema.organizations.id, rogueOrgId));
    }
  });

  it("listIncidentQueue fails closed when an anchored candidate's user is foreign (RECOVERY_QUEUE_CANDIDATE_BROKEN)", async () => {
    const foreignOrgId = randomUUID();
    const foreignUserId = randomUUID();
    const brokenProfileId = randomUUID();
    await insertOrganization(db, foreignOrgId, "Foreign Anchor Org");
    await insertUser(db, {
      id: foreignUserId,
      organizationId: foreignOrgId,
      name: "FOREIGN-CANDIDATE-B-NAME",
      role: "Candidate",
    });
    try {
      await withLegacyCrossOrgProfile(db, async (tx) => {
        await tx.insert(schema.candidateProfiles).values({
          id: brokenProfileId,
          organizationId: fx.organizationId,
          userId: foreignUserId,
          fields: {},
          createdAt: NOW,
          updatedAt: NOW,
        });
        await insertIncident(tx, fx, {
          examId: fx.examId,
          candidateId: brokenProfileId,
          description: "cross-org anchored candidate",
        });

        // Same corruption contract as the incident aggregate: a queue
        // candidate whose same-org User cannot resolve is tenant-graph
        // corruption and must fail closed, never project the foreign org's
        // display name.
        await expect(
          createRecoveryRepo(tx).listIncidentQueue(fx.ctx, { limit: 20 }),
        ).rejects.toMatchObject({
          name: "AuthzUnavailableError",
          code: "AUTHZ_UNAVAILABLE",
          statusCode: 503,
          message: expect.stringContaining("RECOVERY_QUEUE_CANDIDATE_BROKEN"),
        });
      });
    } finally {
      await db.delete(schema.users).where(eq(schema.users.id, foreignUserId));
      await db
        .delete(schema.organizations)
        .where(eq(schema.organizations.id, foreignOrgId));
    }
  });

  it("listIncidentQueue fails closed when an active proctor's user is foreign (RECOVERY_QUEUE_PROCTOR_BROKEN)", async () => {
    const repo = createRecoveryRepo(db);
    const foreignOrgId = randomUUID();
    const foreignUserId = randomUUID();
    await insertOrganization(db, foreignOrgId, "Foreign Proctor Org");
    await insertUser(db, {
      id: foreignUserId,
      organizationId: foreignOrgId,
      name: "FOREIGN-PROCTOR-B",
      role: "Proctor",
    });
    // FK-legitimate anomaly: the active proctor assignment belongs to the
    // caller org, but the proctor user is another org's user.
    await db.insert(schema.examProctorAssignments).values({
      id: randomUUID(),
      organizationId: fx.organizationId,
      examId: fx.examId,
      proctorUserId: foreignUserId,
      status: "active",
      assignedBy: fx.actorId,
      assignedAt: NOW,
      revokedBy: null,
      revokedAt: null,
      createdAt: NOW,
      updatedAt: NOW,
    });
    const incidentId = await insertIncident(db, fx, {
      examId: fx.examId,
      description: "cross-org active proctor",
    });
    try {
      // Same fail-closed contract as the in-org missing user: a proctor
      // whose same-org User cannot resolve is corruption, never an
      // empty-name stub or a foreign display name.
      await expect(
        repo.listIncidentQueue(fx.ctx, { limit: 20 }),
      ).rejects.toMatchObject({
        name: "AuthzUnavailableError",
        code: "AUTHZ_UNAVAILABLE",
        statusCode: 503,
        message: expect.stringContaining("RECOVERY_QUEUE_PROCTOR_BROKEN"),
      });
    } finally {
      await db
        .delete(schema.examIncidents)
        .where(
          and(
            eq(schema.examIncidents.organizationId, fx.organizationId),
            eq(schema.examIncidents.id, incidentId),
          ),
        );
      await db
        .delete(schema.examProctorAssignments)
        .where(eq(schema.examProctorAssignments.proctorUserId, foreignUserId));
      await db.delete(schema.users).where(eq(schema.users.id, foreignUserId));
      await db
        .delete(schema.organizations)
        .where(eq(schema.organizations.id, foreignOrgId));
    }
  });
});
