import type {
  AttemptGradingEntry,
  AttemptTimingPolicySnapshot,
  Exam,
  ExamAttempt,
  ExamEnrollment,
  InterruptionTimePolicy,
  RequestContext,
} from "@exam/domain";
import type { TenantContext } from "@exam/db/types";
import type { createExamRepo } from "@exam/db/repository/examRepo";
import type { createExamAdmissionRepo } from "@exam/db/repository/examAdmissionRepo";
import type { ExamAdmissionRepository } from "@exam/exam-engine";
import type { createAttemptRepo } from "@exam/db/repository/attemptRepo";
import type { createEnrollmentRepo } from "@exam/db/repository/enrollmentRepo";
import type { createAttemptGradingEntryRepo } from "@exam/db/repository/attemptGradingEntryRepo";
import type { createAttemptInterruptionRepo } from "@exam/db/repository/attemptInterruptionRepo";
import type { createAttemptInterruptionEventRepo } from "@exam/db/repository/attemptInterruptionEventRepo";
import type { createAttemptTimeAdjustmentRepo } from "@exam/db/repository/attemptTimeAdjustmentRepo";
import type { createIncidentRepo } from "@exam/db/repository/incidentRepo";
import type {
  ExamRepository,
  AttemptRepository,
  EnrollmentRepository,
  GradingWorksetRepository,
  IncidentGrantValidator,
  InterruptionEpisodeRepository,
  InterruptionEventRepository,
  TimeAdjustmentRepository,
} from "@exam/exam-engine";
import { canonicalAnswerIdentity } from "@exam/exam-engine";

/**
 * Adapts the DB exam repo to the ExamRepository interface expected by
 * the exam-engine command functions, binding the request context.
 */
export function createExamRepoAdapter(
  repo: ReturnType<typeof createExamRepo>,
  ctx: TenantContext | RequestContext,
): ExamRepository {
  return {
    findById: async (examId) =>
      (await repo.findById(ctx, examId)) as Exam | null,
    findByIdForUpdate: async (examId) =>
      (await repo.findByIdForUpdate(ctx, examId)) as Exam | null,
    findByIdForShare: async (examId) =>
      (await repo.findByIdForShare(ctx, examId)) as Exam | null,
    // EXSEM-014: the engine funnel is the ONLY writer of the exam lifecycle
    // column, so this adapter goes through the named lifecycle-state seam.
    update: async (examId, data) =>
      (await repo.updateIncludingLifecycleState(
        ctx,
        examId,
        data as Parameters<typeof repo.updateIncludingLifecycleState>[2],
      )) as Exam | null,
  };
}

/**
 * Flattens the engine-side {@link ExamAttempt.interruptionTimingPolicySnapshot}
 * projection into the four raw snapshot columns the DB row expects on insert.
 *
 * I2 wires attempt creation to populate the snapshot; the engine command
 * works in terms of the nested domain projection, while the DB insert row
 * carries the explicit columns (`interruptionPolicySnapshotVersion`,
 * `interruptionTimePolicySnapshot`,
 * `interruptionGracePerIncidentSecondsSnapshot`,
 * `interruptionGracePerAttemptSecondsSnapshot`). This translation lives in the
 * adapter layer so the engine never imports Drizzle row shapes.
 */
function flattenInterruptionSnapshotForCreate(
  input: Parameters<AttemptRepository["create"]>[0],
): Record<string, unknown> {
  const { interruptionTimingPolicySnapshot, ...rest } = input;
  if (interruptionTimingPolicySnapshot == null) {
    return rest;
  }
  return {
    ...rest,
    interruptionPolicySnapshotVersion:
      interruptionTimingPolicySnapshot.schemaVersion,
    interruptionTimePolicySnapshot: interruptionTimingPolicySnapshot.policy,
    interruptionGracePerIncidentSecondsSnapshot:
      interruptionTimingPolicySnapshot.perIncidentCapSeconds,
    interruptionGracePerAttemptSecondsSnapshot:
      interruptionTimingPolicySnapshot.perAttemptAggregateCapSeconds,
  };
}

/**
 * Reconstructs the nested {@link ExamAttempt.interruptionTimingPolicySnapshot}
 * domain projection from the flat DB snapshot columns on read. The DB stores
 * four columns (`interruption_policy_snapshot_version`,
 * `interruption_time_policy_snapshot`,
 * `interruption_grace_per_incident_seconds_snapshot`,
 * `interruption_grace_per_attempt_seconds_snapshot`); the engine command layer
 * expects the single nested object.
 */
function hydrateAttemptFromDb(row: unknown): ExamAttempt {
  const r = row as Record<string, unknown>;
  const policy = r.interruptionTimePolicySnapshot as
    | InterruptionTimePolicy
    | undefined;
  const snapshot: AttemptTimingPolicySnapshot | undefined = policy
    ? {
        schemaVersion: 1,
        policy,
        perIncidentCapSeconds:
          (r.interruptionGracePerIncidentSecondsSnapshot as number | null) ??
          null,
        perAttemptAggregateCapSeconds:
          (r.interruptionGracePerAttemptSecondsSnapshot as number | null) ??
          null,
      }
    : undefined;
  return { ...r, interruptionTimingPolicySnapshot: snapshot } as ExamAttempt;
}

/**
 * Adapts the DB attempt repo to the AttemptRepository interface expected by
 * the exam-engine command functions, binding the request context.
 */
export function createAttemptRepoAdapter(
  repo: ReturnType<typeof createAttemptRepo>,
  ctx: TenantContext | RequestContext,
): AttemptRepository {
  return {
    findById: async (id) => {
      const row = await repo.findById(ctx, id);
      return row ? hydrateAttemptFromDb(row) : null;
    },
    findByIdForUpdate: async (id) => {
      const row = await repo.findByIdForUpdate(ctx, id);
      return row ? hydrateAttemptFromDb(row) : null;
    },
    findActiveByEnrollment: async (enrollmentId) => {
      const row = await repo.findActiveByEnrollment(ctx, enrollmentId);
      return row ? hydrateAttemptFromDb(row) : null;
    },
    findByEnrollmentAndAttemptNo: async (enrollmentId, attemptNo) => {
      const row = await repo.findByEnrollmentAndAttemptNo(
        ctx,
        enrollmentId,
        attemptNo,
      );
      return row ? hydrateAttemptFromDb(row) : null;
    },
    create: async (input) =>
      hydrateAttemptFromDb(
        await repo.create(
          ctx,
          flattenInterruptionSnapshotForCreate(input) as Parameters<
            typeof repo.create
          >[1],
        ),
      ),
    // EXSEM-014: the engine funnel is the ONLY writer of the attempt
    // lifecycle columns (status, gradingStatus) — named seam, not `update`.
    update: async (id, data) => {
      const row = await repo.updateIncludingLifecycleState(
        ctx,
        id,
        data as Parameters<typeof repo.updateIncludingLifecycleState>[2],
      );
      return row ? hydrateAttemptFromDb(row) : null;
    },
    refreshLastActivityIfInProgress: async (id, now) => {
      const row = await repo.refreshLastActivityIfInProgress(ctx, id, now);
      return row ? hydrateAttemptFromDb(row) : null;
    },
    // Replay receipts (#669). Rows backfilled by migration 0044
    // carry the legacy payload instead of a digest; identity is derived here
    // with the same engine authority and never written back.
    findAnswerReceipt: async (attemptId, questionId, clientSeq) => {
      const row = await repo.findAnswerReceiptByKey(
        ctx,
        attemptId,
        questionId,
        clientSeq,
      );
      if (!row) return null;
      return {
        questionId: row.questionId,
        clientSeq: row.clientSeq,
        answerIdentity:
          row.answerIdentity ?? canonicalAnswerIdentity(row.legacyAnswer),
        version: row.acceptedVersion,
        savedAt: row.savedAt,
      };
    },
    appendAnswerReceipt: async (attemptId, receipt) => {
      await repo.appendAnswerSaveReceipt(ctx, {
        attemptId,
        questionId: receipt.questionId,
        clientSeq: receipt.clientSeq,
        answerIdentity: receipt.answerIdentity,
        acceptedVersion: receipt.version,
        savedAt: receipt.savedAt,
      });
    },
  };
}

/** Adapts the DB enrollment repo to the EnrollmentRepository interface expected
 * by the exam-engine command functions, binding the request context. */
export function createEnrollmentRepoAdapter(
  repo: ReturnType<typeof createEnrollmentRepo>,
  ctx: TenantContext | RequestContext,
): EnrollmentRepository {
  return {
    findByExamAndCandidate: async (examId, candidateId) =>
      (await repo.findByExamAndCandidate(
        ctx,
        examId,
        candidateId,
      )) as ExamEnrollment | null,
    findByExamAndCandidateForUpdate: async (examId, candidateId) =>
      (await repo.findByExamAndCandidateForUpdate(
        ctx,
        examId,
        candidateId,
      )) as ExamEnrollment | null,
    create: async (input) =>
      (await repo.create(
        ctx,
        input as Parameters<typeof repo.create>[1],
      )) as ExamEnrollment,
    // EXSEM-014: the engine funnel is the ONLY writer of the enrollment
    // lifecycle column — named seam, not `update`.
    update: async (id, data) =>
      (await repo.updateIncludingLifecycleState(
        ctx,
        id,
        data as Parameters<typeof repo.updateIncludingLifecycleState>[2],
      )) as ExamEnrollment | null,
  };
}

/** All three adapted repo interfaces needed by exam-engine commands. */
export interface ExamEngineRepos {
  exams: ExamRepository;
  attempts: AttemptRepository;
  enrollments: EnrollmentRepository;
}

/** Adapts the DB attempt-interruption (episode parent) repo to the
 * engine-facing {@link InterruptionEpisodeRepository}, binding ctx. */
export function createInterruptionEpisodeRepoAdapter(
  repo: ReturnType<typeof createAttemptInterruptionRepo>,
  ctx: TenantContext | RequestContext,
): InterruptionEpisodeRepository {
  return {
    create: async (attemptId) =>
      (await repo.create(ctx, { attemptId })) as Awaited<
        ReturnType<InterruptionEpisodeRepository["create"]>
      >,
    findById: async (interruptionId) =>
      (await repo.findById(ctx, interruptionId)) as Awaited<
        ReturnType<InterruptionEpisodeRepository["findById"]>
      >,
    findByAttemptForUpdate: async (attemptId, interruptionId) =>
      (await repo.findByAttemptForUpdate(
        ctx,
        attemptId,
        interruptionId,
      )) as Awaited<
        ReturnType<InterruptionEpisodeRepository["findByAttemptForUpdate"]>
      >,
    findLatestByAttempt: async (attemptId) =>
      (await repo.findLatestByAttempt(ctx, attemptId)) as Awaited<
        ReturnType<InterruptionEpisodeRepository["findLatestByAttempt"]>
      >,
  };
}

/** Adapts the DB attempt-interruption-event repo to the engine-facing
 * {@link InterruptionEventRepository}, binding ctx. */
export function createInterruptionEventRepoAdapter(
  repo: ReturnType<typeof createAttemptInterruptionEventRepo>,
  ctx: TenantContext | RequestContext,
): InterruptionEventRepository {
  return {
    insert: async (input) =>
      (await repo.insert(
        ctx,
        input as Parameters<typeof repo.insert>[1],
      )) as Awaited<ReturnType<InterruptionEventRepository["insert"]>>,
    findDetected: async (interruptionId) =>
      (await repo.findDetected(ctx, interruptionId)) as Awaited<
        ReturnType<InterruptionEventRepository["findDetected"]>
      >,
    findOutcome: async (interruptionId) =>
      (await repo.findOutcome(ctx, interruptionId)) as Awaited<
        ReturnType<InterruptionEventRepository["findOutcome"]>
      >,
    findLatestOutcomeByAttempt: async (attemptId) =>
      (await repo.findLatestOutcomeByAttempt(ctx, attemptId)) as Awaited<
        ReturnType<InterruptionEventRepository["findLatestOutcomeByAttempt"]>
      >,
  };
}

/** Adapts the DB attempt-time-adjustment repo to the engine-facing
 * {@link TimeAdjustmentRepository}, binding ctx. */
export function createTimeAdjustmentRepoAdapter(
  repo: ReturnType<typeof createAttemptTimeAdjustmentRepo>,
  ctx: TenantContext | RequestContext,
): TimeAdjustmentRepository {
  return {
    insert: async (input) =>
      (await repo.insert(
        ctx,
        input as Parameters<typeof repo.insert>[1],
      )) as Awaited<ReturnType<TimeAdjustmentRepository["insert"]>>,
    findById: async (adjustmentId) =>
      (await repo.findById(ctx, adjustmentId)) as Awaited<
        ReturnType<TimeAdjustmentRepository["findById"]>
      >,
    findByOperationId: async (operationId) =>
      (await repo.findByOperationId(ctx, operationId)) as Awaited<
        ReturnType<TimeAdjustmentRepository["findByOperationId"]>
      >,
    findBoundedByInterruption: async (interruptionId) =>
      (await repo.findBoundedByInterruption(ctx, interruptionId)) as Awaited<
        ReturnType<TimeAdjustmentRepository["findBoundedByInterruption"]>
      >,
    sumBoundedGraceSeconds: async (attemptId) =>
      repo.sumBoundedGraceSeconds(ctx, attemptId),
  };
}

/** Adapts the DB attempt-grading-entry repo to the GradingWorksetRepository
 * interface expected by the exam-engine `materializeGradingWorkset` and
 * `gradeQuestion` functions, binding the request context. */
export function createGradingWorksetRepoAdapter(
  repo: ReturnType<typeof createAttemptGradingEntryRepo>,
  ctx: TenantContext | RequestContext,
): GradingWorksetRepository {
  return {
    findByAttempt: async (attemptId) =>
      repo.findByAttempt(ctx, attemptId) as Promise<AttemptGradingEntry[]>,
    findByAttemptAndQuestion: async (attemptId, questionId) =>
      repo.findByAttemptAndQuestion(
        ctx,
        attemptId,
        questionId,
      ) as Promise<AttemptGradingEntry | null>,
    bulkCreate: async (inputs) => {
      await repo.bulkCreate(
        ctx,
        inputs as Parameters<typeof repo.bulkCreate>[1],
      );
    },
    completeManualEntry: async (input) =>
      repo.completeManualEntry(
        ctx,
        input as Parameters<typeof repo.completeManualEntry>[1],
      ) as Promise<AttemptGradingEntry | null>,
    countPendingManualForAttempt: async (attemptId) =>
      repo.countPendingManualForAttempt(ctx, attemptId),
  };
}

/**
 * Adapts the DB incident repo to the {@link IncidentGrantValidator} port used
 * by `grantAttemptTime` for the combined grant+link path (ADR-014 §10). The
 * lookup is ctx-organization-scoped (`incidentRepo.findById` filters by org),
 * so a null result proves both "missing" and "cross-org". Binds the request
 * context so the engine never imports Drizzle row shapes.
 */
export function createIncidentGrantValidatorAdapter(
  repo: ReturnType<typeof createIncidentRepo>,
  ctx: TenantContext | RequestContext,
): IncidentGrantValidator {
  return {
    findForGrantValidation: async (incidentId) => {
      const incident = await repo.findById(ctx, incidentId);
      if (!incident) return null;
      return {
        examId: incident.examId,
        attemptId: incident.attemptId,
        candidateId: incident.candidateId,
      };
    },
  };
}

/** Creates all three adapted repo interfaces in one call, binding the request
 *  context. Use this instead of calling individual adapter factories when the
 *  caller needs multiple repos (e.g. startOrRestoreAttempt, grading, submit). */
export function createExamEngineRepos(
  repos: {
    examRepo: ReturnType<typeof createExamRepo>;
    attemptRepo: ReturnType<typeof createAttemptRepo>;
    enrollmentRepo: ReturnType<typeof createEnrollmentRepo>;
  },
  ctx: TenantContext | RequestContext,
): ExamEngineRepos {
  return {
    exams: createExamRepoAdapter(repos.examRepo, ctx),
    attempts: createAttemptRepoAdapter(repos.attemptRepo, ctx),
    enrollments: createEnrollmentRepoAdapter(repos.enrollmentRepo, ctx),
  };
}

/** All engine repos needed by the composed restore command (Exam, Attempt,
 * Enrollment, three interruption ledgers, grading workset). */
export interface RestoreEngineRepos extends ExamEngineRepos {
  episodes: InterruptionEpisodeRepository;
  events: InterruptionEventRepository;
  adjustments: TimeAdjustmentRepository;
}

/** Bundles all engine repos needed by {@link restoreInterruptedAttempt},
 * binding ctx. Each repo factory receives the active transaction's DB handle
 * so row locks persist through the caller's transaction. */
export function createRestoreEngineRepos(
  repos: {
    examRepo: ReturnType<typeof createExamRepo>;
    attemptRepo: ReturnType<typeof createAttemptRepo>;
    enrollmentRepo: ReturnType<typeof createEnrollmentRepo>;
    interruptionRepo: ReturnType<typeof createAttemptInterruptionRepo>;
    interruptionEventRepo: ReturnType<
      typeof createAttemptInterruptionEventRepo
    >;
    timeAdjustmentRepo: ReturnType<typeof createAttemptTimeAdjustmentRepo>;
  },
  ctx: TenantContext | RequestContext,
): RestoreEngineRepos {
  return {
    ...createExamEngineRepos(
      {
        examRepo: repos.examRepo,
        attemptRepo: repos.attemptRepo,
        enrollmentRepo: repos.enrollmentRepo,
      },
      ctx,
    ),
    episodes: createInterruptionEpisodeRepoAdapter(repos.interruptionRepo, ctx),
    events: createInterruptionEventRepoAdapter(
      repos.interruptionEventRepo,
      ctx,
    ),
    adjustments: createTimeAdjustmentRepoAdapter(repos.timeAdjustmentRepo, ctx),
  };
}

/**
 * Adapts the DB admission repo (ctx-bound method style) to the
 * engine's {@link ExamAdmissionRepository} port. Rows are structurally
 * identical; the adapter only binds the request context. Must be constructed
 * against the ACTIVE transaction's repo so the admission consume participates
 * in the attempt-start transaction.
 */
export function createExamAdmissionRepoAdapter(
  repo: ReturnType<typeof createExamAdmissionRepo>,
  ctx: TenantContext | RequestContext,
): ExamAdmissionRepository {
  return {
    joinActive: (input) => repo.joinActive(ctx, input),
    findActive: (organizationId, examId, candidateId) =>
      repo.findActive(ctx, organizationId, examId, candidateId),
    earliestJoinedAt: (organizationId, examId) =>
      repo.earliestJoinedAt(ctx, organizationId, examId),
    countAllAhead: (organizationId, examId, joinedAt, id) =>
      repo.countAllAhead(ctx, organizationId, examId, joinedAt, id),
    countActiveAhead: (organizationId, examId, joinedAt, id) =>
      repo.countActiveAhead(ctx, organizationId, examId, joinedAt, id),
    admitOnce: (id, admittedAt) => repo.admitOnce(ctx, id, admittedAt),
    consumeActive: (
      organizationId,
      examId,
      candidateId,
      consumedAt,
      attemptId,
    ) =>
      repo.consumeActive(
        ctx,
        organizationId,
        examId,
        candidateId,
        consumedAt,
        attemptId,
      ),
    cancelActiveForCandidateExam: (
      organizationId,
      examId,
      candidateId,
      canceledAt,
    ) =>
      repo.cancelActiveForCandidateExam(
        ctx,
        organizationId,
        examId,
        candidateId,
        canceledAt,
      ),
    listByExam: (organizationId, examId) =>
      repo.listByExam(ctx, organizationId, examId),
  };
}
