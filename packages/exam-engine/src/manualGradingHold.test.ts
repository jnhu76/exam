import { noAnswerReceiptStore } from "./attemptMutation.testHelpers.js";
import { describe, expect, it } from "vitest";
import { InvalidStateTransitionError } from "@exam/domain";
import type {
  AttemptGradingEntry,
  Exam,
  ExamAttempt,
  ExamEnrollment,
  QuestionSnapshot,
} from "@exam/domain";
import type {
  AttemptRepository,
  EnrollmentRepository,
} from "./attemptCommands.js";
import type { ExamRepository } from "./examCommands.js";
import type { GradingWorksetRepository } from "./gradingWorkset.js";
import { submitAttempt } from "./attemptCommands.js";
import type { SubmitInterruptionResolution } from "./restoreInterruption.js";
import type {
  InterruptionEpisodeRepository,
  InterruptionEventRepository,
} from "./interruptionRepositories.js";

const stubEpisodeRepo: InterruptionEpisodeRepository = {
  create: async () => ({ id: "stub" }) as never,
  findById: async () => null,
  findByAttemptForUpdate: async () => null,
  findLatestByAttempt: async () => null,
};
const stubEventRepo: InterruptionEventRepository = {
  insert: async (input) => ({ id: "stub-event", ...input }) as never,
  findDetected: async () => null,
  findOutcome: async () => null,
  findLatestOutcomeByAttempt: async () => null,
};
const noneResolution: SubmitInterruptionResolution = {
  mode: "none",
  episodeRepo: stubEpisodeRepo,
  eventRepo: stubEventRepo,
};
import {
  finalizeGrading,
  gradeAttemptIdempotent,
  computeGradingResult,
} from "./grading.js";
import { lockEnrollmentAndAttempt } from "./lockSeam.js";

/**
 * P3-L0-2C — Manual-Grading Hold Lifecycle Closure (RED tests).
 *
 * Proves the protocol invariant (docs/architecture/exam-runtime.md §3.3, §4.2):
 *
 *   pure objective:      in_progress → submitted → graded + auto_graded
 *   text_response/mixed: in_progress → submitted + pending_manual
 *                        → (completeManualGrading) → graded + fully_graded
 *
 * Universal invariant:
 *   gradingStatus === "pending_manual"
 *     => attemptStatus must NOT advance to "graded"
 *        through the automatic grading finalization path.
 *
 * These tests FAIL against the historical implementation, which
 * unconditionally writes status="graded" inside finalizeGrading for
 * every attempt and only afterwards derives gradingStatus. They drive
 * the corrective closure: classify at submit/freeze time, branch
 * orchestration on authoritative gradingStatus, and guard the engine
 * finalization boundary.
 */

// ── fixtures ───────────────────────────────────────────────────────

/**
 * P3-FORMAL-P0-D2 test helper: mints a genuine capability via the canonical seam.
 */
async function mintCap(
  enrollmentRepo: EnrollmentRepository,
  attemptRepo: AttemptRepository,
  attemptId: string,
) {
  return lockEnrollmentAndAttempt(enrollmentRepo, attemptRepo, attemptId);
}

function makeExam(overrides: Partial<Exam> = {}): Exam {
  return {
    id: "exam-1",
    organizationId: "org-1",
    title: "Exam",
    description: "",
    courseId: "course-1",
    status: "open",
    timingMode: "timed_window",
    durationMinutes: 60,
    openAt: new Date("2026-06-01T00:00:00Z"),
    closeAt: new Date("2026-06-02T00:00:00Z"),
    passingScore: 6,
    totalScore: 10,
    questionSelectionMode: "manual",
    questionIds: ["q1"],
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
    latestStartOffsetMinutes: null,
    minSubmitAfterStartMinutes: null,
    resultPublicationMode: "immediate",
    resultsPublishedAt: null,
    syncStartedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function objectiveSnapshot(
  id: string,
  score: number,
  standardAnswer: unknown = "a",
): QuestionSnapshot {
  return {
    originalQuestionId: id,
    type: "single_choice",
    content: "Objective question",
    contentDocument: null,
    answerMode: null,
    attachments: [],
    options: [],
    standardAnswer,
    score,
    gradingRule: {
      multiSelectScoring: "all_correct_full",
      fillBlankMatchMode: "exact",
    },
    order: 0,
    rubric: null,
  };
}

function textResponseSnapshot(id: string, score: number): QuestionSnapshot {
  return {
    originalQuestionId: id,
    type: "text_response",
    content: "Subjective question",
    contentDocument: null,
    answerMode: null,
    attachments: [],
    options: [],
    // Protocol §1.4: standardAnswer is optional/null for text_response;
    // subjectivity is determined by QuestionType, not standardAnswer.
    standardAnswer: null,
    score,
    gradingRule: {
      multiSelectScoring: "all_correct_full",
      fillBlankMatchMode: "exact",
    },
    order: 0,
    rubric: "按逻辑完整性、关键概念、论证质量给分",
  };
}

function makeAttempt(overrides: Partial<ExamAttempt> = {}): ExamAttempt {
  return {
    id: "attempt-1",
    organizationId: "org-1",
    examId: "exam-1",
    enrollmentId: "enrollment-1",
    candidateId: "candidate-1",
    attemptNo: 1,
    status: "in_progress",
    questionSnapshot: [objectiveSnapshot("q1", 10)],
    answers: [
      { questionId: "q1", answer: "a", version: 1, savedAt: new Date() },
    ],
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function makeEnrollment(
  overrides: Partial<ExamEnrollment> = {},
): ExamEnrollment {
  return {
    id: "enrollment-1",
    organizationId: "org-1",
    examId: "exam-1",
    candidateId: "candidate-1",
    status: "started",
    attemptCount: 1,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function makeRepos(
  attempt: ExamAttempt,
  exam: Exam = makeExam(),
  enrollment: ExamEnrollment = makeEnrollment(),
) {
  let storedAttempt = attempt;
  let storedEnrollment = enrollment;
  const examRepo: ExamRepository = {
    findById: () => exam,
    findByIdForUpdate: () => exam,
    findByIdForShare: () => exam,
    update: () => exam,
  };
  const attemptRepo: AttemptRepository = {
    findById: () => storedAttempt,
    findByIdForUpdate: () => storedAttempt,
    findActiveByEnrollment: () => null,
    findByEnrollmentAndAttemptNo: () => null,
    create: () => storedAttempt,
    update: (_id, data) => {
      storedAttempt = { ...storedAttempt, ...data };
      return storedAttempt;
    },
    ...noAnswerReceiptStore(),
    refreshLastActivityIfInProgress: (_id, now) => {
      if (storedAttempt.status !== "in_progress") return null;
      storedAttempt = { ...storedAttempt, lastActivityAt: now };
      return storedAttempt;
    },
  };
  const enrollmentRepo: EnrollmentRepository = {
    findByExamAndCandidate: () => storedEnrollment,
    findByExamAndCandidateForUpdate: () => storedEnrollment,
    create: () => storedEnrollment,
    update: (_id, data) => {
      storedEnrollment = { ...storedEnrollment, ...data };
      return storedEnrollment;
    },
  };
  // Slice 4: finalizeGrading aggregates from the workset. The stub must:
  //  - store entries materialized by submitAttempt (bulkCreate) so mixed /
  //    text_response holds see pending_manual entries, and
  //  - for pure-objective attempts that reach finalizeGrading directly (no
  //    submit in the test), synthesize completed_auto entries from the
  //    canonical auto-grader output.
  const worksetStore = new Map<string, AttemptGradingEntry[]>();
  const gradingWorksetRepo: GradingWorksetRepository = {
    findByAttempt: async (id) => {
      const stored = worksetStore.get(id);
      if (stored) return stored.map((e) => ({ ...e }));
      if (id !== storedAttempt.id) return [];
      // Only synthesize for already-submitted/graded attempts (pure-objective
      // finalize path). For in_progress/disrupted, return [] so submitAttempt's
      // fresh-freeze precondition (zero entries) passes.
      if (
        storedAttempt.status === "in_progress" ||
        storedAttempt.status === "disrupted"
      )
        return [];
      const r = computeGradingResult(storedAttempt, makeExam(), new Date());
      return r.questionResults.map((qr) => ({
        id: `entry-${qr.questionId}`,
        organizationId: storedAttempt.organizationId,
        attemptId: storedAttempt.id,
        questionId: qr.questionId,
        gradingMode: "auto" as const,
        status: "completed_auto" as const,
        maxScore: qr.maxScore,
        earnedScore: qr.score,
        candidateAnswer: qr.candidateAnswer,
        standardAnswer: qr.standardAnswer,
        correct: qr.correct,
        comment: "",
        gradedBy: null,
        gradedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      }));
    },
    findByAttemptAndQuestion: async () => null,
    bulkCreate: async (inputs) => {
      const rows = inputs.map((inp) => ({
        id: `entry-${inp.questionId}`,
        organizationId: storedAttempt.organizationId,
        attemptId: inp.attemptId,
        questionId: inp.questionId,
        gradingMode: inp.gradingMode,
        status: inp.status,
        maxScore: inp.maxScore,
        earnedScore: inp.earnedScore,
        candidateAnswer: inp.candidateAnswer,
        standardAnswer: inp.standardAnswer,
        correct: inp.correct,
        comment: "",
        gradedBy: null,
        gradedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      }));
      worksetStore.set(inputs[0]?.attemptId ?? storedAttempt.id, rows);
    },
    completeManualEntry: async () => null,
    countPendingManualForAttempt: async (id) => {
      const rows = worksetStore.get(id) ?? [];
      return rows.filter(
        (e) => e.gradingMode === "manual" && e.status === "pending_manual",
      ).length;
    },
  };
  return {
    examRepo,
    attemptRepo,
    enrollmentRepo,
    gradingWorksetRepo,
    getAttempt: () => storedAttempt,
    getEnrollment: () => storedEnrollment,
  };
}

const NOW = new Date("2026-06-01T12:00:00Z");

// ── A. Mixed manual submit hold ───────────────────────────────────

describe("mixed objective + text_response submit hold", () => {
  it("submitAttempt establishes gradingStatus=pending_manual at the freeze barrier", async () => {
    // Frozen snapshot: objective true_false + text_response.
    const mixedSnapshot = [
      {
        ...objectiveSnapshot("q-obj", 5, true),
        type: "true_false" as const,
      },
      textResponseSnapshot("q-text", 5),
    ];
    const attempt = makeAttempt({
      questionSnapshot: mixedSnapshot,
      answers: [
        { questionId: "q-obj", answer: true, version: 1, savedAt: NOW },
        {
          questionId: "q-text",
          answer: "主观文本答案",
          version: 1,
          savedAt: NOW,
        },
      ],
    });
    const repos = makeRepos(attempt);

    const submitted = await submitAttempt(
      repos.attemptRepo,
      repos.gradingWorksetRepo,
      "attempt-1",
      NOW,
      { source: "candidate", resolution: noneResolution },
    );

    // Protocol §4.2 step 6/8: submit freeze barrier sets BOTH the lifecycle
    // status AND the authoritative gradingStatus.
    expect(submitted.status).toBe("submitted");
    expect(submitted.gradingStatus).toBe("pending_manual");
  });

  it("does NOT auto-finalize a mixed attempt to status=graded", async () => {
    const mixedSnapshot = [
      {
        ...objectiveSnapshot("q-obj", 5, true),
        type: "true_false" as const,
      },
      textResponseSnapshot("q-text", 5),
    ];
    const attempt = makeAttempt({
      questionSnapshot: mixedSnapshot,
      answers: [
        { questionId: "q-obj", answer: true, version: 1, savedAt: NOW },
        {
          questionId: "q-text",
          answer: "主观文本答案",
          version: 1,
          savedAt: NOW,
        },
      ],
    });
    const repos = makeRepos(attempt);

    await submitAttempt(
      repos.attemptRepo,
      repos.gradingWorksetRepo,
      "attempt-1",
      NOW,
      { source: "candidate", resolution: noneResolution },
    );

    // After submit, the attempt MUST rest at submitted + pending_manual.
    // The historical bug advanced to graded in the same submit transaction.
    expect(repos.getAttempt().status).toBe("submitted");
    expect(repos.getAttempt().gradingStatus).toBe("pending_manual");
  });
});

// ── B. Pure text_response submit hold ─────────────────────────────

describe("pure text_response submit hold", () => {
  it("a pure text_response attempt holds at submitted + pending_manual", async () => {
    const textOnly = makeAttempt({
      questionSnapshot: [textResponseSnapshot("q-text", 10)],
      answers: [
        {
          questionId: "q-text",
          answer: "纯主观题答案",
          version: 1,
          savedAt: NOW,
        },
      ],
    });
    const repos = makeRepos(textOnly);

    const submitted = await submitAttempt(
      repos.attemptRepo,
      repos.gradingWorksetRepo,
      "attempt-1",
      NOW,
      { source: "candidate", resolution: noneResolution },
    );

    expect(submitted.status).toBe("submitted");
    expect(submitted.gradingStatus).toBe("pending_manual");
    expect(repos.getAttempt().status).toBe("submitted");
  });
});

// ── C. Pure-objective regression ──────────────────────────────────

describe("pure-objective inline auto-grade regression", () => {
  it("a pure-objective attempt still grades inline to graded + auto_graded", async () => {
    const objectiveOnly = makeAttempt({
      questionSnapshot: [objectiveSnapshot("q1", 10, "a")],
      answers: [{ questionId: "q1", answer: "a", version: 1, savedAt: NOW }],
    });
    const repos = makeRepos(objectiveOnly);

    // Submit then finalize via the synchronous objective path.
    await submitAttempt(
      repos.attemptRepo,
      repos.gradingWorksetRepo,
      "attempt-1",
      NOW,
      { source: "candidate", resolution: noneResolution },
    );
    const result = computeGradingResult(repos.getAttempt(), makeExam(), NOW);
    const cap = await mintCap(
      repos.enrollmentRepo,
      repos.attemptRepo,
      "attempt-1",
    );
    await finalizeGrading(
      repos.enrollmentRepo,
      repos.attemptRepo,
      repos.examRepo,
      repos.gradingWorksetRepo,
      cap,
      NOW,
    );

    expect(repos.getAttempt().status).toBe("graded");
    expect(repos.getAttempt().gradingStatus).toBe("auto_graded");
  });
});

// ── E. Terminal finalization guard (engine boundary) ──────────────

describe("finalizeGrading terminal guard on pending_manual", () => {
  it("refuses to advance a pending_manual attempt to graded via finalizeGrading", async () => {
    // Pre-conditions: the freeze barrier already established the authoritative
    // pending_manual classification, AND the grading workset is fully
    // TERMINAL (as after gradeQuestion completed the manual entries) so the
    // pending_manual guard is the ONLY mechanism that can reject. With a
    // non-terminal workset the aggregator would throw first and this row
    // could not attribute its rejection to the guard.
    const submittedPendingManual = makeAttempt({
      status: "submitted",
      gradingStatus: "pending_manual",
      submittedAt: NOW,
      submissionReason: "manual",
      submittedAnswers: {
        schemaVersion: 1 as const,
        answers: [
          { questionId: "q-text", value: "主观答案" },
          { questionId: "q-obj", value: true },
        ],
      },
      questionSnapshot: [
        {
          ...objectiveSnapshot("q-obj", 5, true),
          type: "true_false" as const,
        },
        textResponseSnapshot("q-text", 5),
      ],
    });
    const repos = makeRepos(submittedPendingManual);

    // Terminal workset: objective entry completed_auto, manual entry
    // completed_manual — exactly what the manual path leaves behind.
    await repos.gradingWorksetRepo.bulkCreate([
      {
        attemptId: "attempt-1",
        questionId: "q-obj",
        gradingMode: "auto",
        status: "completed_auto",
        maxScore: 5,
        earnedScore: 5,
        candidateAnswer: true,
        standardAnswer: true,
        correct: true,
      },
      {
        attemptId: "attempt-1",
        questionId: "q-text",
        gradingMode: "manual",
        status: "completed_manual",
        maxScore: 5,
        earnedScore: 3,
        candidateAnswer: "主观答案",
        standardAnswer: null,
        correct: false,
      },
    ]);

    // The engine boundary must fail closed (or return a non-finalized
    // outcome). It must NOT write graded + pending_manual.
    const cap = await mintCap(
      repos.enrollmentRepo,
      repos.attemptRepo,
      "attempt-1",
    );
    await expect(
      finalizeGrading(
        repos.enrollmentRepo,
        repos.attemptRepo,
        repos.examRepo,
        repos.gradingWorksetRepo,
        cap,
        NOW,
      ),
    ).rejects.toThrow(InvalidStateTransitionError);

    expect(repos.getAttempt().status).toBe("submitted");
    expect(repos.getAttempt().gradingStatus).toBe("pending_manual");
  });

  it("gradeAttemptIdempotent does not advance a pending_manual attempt", async () => {
    const submittedPendingManual = makeAttempt({
      status: "submitted",
      gradingStatus: "pending_manual",
      submittedAt: NOW,
      submissionReason: "manual",
      submittedAnswers: {
        schemaVersion: 1 as const,
        answers: [{ questionId: "q-text", value: "主观答案" }],
      },
      questionSnapshot: [textResponseSnapshot("q-text", 10)],
    });
    const repos = makeRepos(submittedPendingManual);

    const cap = await mintCap(
      repos.enrollmentRepo,
      repos.attemptRepo,
      "attempt-1",
    );
    await expect(
      gradeAttemptIdempotent(
        repos.examRepo,
        repos.enrollmentRepo,
        repos.attemptRepo,
        repos.gradingWorksetRepo,
        cap,
        NOW,
      ),
    ).resolves.toBeDefined();

    expect(repos.getAttempt().status).toBe("submitted");
    expect(repos.getAttempt().gradingStatus).toBe("pending_manual");
  });
  // The former test-only `gradeAttempt` wrapper row added nothing here: its
  // fail-closed rejection is the finalizeGrading guard row above, and its
  // no-advance outcome is the gradeAttemptIdempotent row.
});
