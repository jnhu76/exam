import { randomUUID } from "node:crypto";
import type { QuestionSnapshot, RequestContext } from "@exam/domain";
import { beforeAll, describe, expect, it, afterAll } from "vitest";
import { eq } from "drizzle-orm";
import { getIsolatedTestDb } from "../testDb.js";
import { createDatabase } from "../database.js";
import { schema } from "../schema/pg.js";
import { createAttemptRepo } from "./attemptRepo.js";
import { createEnrollmentRepo } from "./enrollmentRepo.js";
import type { Database } from "../types.js";

function createContext(orgId: string): RequestContext {
  return {
    kind: "user" as const,
    actorId: randomUUID(),
    organizationId: orgId,
    role: "Admin",
    permissions: [],
    sessionId: randomUUID(),
    targetOrganizationId: orgId,
  };
}

interface SeedIds {
  courseId: string;
  examId: string;
  userId: string;
  candidateId: string;
}

async function seedBaseData(
  db: Database,
  orgId: string,
  ids: SeedIds,
): Promise<void> {
  const now = new Date();
  await db.insert(schema.organizations).values({
    id: orgId,
    name: "Test",
    displayName: "Test",
    slug: `test-${orgId.slice(0, 8)}`,
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(schema.courses).values({
    id: ids.courseId,
    organizationId: orgId,
    name: "Test",
    code: `T${ids.courseId.slice(0, 4)}`,
    description: "",
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(schema.exams).values({
    id: ids.examId,
    organizationId: orgId,
    title: "Test",
    description: "",
    courseId: ids.courseId,
    status: "open",
    timingMode: "timed_window",
    durationMinutes: 60,
    openAt: now,
    closeAt: new Date(Date.now() + 86400000),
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
    maxAttempts: 3,
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(schema.users).values({
    id: ids.userId,
    organizationId: orgId,
    username: `cand-${ids.userId.slice(0, 4)}`,
    passwordHash: "hash",
    name: "Candidate",
    role: "Candidate",
    isActive: true,
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(schema.candidateProfiles).values({
    id: ids.candidateId,
    organizationId: orgId,
    userId: ids.userId,
    fields: {},
    createdAt: now,
    updatedAt: now,
  });
}

function makeIds(): SeedIds {
  return {
    courseId: randomUUID(),
    examId: randomUUID(),
    userId: randomUUID(),
    candidateId: randomUUID(),
  };
}

async function createDisruptedAttempt(
  db: Database,
  repo: ReturnType<typeof createAttemptRepo>,
  ctx: RequestContext,
  data: {
    examId: string;
    enrollmentId: string;
    candidateId: string;
    attemptNo: number;
    startedAt: Date;
    deadlineAt: Date;
    lastActivityAt: Date;
  },
): Promise<ReturnType<typeof repo.create>> {
  const attempt = await repo.create(ctx, {
    ...data,
    status: "in_progress",
    questionSnapshot: [],
    answers: [],
  });
  const episodeId = randomUUID();
  const now = new Date();
  await db.insert(schema.attemptInterruptions).values({
    id: episodeId,
    organizationId: ctx.organizationId,
    attemptId: attempt.id,
    createdAt: now,
  });
  await db.insert(schema.attemptInterruptionEvents).values({
    id: randomUUID(),
    organizationId: ctx.organizationId,
    attemptId: attempt.id,
    interruptionId: episodeId,
    eventType: "detected",
    occurredAt: now,
    observedLastActivityAt: data.lastActivityAt,
    detectionSource: "heartbeat_timeout",
    timeoutSeconds: 60,
    policy: "strict",
    reasonCode: "heartbeat_timeout",
    createdAt: now,
  });
  await db
    .update(schema.examAttempts)
    .set({
      status: "disrupted",
      currentInterruptionId: episodeId,
      interruptedAt: now,
      updatedAt: now,
    })
    .where(eq(schema.examAttempts.id, attempt.id));
  return { ...attempt, status: "disrupted" } as never;
}

describe("attemptRepo custom methods", () => {
  let db: Database;
  let cleanup: () => Promise<void>;
  let databaseUrl: string | undefined;
  let schemaName: string | undefined;
  let attemptRepo: ReturnType<typeof createAttemptRepo>;
  let enrollmentRepo: ReturnType<typeof createEnrollmentRepo>;
  let ctx: RequestContext;
  let enrollmentId: string;
  let ids: SeedIds;
  const orgId = randomUUID();

  beforeAll(async () => {
    const result = await getIsolatedTestDb("db-attempt-enrollment");
    db = result.db;
    cleanup = result.cleanup;
    databaseUrl = result.databaseUrl;
    schemaName = result.schemaName;
    ids = makeIds();
    attemptRepo = createAttemptRepo(db);
    enrollmentRepo = createEnrollmentRepo(db);
    ctx = createContext(orgId);

    await seedBaseData(db, orgId, ids);

    const enr = await enrollmentRepo.create(ctx, {
      examId: ids.examId,
      candidateId: ids.candidateId,
      status: "started",
      attemptCount: 1,
    });
    enrollmentId = enr.id;
  }, 30_000);

  afterAll(async () => {
    await cleanup();
  }, 30_000);

  it("findActiveByEnrollment returns in_progress attempt", async () => {
    await attemptRepo.create(ctx, {
      examId: ids.examId,
      enrollmentId,
      candidateId: ids.candidateId,
      attemptNo: 1,
      status: "in_progress",
      questionSnapshot: [],
      answers: [],
      startedAt: new Date(),
      deadlineAt: new Date(Date.now() + 3600000),
      lastActivityAt: new Date(),
    });

    const found = await attemptRepo.findActiveByEnrollment(ctx, enrollmentId);
    expect(found).toBeDefined();
    expect(found!.status).toBe("in_progress");
  });

  it("findActiveByEnrollment returns disrupted attempt (resumable)", async () => {
    const orgIdDisrupted = randomUUID();
    const idsD = makeIds();
    const ctxD = createContext(orgIdDisrupted);
    await seedBaseData(db, orgIdDisrupted, idsD);
    const enrD = await enrollmentRepo.create(ctxD, {
      examId: idsD.examId,
      candidateId: idsD.candidateId,
      status: "started",
      attemptCount: 1,
    });
    await createDisruptedAttempt(db, attemptRepo, ctxD, {
      examId: idsD.examId,
      enrollmentId: enrD.id,
      candidateId: idsD.candidateId,
      attemptNo: 1,
      startedAt: new Date(),
      deadlineAt: new Date(Date.now() + 3600000),
      lastActivityAt: new Date(),
    });

    const found = await attemptRepo.findActiveByEnrollment(ctxD, enrD.id);
    expect(found).toBeDefined();
    expect(found!.status).toBe("disrupted");
  });

  it("findActiveByEnrollment returns null when no active attempt", async () => {
    const orgId2 = randomUUID();
    const ids2 = makeIds();
    const ctx2 = createContext(orgId2);
    await seedBaseData(db, orgId2, ids2);
    const enr = await enrollmentRepo.create(ctx2, {
      examId: ids2.examId,
      candidateId: ids2.candidateId,
      status: "started",
      attemptCount: 1,
    });
    await attemptRepo.create(ctx2, {
      examId: ids2.examId,
      enrollmentId: enr.id,
      candidateId: ids2.candidateId,
      attemptNo: 1,
      status: "submitted",
      questionSnapshot: [],
      answers: [],
    });

    const found = await attemptRepo.findActiveByEnrollment(ctx2, enr.id);
    expect(found).toBeNull();
  });

  it("findByEnrollmentAndAttemptNo returns correct attempt", async () => {
    const found = await attemptRepo.findByEnrollmentAndAttemptNo(
      ctx,
      enrollmentId,
      1,
    );
    expect(found).toBeDefined();
    expect(found!.attemptNo).toBe(1);
  });

  // #294 T9 — the frozen presentation order is DURABLE authority. A shuffled
  // snapshot written through the real repo must round-trip EXACTLY (question
  // array order, normalized order fields, option order, identity fields)
  // across a brand-new physical connection — repository/app reconstruction —
  // proving resume/restart after a process restart replays the same order.
  it("T9: randomized frozen questionSnapshot round-trips exactly across a fresh connection", async () => {
    // Deterministic shuffle result of a published [q1,q2,q3] set → frozen
    // [q2,q3,q1] with q2 options [e,d] and q1 options [b,c,a]. Fixture data
    // (not a second shuffle implementation) — the engine materializer is
    // proven by the exam-engine unit/integration tests.
    const frozen: QuestionSnapshot[] = [
      {
        originalQuestionId: "q2",
        type: "multiple_choice",
        content: "Q2",
        contentDocument: null,
        answerMode: null,
        attachments: [],
        options: [
          { id: "e", content: "E" },
          { id: "d", content: "D" },
        ],
        standardAnswer: ["d"],
        score: 33,
        gradingRule: {
          multiSelectScoring: "all_correct_full",
          fillBlankMatchMode: "exact",
        },
        order: 0,
        rubric: null,
      },
      {
        originalQuestionId: "q3",
        type: "fill_blank",
        content: "Q3",
        contentDocument: null,
        answerMode: null,
        attachments: [],
        options: [],
        standardAnswer: "x",
        score: 33,
        gradingRule: {
          multiSelectScoring: "all_correct_full",
          fillBlankMatchMode: "exact",
        },
        order: 1,
        rubric: null,
      },
      {
        originalQuestionId: "q1",
        type: "single_choice",
        content: "Q1",
        contentDocument: null,
        answerMode: null,
        attachments: [],
        options: [
          { id: "b", content: "B" },
          { id: "c", content: "C" },
          { id: "a", content: "A" },
        ],
        standardAnswer: "b",
        score: 34,
        gradingRule: {
          multiSelectScoring: "all_correct_full",
          fillBlankMatchMode: "exact",
        },
        order: 2,
        rubric: null,
      },
    ];

    const now = new Date();
    const attempt = await attemptRepo.create(ctx, {
      examId: ids.examId,
      enrollmentId,
      candidateId: ids.candidateId,
      attemptNo: 2,
      status: "in_progress",
      questionSnapshot: frozen,
      answers: [],
      startedAt: now,
      deadlineAt: new Date(now.getTime() + 3600000),
      lastActivityAt: now,
    });

    // Reconstruction: brand-new pool + repo instance reads durable JSONB.
    const conn = await createDatabase(databaseUrl!, schemaName!);
    try {
      const freshRepo = createAttemptRepo(conn.db);
      const read = await freshRepo.findById(ctx, attempt.id);

      expect(read).not.toBeNull();
      expect(read!.questionSnapshot.map((q) => q.originalQuestionId)).toEqual([
        "q2",
        "q3",
        "q1",
      ]);
      expect(read!.questionSnapshot.map((q) => q.order)).toEqual([0, 1, 2]);
      expect(read!.questionSnapshot[0]!.options.map((o) => o.id)).toEqual([
        "e",
        "d",
      ]);
      expect(read!.questionSnapshot[2]!.options.map((o) => o.id)).toEqual([
        "b",
        "c",
        "a",
      ]);
      // Identity fields survive the round-trip unchanged.
      expect(read!.questionSnapshot[2]!.standardAnswer).toBe("b");
      expect(read!.questionSnapshot[2]!.score).toBe(34);
    } finally {
      await conn.sql.end();
    }
  });

  it("findByExamAndCandidate returns attempts for exam+candidate", async () => {
    const found = await attemptRepo.findByExamAndCandidate(
      ctx,
      ids.examId,
      ids.candidateId,
    );
    expect(found.length).toBeGreaterThanOrEqual(1);
    expect(found[0]!.attemptNo).toBe(1);
  });

  describe("listDeadlineCandidates", () => {
    it("returns in_progress attempts whose deadlineAt <= before", async () => {
      const orgL = randomUUID();
      const idsL = makeIds();
      const ctxL = createContext(orgL);
      await seedBaseData(db, orgL, idsL);
      const enrL = await enrollmentRepo.create(ctxL, {
        examId: idsL.examId,
        candidateId: idsL.candidateId,
        status: "started",
        attemptCount: 1,
      });
      const pastDeadline = new Date(Date.now() - 60_000);
      await attemptRepo.create(ctxL, {
        examId: idsL.examId,
        enrollmentId: enrL.id,
        candidateId: idsL.candidateId,
        attemptNo: 1,
        status: "in_progress",
        questionSnapshot: [],
        answers: [],
        startedAt: new Date(Date.now() - 3600_000),
        deadlineAt: pastDeadline,
        lastActivityAt: new Date(),
      });

      const before = new Date();
      const found = await attemptRepo.listDeadlineCandidates(ctxL, before);

      expect(found.some((a) => a.enrollmentId === enrL.id)).toBe(true);
      const ours = found.find((a) => a.enrollmentId === enrL.id)!;
      expect(ours.status).toBe("in_progress");
    });

    it("returns disrupted attempts whose deadlineAt <= before", async () => {
      const orgD = randomUUID();
      const idsD = makeIds();
      const ctxD = createContext(orgD);
      await seedBaseData(db, orgD, idsD);
      const enrD = await enrollmentRepo.create(ctxD, {
        examId: idsD.examId,
        candidateId: idsD.candidateId,
        status: "started",
        attemptCount: 1,
      });
      await createDisruptedAttempt(db, attemptRepo, ctxD, {
        examId: idsD.examId,
        enrollmentId: enrD.id,
        candidateId: idsD.candidateId,
        attemptNo: 1,
        startedAt: new Date(Date.now() - 3600_000),
        deadlineAt: new Date(Date.now() - 60_000),
        lastActivityAt: new Date(),
      });

      const before = new Date();
      const found = await attemptRepo.listDeadlineCandidates(ctxD, before);

      expect(found.some((a) => a.enrollmentId === enrD.id)).toBe(true);
      const ours = found.find((a) => a.enrollmentId === enrD.id)!;
      expect(ours.status).toBe("disrupted");
    });

    it("does NOT return attempts whose deadlineAt is still in the future", async () => {
      const orgF = randomUUID();
      const idsF = makeIds();
      const ctxF = createContext(orgF);
      await seedBaseData(db, orgF, idsF);
      const enrF = await enrollmentRepo.create(ctxF, {
        examId: idsF.examId,
        candidateId: idsF.candidateId,
        status: "started",
        attemptCount: 1,
      });
      await attemptRepo.create(ctxF, {
        examId: idsF.examId,
        enrollmentId: enrF.id,
        candidateId: idsF.candidateId,
        attemptNo: 1,
        status: "in_progress",
        questionSnapshot: [],
        answers: [],
        startedAt: new Date(),
        deadlineAt: new Date(Date.now() + 3600_000),
        lastActivityAt: new Date(),
      });

      const before = new Date();
      const found = await attemptRepo.listDeadlineCandidates(ctxF, before);

      expect(found.some((a) => a.enrollmentId === enrF.id)).toBe(false);
    });

    it("does NOT return submitted / graded / voided attempts even if deadline passed", async () => {
      const orgS = randomUUID();
      const idsS = makeIds();
      const ctxS = createContext(orgS);
      await seedBaseData(db, orgS, idsS);
      const enrS = await enrollmentRepo.create(ctxS, {
        examId: idsS.examId,
        candidateId: idsS.candidateId,
        status: "started",
        attemptCount: 1,
      });
      const pastDeadline = new Date(Date.now() - 60_000);
      let nextNo = 2;
      // Non-autosubmittable statuses (#542 vocabulary): `grading` no longer
      // exists, `queued` is the reserved never-entered state.
      for (const status of [
        "submitted",
        "queued",
        "graded",
        "voided",
      ] as const) {
        await attemptRepo.create(ctxS, {
          examId: idsS.examId,
          enrollmentId: enrS.id,
          candidateId: idsS.candidateId,
          attemptNo: nextNo++,
          status,
          questionSnapshot: [],
          answers: [],
          startedAt: new Date(Date.now() - 3600_000),
          deadlineAt: pastDeadline,
          lastActivityAt: new Date(),
          ...(status === "graded"
            ? {
                gradingResult: [
                  {
                    questionId: "q1",
                    score: 0,
                    maxScore: 10,
                    correct: false,
                    candidateAnswer: null,
                    standardAnswer: "a",
                  },
                ],
                score: 0,
                passed: false,
                gradedAt: new Date(),
              }
            : {}),
        });
      }

      const before = new Date();
      const found = await attemptRepo.listDeadlineCandidates(ctxS, before);
      const ours = found.filter((a) => a.enrollmentId === enrS.id);
      expect(ours).toEqual([]);
    });

    it("respects tenant boundary (does not leak other orgs)", async () => {
      const orgA = randomUUID();
      const orgB = randomUUID();
      const idsA = makeIds();
      const idsB = makeIds();
      const ctxA = createContext(orgA);
      const ctxB = createContext(orgB);
      await seedBaseData(db, orgA, idsA);
      await seedBaseData(db, orgB, idsB);
      const enrA = await enrollmentRepo.create(ctxA, {
        examId: idsA.examId,
        candidateId: idsA.candidateId,
        status: "started",
        attemptCount: 1,
      });
      await attemptRepo.create(ctxA, {
        examId: idsA.examId,
        enrollmentId: enrA.id,
        candidateId: idsA.candidateId,
        attemptNo: 1,
        status: "in_progress",
        questionSnapshot: [],
        answers: [],
        startedAt: new Date(Date.now() - 3600_000),
        deadlineAt: new Date(Date.now() - 60_000),
        lastActivityAt: new Date(),
      });

      const found = await attemptRepo.listDeadlineCandidates(ctxB, new Date());
      expect(found.some((a) => a.enrollmentId === enrA.id)).toBe(false);
    });

    // T5 (NEW — the bug scenario): attempt whose per-attempt deadlineAt is in
    // the FUTURE but whose exam window (closeAt) has CLOSED must be selected.
    // Before the Join-Exam fix this attempt was missed by the scanner.
    it("returns attempts whose deadlineAt is future but exam.closeAt has passed (exam-window-closed)", async () => {
      const orgW = randomUUID();
      const idsW = makeIds();
      const ctxW = createContext(orgW);
      // Seed with a CLOSED exam window (closeAt in the past).
      await seedBaseData(db, orgW, idsW);
      await db
        .update(schema.exams)
        .set({ closeAt: new Date(Date.now() - 60_000) })
        .where(eq(schema.exams.id, idsW.examId));
      const enrW = await enrollmentRepo.create(ctxW, {
        examId: idsW.examId,
        candidateId: idsW.candidateId,
        status: "started",
        attemptCount: 1,
      });
      // Per-attempt deadline is still in the FUTURE.
      await attemptRepo.create(ctxW, {
        examId: idsW.examId,
        enrollmentId: enrW.id,
        candidateId: idsW.candidateId,
        attemptNo: 1,
        status: "in_progress",
        questionSnapshot: [],
        answers: [],
        startedAt: new Date(Date.now() - 3600_000),
        deadlineAt: new Date(Date.now() + 3600_000),
        lastActivityAt: new Date(),
      });

      const before = new Date();
      const found = await attemptRepo.listDeadlineCandidates(ctxW, before);

      // Canonical expiry = min(closeAt past, deadlineAt future) = closeAt past
      // => expired. Discovery predicate (deadlineAt IS NOT NULL AND
      // (deadlineAt<=now OR closeAt<=now)) must select it.
      expect(found.some((a) => a.enrollmentId === enrW.id)).toBe(true);
    });

    // T6 (P0-C1 defensive recovery coverage): NULL per-attempt deadline
    // attempts are schema-admissible but protocol-unreachable
    // (ACTIVE-DEADLINE-001). The defensive fallback gives them
    // EffectiveDeadline = exam.closeAt, so discovery MUST select them once the
    // exam window closes — CanonicalExpired <=> ScannerCandidate over the full
    // scanner-eligible domain (reachable + defensive NULL). This is recovery
    // coverage, not a Phase-1 timing mode.
    it("returns NULL-deadline attempts once exam.closeAt <= now (defensive recovery coverage)", async () => {
      const orgN = randomUUID();
      const idsN = makeIds();
      const ctxN = createContext(orgN);
      await seedBaseData(db, orgN, idsN);
      // Close the exam window. Under the defensive fallback a NULL per-attempt
      // deadline falls back to exam.closeAt, so this (protocol-unreachable)
      // attempt is canonically expired and MUST be a scanner candidate so it
      // cannot stay active forever.
      await db
        .update(schema.exams)
        .set({ closeAt: new Date(Date.now() - 60_000) })
        .where(eq(schema.exams.id, idsN.examId));
      const enrN = await enrollmentRepo.create(ctxN, {
        examId: idsN.examId,
        candidateId: idsN.candidateId,
        status: "started",
        attemptCount: 1,
      });
      await attemptRepo.create(ctxN, {
        examId: idsN.examId,
        enrollmentId: enrN.id,
        candidateId: idsN.candidateId,
        attemptNo: 1,
        status: "in_progress",
        questionSnapshot: [],
        answers: [],
        startedAt: new Date(Date.now() - 3600_000),
        deadlineAt: null,
        lastActivityAt: new Date(),
      });

      const before = new Date();
      const found = await attemptRepo.listDeadlineCandidates(ctxN, before);

      expect(found.some((a) => a.enrollmentId === enrN.id)).toBe(true);
    });

    // T6b (P0-C1 defensive recovery, negative): NULL-deadline attempt whose
    // exam window is still OPEN is NOT canonically expired via the defensive
    // fallback (EffectiveDeadline = closeAt > now) and therefore MUST NOT be a
    // scanner candidate.
    it("does NOT return NULL-deadline attempts while exam.closeAt > now (defensive recovery, negative)", async () => {
      const orgF = randomUUID();
      const idsF = makeIds();
      const ctxF = createContext(orgF);
      await seedBaseData(db, orgF, idsF);
      // Exam window far in the future — default seeded closeAt is future.
      const enrF = await enrollmentRepo.create(ctxF, {
        examId: idsF.examId,
        candidateId: idsF.candidateId,
        status: "started",
        attemptCount: 1,
      });
      await attemptRepo.create(ctxF, {
        examId: idsF.examId,
        enrollmentId: enrF.id,
        candidateId: idsF.candidateId,
        attemptNo: 1,
        status: "in_progress",
        questionSnapshot: [],
        answers: [],
        startedAt: new Date(Date.now() - 3600_000),
        deadlineAt: null,
        lastActivityAt: new Date(),
      });

      const before = new Date();
      const found = await attemptRepo.listDeadlineCandidates(ctxF, before);

      expect(found.some((a) => a.enrollmentId === enrF.id)).toBe(false);
    });
  });

  describe("countUnresolvedByExam", () => {
    it("counts only unresolved attempt statuses", async () => {
      const orgU = randomUUID();
      const idsU = makeIds();
      const ctxU = createContext(orgU);
      await seedBaseData(db, orgU, idsU);
      const examId = idsU.examId;

      async function makeAttempt(status: string, attemptNo: number) {
        const uid = randomUUID();
        const candId = randomUUID();
        const now = new Date();
        await db.insert(schema.users).values({
          id: uid,
          organizationId: orgU,
          username: `cand-${uid.slice(0, 8)}`,
          passwordHash: "hash",
          name: `Cand-${attemptNo}`,
          role: "Candidate",
          isActive: true,
          createdAt: now,
          updatedAt: now,
        });
        await db.insert(schema.candidateProfiles).values({
          id: candId,
          organizationId: orgU,
          userId: uid,
          fields: {},
        });
        const enr = await enrollmentRepo.create(ctxU, {
          examId,
          candidateId: candId,
          status: "started",
          attemptCount: attemptNo,
        });
        if (status === "disrupted") {
          return createDisruptedAttempt(db, attemptRepo, ctxU, {
            examId,
            enrollmentId: enr.id,
            candidateId: candId,
            attemptNo,
            startedAt: new Date(),
            deadlineAt: new Date(Date.now() + 3600_000),
            lastActivityAt: new Date(),
          });
        }
        return attemptRepo.create(ctxU, {
          examId,
          enrollmentId: enr.id,
          candidateId: candId,
          attemptNo,
          status: status as never,
          questionSnapshot: [],
          answers: [],
          startedAt: new Date(),
          deadlineAt: new Date(Date.now() + 3600_000),
          lastActivityAt: new Date(),
          ...(status === "graded" ? { score: 88, passed: true } : {}),
        });
      }

      await makeAttempt("queued", 1);
      await makeAttempt("in_progress", 2);
      await makeAttempt("disrupted", 3);
      await makeAttempt("submitted", 4);
      await makeAttempt("graded", 6);
      await makeAttempt("voided", 7);

      // Unresolved = queued/in_progress/disrupted/submitted (#542 removed the
      // unreachable `grading` from the unresolved set — the DB cannot hold it).
      const count = await attemptRepo.countUnresolvedByExam(ctxU, examId);
      expect(count).toBe(4);
      // The combined availability projection is one round trip and must agree
      // with the two dedicated predicates for every inserted status.
      expect(
        await attemptRepo.countResultsAvailabilityByExam(ctxU, examId),
      ).toEqual({
        gradedCount: 1,
        unresolvedCount: count,
      });
    });

    it("returns 0 when only finalized attempts exist", async () => {
      const orgU = randomUUID();
      const idsU = makeIds();
      const ctxU = createContext(orgU);
      await seedBaseData(db, orgU, idsU);
      const examId = idsU.examId;

      const enr = await enrollmentRepo.create(ctxU, {
        examId,
        candidateId: idsU.candidateId,
        status: "started",
        attemptCount: 1,
      });
      await attemptRepo.create(ctxU, {
        examId,
        enrollmentId: enr.id,
        candidateId: idsU.candidateId,
        attemptNo: 1,
        status: "graded",
        questionSnapshot: [],
        answers: [],
        startedAt: new Date(),
        deadlineAt: new Date(Date.now() + 3600_000),
        lastActivityAt: new Date(),
      });

      const count = await attemptRepo.countUnresolvedByExam(ctxU, examId);
      expect(count).toBe(0);
      // A graded row without a score is not a graded result for either
      // predicate (score IS NOT NULL is part of the authority).
      expect(
        await attemptRepo.countResultsAvailabilityByExam(ctxU, examId),
      ).toEqual({ gradedCount: 0, unresolvedCount: 0 });
    });
  });
});

describe("enrollmentRepo custom methods", () => {
  let db: Database;
  let cleanup: () => Promise<void>;
  let enrollmentRepo: ReturnType<typeof createEnrollmentRepo>;
  let ctx: RequestContext;
  let ids: SeedIds;
  const orgId = randomUUID();

  beforeAll(async () => {
    const result = await getIsolatedTestDb("db-enrollment");
    db = result.db;
    cleanup = result.cleanup;
    ids = makeIds();
    enrollmentRepo = createEnrollmentRepo(db);
    ctx = createContext(orgId);

    await seedBaseData(db, orgId, ids);
  }, 30_000);

  afterAll(async () => {
    await cleanup();
  }, 30_000);

  it("findByExamAndCandidate returns enrollment", async () => {
    await enrollmentRepo.create(ctx, {
      examId: ids.examId,
      candidateId: ids.candidateId,
      status: "assigned",
      attemptCount: 0,
    });

    const found = await enrollmentRepo.findByExamAndCandidate(
      ctx,
      ids.examId,
      ids.candidateId,
    );
    expect(found).toBeDefined();
    expect(found!.candidateId).toBe(ids.candidateId);
  });

  it("findByExamAndCandidate returns null when not found", async () => {
    const orgId2 = randomUUID();
    const ids2 = makeIds();
    const ctx2 = createContext(orgId2);
    await seedBaseData(db, orgId2, ids2);
    const found = await enrollmentRepo.findByExamAndCandidate(
      ctx2,
      ids2.examId,
      ids2.candidateId,
    );
    expect(found).toBeNull();
  });

  it("findByCandidate returns all enrollments for candidate", async () => {
    const found = await enrollmentRepo.findByCandidate(ctx, ids.candidateId);
    expect(found.length).toBeGreaterThanOrEqual(1);
  });
});
