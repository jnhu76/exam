import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import { z } from "zod";
import {
  CandidateExamDetailResponseSchema,
  CandidateExamSummarySchema,
  CandidateTakeSnapshotSchema,
  AttemptIdParamsSchema,
  HeartbeatRequestSchema,
  LoadAttemptParamsSchema,
  LoadAttemptResponseSchema,
  QueueStatusResponseSchema,
  type QueueStatusResponse,
  RestoreAttemptRequestSchema,
  RestoreAttemptResponseSchema,
  SaveAnswerParamsSchema,
  SaveAnswerRequestSchema,
  SaveAnswerAcceptedSchema,
  SaveAnswerRejectedSchema,
  SaveAnswerResponseSchema,
  StartAttemptRequestSchema,
  SubmitAttemptRequestSchema,
  getSaveAnswerMessage,
  ErrorResponseSchema,
} from "@exam/contracts";
import type {
  RequestContext,
  ExamAttempt,
  Exam,
  ExamEnrollment,
  EnrollmentStatus,
} from "@exam/domain";
import {
  LeaseRevokedError,
  NotFoundError,
  requiresSingleDeviceAnswering,
  ValidationError,
  isTerminalAttemptStatus,
  InvalidStateTransitionError,
  ConflictError,
  PermissionDeniedError,
  RetakeDeferredError,
} from "@exam/domain";
import {
  deriveCandidateExamState,
  pickDisplayAttempt,
  resolveCandidateEnrollmentResultVisibility,
  isCandidateRetakeDeferred,
  projectEnrollmentForLifecycleState,
} from "@exam/exam-engine";
import { createExamRepo } from "@exam/db/repository/examRepo";
import { createExamAdmissionRepo } from "@exam/db/repository/examAdmissionRepo";
import { createAdmissionSessionRepo } from "@exam/db/repository/admissionSessionRepo";
import { createAttemptRepo } from "@exam/db/repository/attemptRepo";
import { createAttemptLeaseRepo } from "@exam/db/repository/attemptLeaseRepo";
import { hashToken } from "@exam/auth/tokens";
import { Permission } from "@exam/authz";
import { executeInTransaction, type Database } from "@exam/db/types";
import { createEnrollmentRepo } from "@exam/db/repository/enrollmentRepo";
import { createCandidateRepo } from "@exam/db/repository/candidateRepo";
import { createAttemptGradingEntryRepo } from "@exam/db/repository/attemptGradingEntryRepo";
import { createAttemptInterruptionRepo } from "@exam/db/repository/attemptInterruptionRepo";
import { createAttemptInterruptionEventRepo } from "@exam/db/repository/attemptInterruptionEventRepo";
import { createAttemptTimeAdjustmentRepo } from "@exam/db/repository/attemptTimeAdjustmentRepo";
import {
  startOrRestoreAttempt,
  restoreInterruptedAttempt,
  joinAdmissionQueue,
  reconcileAdmission,
  previewAdmissionStatus,
  type AdmissionQueueView,
} from "@exam/exam-engine";
import { saveAnswer } from "@exam/exam-engine";
import {
  ensureAttemptDeadlineReconciled,
  lockEnrollmentAndAttempt,
  prepareReconciledAttemptMutation,
} from "@exam/exam-engine";
import type { SubmitInterruptionResolution } from "@exam/exam-engine";
import {
  createExamEngineRepos,
  createExamAdmissionRepoAdapter,
  createGradingWorksetRepoAdapter,
  createInterruptionEpisodeRepoAdapter,
  createInterruptionEventRepoAdapter,
  createTimeAdjustmentRepoAdapter,
} from "../adapters/repoAdapters.js";
import { submitAndGradeAttempt } from "../orchestrators/submitAndGradeAttempt.js";
import { formatZodError, getRequestContext } from "./helpers.js";
import { reconcileExamForRead } from "./reconciliation.js";
// #301 §21: the frozen snapshot question is the authority for the answer
// payload shape. The route only supplies the HOW (per-question validation +
// rich canonicalization); the engine owns WHEN it runs — after the
// lifecycle/deadline guards, before idempotency/version semantics — so a
// malformed payload can never change the protocol rejection precedence.
import { validateAnswerForQuestion } from "../lib/validateAnswerForQuestion.js";
import {
  cookieAuth,
  toCandidateAttemptResponse,
  buildCandidateTakeSnapshot,
} from "./attempts.shared.js";
import {
  ATTEMPT_LEASE_COOKIE,
  attemptLeaseCookieOptions,
  createAttemptLeaseGuard,
  readPresentedAttemptLease,
} from "../lib/attemptLease.js";

// Wire response schemas (Zod) — single source of truth for serialization +
// OpenAPI. SaveAnswer is an accepted/rejected union.
const candidateExamListResponseSchema = z.array(CandidateExamSummarySchema);
const heartbeatResponseSchema = z.object({
  ok: z.literal(true),
  serverNow: z.string().datetime(),
});

/**
 * #292 — maps an engine-derived queue view onto the candidate wire contract.
 * The wire vocabulary (waiting/ready + position) is fixed by the client
 * contract; the authority behind it is the durable admission row.
 */
function toQueueStatusResponse(
  examId: string,
  view: AdmissionQueueView,
): QueueStatusResponse {
  return QueueStatusResponseSchema.parse({
    examId,
    status: view.ready ? "ready" : "waiting",
    position: view.position,
    waitCount: view.waitCount,
    estimatedWaitSeconds: view.estimatedWaitSeconds,
  });
}

/**
 * Retrieves the candidate profile for the currently authenticated user.
 * Throws NotFoundError if no profile exists for the user.
 */
async function getCandidateProfile(
  fastify: Parameters<FastifyPluginAsync>[0],
  ctx: RequestContext,
  db: Parameters<FastifyPluginAsync>[0]["db"] = fastify.db,
) {
  // ADR-030 D3 (#645): a credential-session principal IS its own candidate
  // profile anchor — the session's candidateId resolves directly (the
  // subject has no account, so the users.id lookup of the ordinary path
  // cannot resolve it). The session's single-exam scope was already pinned
  // by the eligibility gate before the handler runs.
  if ("kind" in ctx && ctx.kind === "candidate_session") {
    const profile = await createCandidateRepo(db).findById(
      ctx,
      ctx.candidateId,
    );
    if (!profile) {
      throw new NotFoundError("Candidate profile not found");
    }
    return profile;
  }
  const candidateProfile = await createCandidateRepo(db).findByUserId(
    ctx,
    ctx.actorId,
  );
  if (!candidateProfile) {
    throw new NotFoundError("Candidate profile not found");
  }
  return candidateProfile;
}

/**
 * Retrieves an attempt owned by the current candidate, verifying both
 * existence and candidate ownership. Throws NotFoundError otherwise.
 */
async function getOwnedAttempt(
  fastify: Parameters<FastifyPluginAsync>[0],
  ctx: RequestContext,
  attemptId: string,
) {
  const candidateProfile = await getCandidateProfile(fastify, ctx);
  const attempt = (await createAttemptRepo(fastify.db).findByIdAndCandidate(
    ctx,
    attemptId,
    candidateProfile.id,
  )) as ExamAttempt | null;
  if (!attempt) {
    throw new NotFoundError("Attempt not found");
  }
  return attempt;
}

/**
 * Normalizes a raw DB enrollment row into the ExamEnrollment domain type,
 * casting status and conditionally including nullable final score/passed/attemptId fields.
 */
function normalizeEnrollment(
  enrollment: Awaited<
    ReturnType<
      ReturnType<typeof createEnrollmentRepo>["findByExamAndCandidate"]
    >
  >,
): ExamEnrollment | null {
  if (!enrollment) {
    return null;
  }

  return {
    id: enrollment.id,
    organizationId: enrollment.organizationId,
    examId: enrollment.examId,
    candidateId: enrollment.candidateId,
    status: enrollment.status as EnrollmentStatus,
    attemptCount: enrollment.attemptCount,
    createdAt: enrollment.createdAt,
    updatedAt: enrollment.updatedAt,
    ...(enrollment.finalScore == null
      ? {}
      : { finalScore: enrollment.finalScore }),
    ...(enrollment.finalPassed == null
      ? {}
      : { finalPassed: enrollment.finalPassed }),
    ...(enrollment.finalAttemptId == null
      ? {}
      : { finalAttemptId: enrollment.finalAttemptId }),
  };
}

/**
 * The candidate's attempt rows of one exam for status derivation, with the
 * answer-lease holder decision where it applies (ADR-030 D8).
 *
 * An exam that requires single-device answering reads the attempt rows and the
 * holder decision in ONE transaction snapshot: a non-holder must not see the
 * active attempt's status/actions, so `hiddenAttemptId` names the attempt to
 * withhold (terminal attempts are exempt and never consult a lease). Any other
 * exam is outside the lease regime — its rows are read directly, with no
 * transaction and no lease read, and nothing is withheld.
 */
async function readCandidateExamAttempts(
  db: Database,
  ctx: RequestContext,
  exam: Exam,
  candidateId: string,
  now: Date,
  presentedToken: string | null,
): Promise<{
  rows: ExamAttempt[];
  active: ExamAttempt | null;
  resumable: ExamAttempt | null;
  hiddenAttemptId: string | null;
}> {
  const splitActive = (rows: ExamAttempt[]) => ({
    active: rows.find((a) => a.status === "in_progress") ?? null,
    resumable: rows.find((a) => a.status === "disrupted") ?? null,
  });
  if (!requiresSingleDeviceAnswering(exam.controlFlags)) {
    const rows = (await createAttemptRepo(db).findByExamAndCandidate(
      ctx,
      exam.id,
      candidateId,
    )) as ExamAttempt[];
    return { rows, ...splitActive(rows), hiddenAttemptId: null };
  }
  return executeInTransaction(db, async (tx) => {
    const rows = (await createAttemptRepo(tx).findByExamAndCandidate(
      ctx,
      exam.id,
      candidateId,
    )) as ExamAttempt[];
    const { active, resumable } = splitActive(rows);
    const guard = createAttemptLeaseGuard({
      db: tx,
      ctx,
      exam,
      now,
      presentedToken,
    });
    let hidden: ExamAttempt | null = null;
    if (
      active &&
      !isTerminalAttemptStatus(active.status) &&
      !(await guard.isHolder(active.id))
    ) {
      hidden = active;
    } else if (
      resumable &&
      !isTerminalAttemptStatus(resumable.status) &&
      !(await guard.isHolder(resumable.id))
    ) {
      hidden = resumable;
    }
    return { rows, active, resumable, hiddenAttemptId: hidden?.id ?? null };
  });
}

/**
 * Builds the candidate-facing exam detail response by deriving availability
 * status, primary action, best score, and attempt limits from the exam,
 * enrollment, and attempt state. Result-derived facts (bestScore,
 * bestScorePercent, pass_then_stop's already_passed block) are projected
 * only when the canonical result visibility authority says the result is
 * visible (#324); the underlying grading truth is untouched.
 */
function buildCandidateExamDetail(
  exam: Exam,
  enrollment: ExamEnrollment | null,
  activeAttempt: ExamAttempt | null,
  now: Date,
  resumableAttempt: ExamAttempt | null = null,
  latestAttempt: ExamAttempt | null = null,
  finalAttempt: ExamAttempt | null = null,
  hiddenAttemptId: string | null = null,
) {
  const currentAttempts = enrollment?.attemptCount ?? 0;
  const resultVisible = resolveCandidateEnrollmentResultVisibility(
    exam,
    enrollment,
    finalAttempt,
  ).visible;
  const { availabilityStatus, primaryAction } = deriveCandidateExamState({
    exam,
    enrollment: projectEnrollmentForLifecycleState(enrollment, resultVisible),
    activeAttempt,
    resumableAttempt,
    latestAttempt,
    finalAttempt,
    now,
  });

  const bestScore =
    resultVisible && enrollment?.finalScore != null
      ? enrollment.finalScore
      : undefined;
  const bestScorePercent =
    bestScore != null && exam.totalScore > 0
      ? Math.round((bestScore / exam.totalScore) * 100)
      : undefined;

  const hasActive =
    hiddenAttemptId === null &&
    (Boolean(activeAttempt) || Boolean(resumableAttempt));
  const maxAttemptsExhausted =
    exam.retakePolicy === "max_attempts" && currentAttempts >= exam.maxAttempts;
  const alreadyPassed =
    resultVisible &&
    exam.retakePolicy === "pass_then_stop" &&
    enrollment?.finalPassed === true;
  // #324: while the final result exists but is hidden, retake
  // eligibility is DEFERRED — passed and failed candidates must see the same
  // canStartNewAttempt=false here, matching the identical opaque rejection
  // the start route gives both until publication.
  const retakeDeferred = isCandidateRetakeDeferred(
    exam,
    enrollment,
    finalAttempt,
  );

  const canStartNewAttempt =
    hiddenAttemptId === null &&
    !hasActive &&
    !maxAttemptsExhausted &&
    !alreadyPassed &&
    !retakeDeferred;

  const blockingReason = hasActive
    ? undefined
    : maxAttemptsExhausted
      ? "max_attempts_reached"
      : alreadyPassed
        ? "already_passed"
        : undefined;

  return CandidateExamDetailResponseSchema.parse({
    id: exam.id,
    title: exam.title,
    durationMinutes: exam.durationMinutes,
    // #291: the exam's own timingMode is the canonical source — never
    // infer the mode from the nullable duration/closeAt combination.
    timingMode: exam.timingMode,
    passingScore: exam.passingScore,
    totalScore: exam.totalScore,
    questionCount: exam.questionSnapshot.length,
    controlFlags: exam.controlFlags,
    maxAttempts: exam.maxAttempts,
    // Retake policy authority for the client's attempts copy — display fact
    // only; admission stays server-authoritative (startOrRestoreAttempt).
    retakePolicy: exam.retakePolicy,
    latestStartOffsetMinutes: exam.latestStartOffsetMinutes,
    minSubmitAfterStartMinutes: exam.minSubmitAfterStartMinutes,
    currentAttempts,
    ...(hiddenAttemptId !== null
      ? { activeAttemptId: hiddenAttemptId }
      : activeAttempt
        ? { activeAttemptId: activeAttempt.id }
        : {}),
    canStartNewAttempt,
    ...(blockingReason ? { blockingReason } : {}),
    ...(bestScore != null ? { bestScore } : {}),
    ...(bestScorePercent != null ? { bestScorePercent } : {}),
    ...(hiddenAttemptId !== null
      ? {
          availabilityStatus: "unavailable" as const,
          primaryAction: "none" as const,
        }
      : { availabilityStatus, primaryAction }),
  });
}

export async function registerCandidateAttemptRoutes(fastify: FastifyInstance) {
  /**
   * GET /candidate/exams — Returns a summary list of all exams the
   * authenticated candidate is enrolled in, with availability status
   * and best score per exam.
   */
  fastify.get(
    "/candidate/exams",
    {
      preHandler: [
        fastify.authenticate,
        fastify.requireCandidateContext(Permission.ExamTake),
      ],
      schema: {
        security: cookieAuth,
        "x-role": ["Candidate"],
        response: { 200: candidateExamListResponseSchema },
      },
    },
    async (request, reply) => {
      const ctx = getRequestContext(request);
      const presentedLease = readPresentedAttemptLease(request);
      // Profile-less account candidates keep the documented empty-list
      // contract (never a 404); a credential session resolves its own
      // profile id directly.
      const candidateProfile =
        "kind" in ctx && ctx.kind === "candidate_session"
          ? await createCandidateRepo(fastify.db).findById(ctx, ctx.candidateId)
          : await createCandidateRepo(fastify.db).findByUserId(
              ctx,
              ctx.actorId,
            );
      if (!candidateProfile) {
        return [];
      }

      const enrollmentRepo = createEnrollmentRepo(fastify.db);
      const allEnrollments = await enrollmentRepo.findByCandidate(
        ctx,
        candidateProfile.id,
      );
      // ADR-030 D3:449-455 (#645): a credential-session principal lists ONLY
      // its own exam — never the profile's other enrollments (the session is
      // scoped to one exam; other exams of the same candidate are
      // unreachable, including before the queue-join enrollment exists).
      const enrollments =
        "kind" in ctx && ctx.kind === "candidate_session"
          ? allEnrollments.filter((e) => e.examId === ctx.examId)
          : allEnrollments;

      // ADR-006: one operation now for this list request.
      const now = fastify.now();

      const items = await Promise.all(
        enrollments.map(async (enrollment) => {
          const result = await reconcileExamForRead(
            fastify.db,
            enrollment.examId,
            now,
            ctx,
          );
          if (!result) return null;
          const { exam } = result;

          // D8 status-derivation surface (single-device exams only — see
          // readCandidateExamAttempts): a non-holder must not see the active
          // attempt's status/actions; the exam projects as unavailable with
          // no action instead.
          const snapshot = await readCandidateExamAttempts(
            fastify.db,
            ctx,
            exam,
            candidateProfile.id,
            now,
            presentedLease,
          );
          const holderHidden = snapshot.hiddenAttemptId !== null;
          const allAttempts = snapshot.rows;
          const activeAttempt = holderHidden ? null : snapshot.active;
          const resumableAttempt = holderHidden ? null : snapshot.resumable;
          const finalAttempt = allAttempts.find(
            (a) => a.id === enrollment.finalAttemptId,
          );

          const sortedByTime = [...allAttempts].sort(
            (a, b) =>
              (b.submittedAt?.getTime() ?? b.createdAt.getTime()) -
              (a.submittedAt?.getTime() ?? a.createdAt.getTime()),
          );
          const latestAttempt = sortedByTime[0] ?? null;

          const normalizedEnrollment = normalizeEnrollment(enrollment);
          const resultVisible = resolveCandidateEnrollmentResultVisibility(
            exam,
            normalizedEnrollment,
            finalAttempt ?? null,
          ).visible;
          const { availabilityStatus, primaryAction } =
            deriveCandidateExamState({
              exam,
              enrollment: projectEnrollmentForLifecycleState(
                normalizedEnrollment,
                resultVisible,
              ),
              activeAttempt,
              resumableAttempt,
              latestAttempt,
              finalAttempt: finalAttempt ?? null,
              now,
            });

          const displayAttempt = holderHidden
            ? null
            : pickDisplayAttempt({
                activeAttempt,
                resumableAttempt,
                latestAttempt,
                finalAttempt: finalAttempt ?? null,
              });

          const bestScore =
            resultVisible && enrollment.finalScore != null
              ? enrollment.finalScore
              : undefined;
          const bestScorePercent =
            bestScore != null && exam.totalScore > 0
              ? Math.round((bestScore / exam.totalScore) * 100)
              : undefined;

          return CandidateExamSummarySchema.parse({
            examId: exam.id,
            title: exam.title,
            windowStartAt: exam.openAt.toISOString(),
            windowEndAt: exam.closeAt?.toISOString() ?? null,
            durationMinutes: exam.durationMinutes,
            timingMode: exam.timingMode,
            // Snapshot authority boundary: a draft has no frozen snapshot yet,
            // so its authored question ids are the current authoring state; any
            // non-draft state must report the frozen snapshot length — even
            // when the snapshot is empty or inconsistent (no silent fallback).
            totalQuestions:
              exam.status === "draft"
                ? exam.questionIds.length
                : exam.questionSnapshot.length,
            passingScore: exam.passingScore,
            totalScore: exam.totalScore,
            attemptsUsed: enrollment.attemptCount,
            maxAttempts: exam.maxAttempts,
            // Retake policy authority for the client's attempts copy — the
            // list must not render the authored maxAttempts number as a cap
            // for unlimited exams (R1-F6 sentinel display).
            retakePolicy: exam.retakePolicy,
            latestStartOffsetMinutes: exam.latestStartOffsetMinutes,
            minSubmitAfterStartMinutes: exam.minSubmitAfterStartMinutes,
            ...(displayAttempt
              ? {
                  latestAttemptId: displayAttempt.id,
                  latestAttemptStatus: displayAttempt.status,
                }
              : {}),
            ...(bestScore != null ? { bestScore } : {}),
            ...(bestScorePercent != null ? { bestScorePercent } : {}),
            ...(holderHidden
              ? {
                  availabilityStatus: "unavailable" as const,
                  primaryAction: "none" as const,
                }
              : { availabilityStatus, primaryAction }),
          });
        }),
      ).then((results) =>
        results.filter(
          (exam): exam is NonNullable<typeof exam> => exam !== null,
        ),
      );
      reply.header("Cache-Control", "no-store");
      return items;
    },
  );

  /**
   * GET /candidate/exams/:examId — Returns the full detail view for a
   * single exam the candidate is enrolled in, including attempt limits,
   * best score, availability status, and primary action.
   */
  fastify.get(
    "/candidate/exams/:examId",
    {
      preHandler: [
        fastify.authenticate,
        fastify.requireExamEligibility(
          Permission.ExamTake,
          "examId",
          "resource_not_found",
        ),
      ],
      schema: {
        params: StartAttemptRequestSchema,
        security: cookieAuth,
        "x-role": ["Candidate"],
        response: {
          200: CandidateExamDetailResponseSchema,
          400: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const parsed = StartAttemptRequestSchema.safeParse(request.params);
      if (!parsed.success) {
        return reply.code(400).send(formatZodError(request.id, parsed.error));
      }
      const ctx = getRequestContext(request);
      const candidateProfile = await getCandidateProfile(fastify, ctx);
      // ADR-006: one operation now, threaded through the whole request.
      const now = fastify.now();
      const presentedLease = readPresentedAttemptLease(request);
      const statusResult = await reconcileExamForRead(
        fastify.db,
        parsed.data.examId,
        now,
        ctx,
      );
      if (!statusResult) {
        throw new NotFoundError("Exam not found");
      }
      const { exam } = statusResult;

      const rawEnrollment = await createEnrollmentRepo(
        fastify.db,
      ).findByExamAndCandidate(ctx, parsed.data.examId, candidateProfile.id);
      if (!rawEnrollment) {
        throw new NotFoundError("Enrollment not found");
      }
      const enrollment = normalizeEnrollment(rawEnrollment);
      // D8 status-derivation surface: on a single-device exam the attempt rows
      // and the holder decision come from ONE transaction snapshot. A
      // non-holder gets no attempt status/actions; the active attempt ID
      // remains as the NON-status locator the new device needs to start the
      // authorized takeover request. Any other exam reads its rows directly.
      const snapshot = await readCandidateExamAttempts(
        fastify.db,
        ctx,
        exam,
        candidateProfile.id,
        now,
        presentedLease,
      );
      const allAttempts = snapshot.rows;
      const activeAttempt = snapshot.hiddenAttemptId ? null : snapshot.active;
      const resumableAttempt = snapshot.hiddenAttemptId
        ? null
        : snapshot.resumable;
      const finalAttempt =
        allAttempts.find((a) => a.id === enrollment?.finalAttemptId) ?? null;
      const sortedByTime = [...allAttempts].sort(
        (a, b) =>
          (b.submittedAt?.getTime() ?? b.createdAt.getTime()) -
          (a.submittedAt?.getTime() ?? a.createdAt.getTime()),
      );
      const latestAttempt = sortedByTime[0] ?? null;

      reply.header("Cache-Control", "no-store");
      return buildCandidateExamDetail(
        exam,
        enrollment,
        activeAttempt,
        now,
        resumableAttempt,
        latestAttempt,
        finalAttempt,
        snapshot.hiddenAttemptId,
      );
    },
  );

  /**
   * POST /attempts/:examId/queue — Joins the candidate into the exam's
   * admission queue and returns their current position and estimated wait.
   */
  fastify.post(
    "/attempts/:examId/queue",
    {
      preHandler: [
        fastify.authenticate,
        fastify.requireExamEligibility(
          Permission.AttemptStart,
          "examId",
          "resource_not_found",
        ),
      ],
      schema: {
        params: StartAttemptRequestSchema,
        security: cookieAuth,
        "x-role": ["Candidate"],
        response: {
          200: QueueStatusResponseSchema,
          400: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const parsed = StartAttemptRequestSchema.safeParse(request.params);
      if (!parsed.success) {
        return reply.code(400).send(formatZodError(request.id, parsed.error));
      }
      const ctx = getRequestContext(request);
      const candidateProfile = await getCandidateProfile(fastify, ctx);
      const exam = (await createExamRepo(fastify.db).findById(
        ctx,
        parsed.data.examId,
      )) as Exam | null;
      if (!exam) {
        throw new NotFoundError("Exam not found");
      }
      // ADR-030 D3 (#645): the roster candidate's eligibility fact is the
      // admission session (verified by the eligibility gate); the
      // enrollment row was converged by the REDEMPTION transaction (the
      // single idempotent write, conflict-targeted) — joining the queue
      // only READS it. No second admission system exists, and no
      // read-then-insert races a concurrent first join here.
      const enrollment = await createEnrollmentRepo(
        fastify.db,
      ).findByExamAndCandidate(ctx, exam.id, candidateProfile.id);
      if (!enrollment) {
        throw new NotFoundError("Enrollment not found");
      }
      const now = fastify.now();

      // #292: an in-progress candidate is already in — re-joining must not
      // insert a fresh membership (the legacy gate re-queued the candidate
      // at the tail and locked them out of their own attempt). Roster
      // candidates reach this same seam through the redemption-converged
      // enrollment; their attempt creation goes through the same start gate
      // below.
      const activeAttempt = await createAttemptRepo(
        fastify.db,
      ).findActiveByEnrollment(ctx, enrollment.id);
      if (activeAttempt) {
        return toQueueStatusResponse(exam.id, {
          state: "admitted",
          position: 1,
          waitCount: 0,
          estimatedWaitSeconds: 0,
          ready: true,
        });
      }

      if (exam.controlFlags.requireQueue) {
        const deps = {
          repo: createExamAdmissionRepoAdapter(
            createExamAdmissionRepo(fastify.db),
            ctx,
          ),
        };
        await joinAdmissionQueue(deps, exam, candidateProfile.id, now);
        await reconcileAdmission(deps, exam, candidateProfile.id, now);
        const view = await previewAdmissionStatus(
          deps,
          exam,
          candidateProfile.id,
          now,
        );
        return toQueueStatusResponse(exam.id, view);
      }
      // requireQueue=false: the queue surface only reports "no barrier".
      return toQueueStatusResponse(exam.id, {
        state: "admitted",
        position: 1,
        waitCount: 0,
        estimatedWaitSeconds: 0,
        ready: true,
      });
    },
  );

  /**
   * POST /attempts/:examId/start — Starts a new attempt or restores an
   * existing one. Returns 201 for a new attempt, 200 for a restored one.
   * If the exam requires queue admission, the candidate must be "ready" first.
   */
  fastify.post(
    "/attempts/:examId/start",
    {
      preHandler: [
        fastify.authenticate,
        fastify.requireExamEligibility(
          Permission.AttemptStart,
          "examId",
          "permission_denied",
        ),
      ],
      schema: {
        params: StartAttemptRequestSchema,
        security: cookieAuth,
        "x-role": ["Candidate"],
        response: {
          200: LoadAttemptResponseSchema,
          201: LoadAttemptResponseSchema,
          400: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const parsed = StartAttemptRequestSchema.safeParse(request.params);
      if (!parsed.success) {
        return reply.code(400).send(formatZodError(request.id, parsed.error));
      }
      const ctx = getRequestContext(request);
      const { examId } = parsed.data;
      const candidateProfile = await getCandidateProfile(fastify, ctx);
      const candidateId = candidateProfile.id;

      // ADR-006: one operation now, captured once at the route entry.
      const now = fastify.now();
      const presentedLease = readPresentedAttemptLease(request);

      const statusResult = await reconcileExamForRead(
        fastify.db,
        examId,
        now,
        ctx,
      );
      if (!statusResult) {
        throw new NotFoundError("Exam not found");
      }
      const { exam } = statusResult;
      // #292: admission is enforced INSIDE startOrRestoreAttempt (engine
      // authority, same transaction as the attempt create).
      let attempt: ExamAttempt;
      let isNew: boolean;
      let issuedLeaseToken: string | null = null;
      try {
        const started = await executeInTransaction(
          fastify.db,
          async (tx) => {
            const { exams, enrollments, attempts } = createExamEngineRepos(
              {
                examRepo: createExamRepo(tx),
                attemptRepo: createAttemptRepo(tx),
                enrollmentRepo: createEnrollmentRepo(tx),
              },
              ctx,
            );

            const episodeRepo = createInterruptionEpisodeRepoAdapter(
              createAttemptInterruptionRepo(tx),
              ctx,
            );
            const eventRepo = createInterruptionEventRepoAdapter(
              createAttemptInterruptionEventRepo(tx),
              ctx,
            );
            const adjustmentRepo = createTimeAdjustmentRepoAdapter(
              createAttemptTimeAdjustmentRepo(tx),
              ctx,
            );
            const gradingWorksetRepo = createGradingWorksetRepoAdapter(
              createAttemptGradingEntryRepo(tx),
              ctx,
            );

            // ADR-030 D8: the lease guard is built per transaction attempt
            // (a rolled-back/retried transaction must never leak a token).
            const lease = createAttemptLeaseGuard({
              db: tx,
              ctx,
              exam,
              now,
              presentedToken: presentedLease,
            });
            const result = await startOrRestoreAttempt(
              exams,
              enrollments,
              attempts,
              examId,
              candidateId,
              now,
              {
                unassignedErrorFactory: (message) =>
                  new PermissionDeniedError(message),
                episodeRepo,
                eventRepo,
                adjustmentRepo,
                gradingWorksetRepo,
                admission: {
                  repo: createExamAdmissionRepoAdapter(
                    createExamAdmissionRepo(tx),
                    ctx,
                  ),
                },
                // D8: the in_progress resume and disrupted restore branches
                // validate (or mint for a pre-lease attempt) under the A lock.
                lease: { assertHolder: (id) => lease.assertHolder(id) },
              },
            );
            // NEW attempt (the engine has no active row to guard): mint the
            // holder lease inside the SAME create transaction. Resume/restore
            // already ran assertHolder; issueIfAbsent is a no-op there.
            if (!isTerminalAttemptStatus(result.attempt.status)) {
              await lease.issueIfAbsent(result.attempt.id);
            }
            // ADR-030 D8 (session ↔ attempt binding): a credential session
            // binds to the attempt this start actually returned, in the SAME
            // transaction as the create + lease mint. First-binding CAS
            // (`bound_attempt_id IS NULL`): a resumed/retaken start never
            // silently re-binds the session (see admissionSessionRepo).
            if (ctx.kind === "candidate_session") {
              await createAdmissionSessionRepo(tx).bindAttemptIfAbsent(
                ctx,
                ctx.sessionId,
                result.attempt.id,
                now,
              );
            }
            return { ...result, leaseToken: lease.takeToken() };
          },
          { isolationLevel: "read committed" },
        );
        attempt = started.attempt;
        isNew = started.isNew;
        issuedLeaseToken = started.leaseToken;
      } catch (error) {
        // #324: the engine decides retake deferral UNDER the
        // enrollment lock (the same serialization boundary as the grading
        // finalizer), so the pass/fail fact can no longer race past a
        // pre-transaction read. The wire contract stays opaque — a deferral
        // is surfaced as a generic conflict so passed and failed candidates
        // see the identical body.
        if (error instanceof RetakeDeferredError) {
          throw new ConflictError(
            "Cannot start a new attempt for this exam at this time",
          );
        }
        throw error;
      }

      if (issuedLeaseToken !== null) {
        reply.setCookie(
          ATTEMPT_LEASE_COOKIE,
          issuedLeaseToken,
          attemptLeaseCookieOptions(),
        );
      }
      reply.header("Cache-Control", "no-store");
      if (isNew) {
        return reply
          .code(201)
          .send(
            LoadAttemptResponseSchema.parse(
              toCandidateAttemptResponse(attempt, now, exam),
            ),
          );
      }
      return reply
        .code(200)
        .send(
          LoadAttemptResponseSchema.parse(
            toCandidateAttemptResponse(attempt, now, exam),
          ),
        );
    },
  );

  /**
   * GET /attempts/:id — Loads a single attempt owned by the current
   * candidate, including the question snapshot and all saved answers.
   */
  fastify.get(
    "/attempts/:id",
    {
      preHandler: [
        fastify.authenticate,
        fastify.requireOwnAttempt(Permission.AttemptViewOwn, "id"),
      ],
      schema: {
        params: LoadAttemptParamsSchema,
        security: cookieAuth,
        "x-role": ["Candidate"],
        response: {
          200: LoadAttemptResponseSchema,
          400: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const parsed = LoadAttemptParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        return reply.code(400).send(formatZodError(request.id, parsed.error));
      }
      const ctx = getRequestContext(request);
      const candidateProfile = await getCandidateProfile(fastify, ctx);
      const now = fastify.now();
      const presentedLease = readPresentedAttemptLease(request);

      // Ownership and existence are established on direct reads (the
      // preHandler 404s non-owners first). Only an in-flight attempt of an exam
      // that requires single-device answering has a holder decision to make:
      // its content and the lease generation are then read in ONE transaction
      // snapshot, so a takeover committed before the snapshot's first statement
      // is observed (D8 linearization). Terminal attempts are the read-only
      // exemption, and any other exam is outside the lease regime — neither
      // opens a transaction.
      const attempt = (await createAttemptRepo(fastify.db).findByIdAndCandidate(
        ctx,
        parsed.data.id,
        candidateProfile.id,
      )) as ExamAttempt | null;
      if (!attempt) {
        throw new NotFoundError("Attempt not found");
      }
      const exam = (await createExamRepo(fastify.db).findById(
        ctx,
        attempt.examId,
      )) as Exam | null;
      if (!exam) {
        throw new NotFoundError("Exam not found");
      }
      const loaded =
        !isTerminalAttemptStatus(attempt.status) &&
        requiresSingleDeviceAnswering(exam.controlFlags)
          ? await executeInTransaction(fastify.db, async (tx) => {
              const snapshot = (await createAttemptRepo(
                tx,
              ).findByIdAndCandidate(
                ctx,
                parsed.data.id,
                candidateProfile.id,
              )) as ExamAttempt | null;
              if (!snapshot) {
                throw new NotFoundError("Attempt not found");
              }
              const txExam = (await createExamRepo(tx).findById(
                ctx,
                snapshot.examId,
              )) as Exam | null;
              if (!txExam) {
                throw new NotFoundError("Exam not found");
              }
              if (!isTerminalAttemptStatus(snapshot.status)) {
                const lease = createAttemptLeaseGuard({
                  db: tx,
                  ctx,
                  exam: txExam,
                  now,
                  presentedToken: presentedLease,
                });
                if (!(await lease.isHolder(snapshot.id))) {
                  throw new LeaseRevokedError();
                }
              }
              return { attempt: snapshot, exam: txExam };
            })
          : { attempt, exam };

      reply.header("Cache-Control", "no-store");
      return LoadAttemptResponseSchema.parse(
        toCandidateAttemptResponse(loaded.attempt, now, loaded.exam),
      );
    },
  );

  /**
   * GET /candidate/attempts/:attemptId/take — CandidateTakeSnapshot (L0 §6.1).
   *
   * Returns the unified snapshot with derived capabilities, answerSource
   * routing, security projection, and Cache-Control: no-store.
   *
   * This is the business truth source for the frontend. The frontend derives
   * its view from this snapshot via a pure function, not from local state.
   */
  fastify.get(
    "/candidate/attempts/:attemptId/take",
    {
      preHandler: [
        fastify.authenticate,
        fastify.requireOwnAttempt(Permission.AttemptViewOwn, "attemptId"),
      ],
      schema: {
        params: AttemptIdParamsSchema,
        security: cookieAuth,
        "x-role": ["Candidate"],
        response: {
          200: CandidateTakeSnapshotSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const parsed = AttemptIdParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        return reply.code(400).send(formatZodError(request.id, parsed.error));
      }
      const ctx = getRequestContext(request);
      const candidateProfile = await getCandidateProfile(fastify, ctx);
      // ADR-030 D8: the take endpoint is the candidate page's first protected
      // request. A pre-lease in-flight attempt gets its first holder lease
      // here (M-01: never lock a deploy-time candidate out).
      const now = fastify.now();
      const presentedLease = readPresentedAttemptLease(request);

      // Lazy deadline reconciliation. The take endpoint is the
      // primary entry point; run reconciliation inside a locked tx so an
      // expired attempt is frozen before the snapshot is built. This is a
      // command-style GET with side effects — Cache-Control: no-store below.
      const taken = (await executeInTransaction(fastify.db, async (tx) => {
        const { exams, enrollments, attempts } = createExamEngineRepos(
          {
            examRepo: createExamRepo(tx),
            attemptRepo: createAttemptRepo(tx),
            enrollmentRepo: createEnrollmentRepo(tx),
          },
          ctx,
        );
        // Mint the EA capability via the canonical seam and
        // thread it (plus the same repo pair) into the reconciliation path.
        const cap = await lockEnrollmentAndAttempt(
          enrollments,
          attempts,
          parsed.data.attemptId,
        );
        const preRead = await attempts.findById(parsed.data.attemptId);
        if (!preRead) throw new NotFoundError("Attempt not found");
        if (preRead.candidateId !== candidateProfile.id) {
          throw new NotFoundError("Attempt not found");
        }
        const txExam = await exams.findById(preRead.examId);
        if (!txExam) throw new NotFoundError("Exam not found");
        // D8: the holder proof is checked under the A lock BEFORE deadline
        // reconciliation — a non-holder must not trigger a reconciliation
        // write. A pre-lease attempt mints its first lease here.
        const lease = createAttemptLeaseGuard({
          db: tx,
          ctx,
          exam: txExam,
          now,
          presentedToken: presentedLease,
        });
        if (!isTerminalAttemptStatus(preRead.status)) {
          await lease.assertHolder(preRead.id);
        }
        const episodeRepo = createInterruptionEpisodeRepoAdapter(
          createAttemptInterruptionRepo(tx),
          ctx,
        );
        const eventRepo = createInterruptionEventRepoAdapter(
          createAttemptInterruptionEventRepo(tx),
          ctx,
        );
        const resolution: SubmitInterruptionResolution =
          preRead?.status === "disrupted"
            ? {
                mode: "active_interruption",
                episodeRepo,
                eventRepo,
                hint: {
                  policy:
                    preRead.interruptionTimingPolicySnapshot?.policy ??
                    "strict",
                  eligibleSeconds: null,
                  adjustmentId: null,
                  reasonCode: "deadline_terminalization",
                },
              }
            : { mode: "none", episodeRepo, eventRepo };
        const reconciled = await ensureAttemptDeadlineReconciled(
          exams,
          enrollments,
          attempts,
          createGradingWorksetRepoAdapter(
            createAttemptGradingEntryRepo(tx),
            ctx,
          ),
          cap,
          now,
          resolution,
        );
        if (reconciled.candidateId !== candidateProfile.id) {
          throw new NotFoundError("Attempt not found");
        }
        return { attempt: reconciled, leaseToken: lease.takeToken() };
      })) as { attempt: ExamAttempt; leaseToken: string | null };
      const attempt = taken.attempt;

      const examRepo = createExamRepo(fastify.db);
      const examRow = await examRepo.findById(ctx, attempt.examId);
      if (!examRow) {
        throw new NotFoundError("Exam not found");
      }
      // Cast DB row to domain Exam type — buildCandidateTakeSnapshot needs
      // resultPublicationMode, resultsPublishedAt, closeAt, and timingMode
      // (serialized as the canonical client countdown gate).
      const exam = examRow as unknown as Exam;

      // D2 (#669): accepted clientSeq bookkeeping lives in
      // exam_answer_save_receipts, not the draft JSONB. MAX(clientSeq)
      // seeds the client's next key above every receipt visible at this
      // read. The read is NOT a concurrency snapshot: the server does not
      // enforce clientSeq monotonicity, and a save accepted after this
      // query may consume a later key. That race stays fail-closed — the
      // colliding key resolves through the frozen replay/conflict protocol
      // (known replay or CONFLICTING_PAYLOAD), never a silent overwrite.
      const clientSeqByQuestion = await createAttemptRepo(
        fastify.db,
      ).findMaxClientSeqByQuestion(ctx, attempt.id);
      const snapshot = buildCandidateTakeSnapshot(
        attempt,
        exam,
        fastify.now(),
        clientSeqByQuestion,
      );

      // Cache-Control: no-store — GET may trigger deadline reconciliation
      reply.header("Cache-Control", "no-store");
      if (taken.leaseToken !== null) {
        reply.setCookie(
          ATTEMPT_LEASE_COOKIE,
          taken.leaseToken,
          attemptLeaseCookieOptions(),
        );
      }

      return CandidateTakeSnapshotSchema.parse(snapshot);
    },
  );

  /**
   * POST /attempts/:attemptId/answers/:questionId — Saves a single
   * answer for a question within an in-progress attempt. Uses the
   * versioned, idempotent Answer Save Protocol with conflict detection.
   */
  fastify.post(
    "/attempts/:attemptId/answers/:questionId",
    {
      preHandler: [
        fastify.authenticate,
        fastify.requireOwnAttempt(Permission.AttemptAnswerSave, "attemptId"),
      ],
      schema: {
        params: SaveAnswerParamsSchema,
        body: SaveAnswerRequestSchema,
        security: cookieAuth,
        "x-role": ["Candidate"],
        response: {
          200: SaveAnswerResponseSchema,
          400: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const parsedParams = SaveAnswerParamsSchema.safeParse(request.params);
      if (!parsedParams.success) {
        return reply
          .code(400)
          .send(formatZodError(request.id, parsedParams.error));
      }
      const parsedBody = SaveAnswerRequestSchema.safeParse(request.body);
      if (!parsedBody.success) {
        return reply
          .code(400)
          .send(formatZodError(request.id, parsedBody.error));
      }
      const ctx = getRequestContext(request);
      const { attemptId, questionId } = parsedParams.data;
      // ADR-006: one operation now for the whole save-answer request, reused
      // by the answer protocol and the heartbeat lastActivityAt stamp.
      const now = fastify.now();
      const body = parsedBody.data;
      if (body.attemptId !== attemptId || body.questionId !== questionId) {
        throw new ValidationError("Path and body identifiers must match");
      }
      const presentedLease = readPresentedAttemptLease(request);

      let leaseToken: string | null = null;
      let saved: Awaited<ReturnType<typeof saveAnswer>>;
      try {
        const outcome = await executeInTransaction(
          fastify.db,
          async (tx) => {
            const txRepo = createAttemptRepo(tx);
            const candidateProfile = await getCandidateProfile(
              fastify,
              ctx,
              tx,
            );
            if (!candidateProfile) {
              // i18n-copy-allow: developer-diagnostic — thrown message never reaches the client; the error handler serializes the code only
              throw new NotFoundError("候选人资料不存在");
            }

            const { exams, enrollments, attempts } = createExamEngineRepos(
              {
                examRepo: createExamRepo(tx),
                attemptRepo: txRepo,
                enrollmentRepo: createEnrollmentRepo(tx),
              },
              ctx,
            );
            // Mint the EA capability via the canonical seam
            // (Enrollment → Attempt order). The canonical seam's locator read
            // doubles as the existence check; the ownership check runs against the
            // post-preparation attempt below.
            const cap = await lockEnrollmentAndAttempt(
              enrollments,
              attempts,
              attemptId,
            );
            // EXAM-ANSWER-PRECONDITION-CORRECTIVE-0: the canonical preparation seam
            // establishes the external preconditions a local Attempt mutation
            // requires — EA lock provenance (verified against these exact repos),
            // canonical deadline reconciliation (preserving freeze/grade behavior),
            // and the canonical effective deadline (computeEffectiveDeadline). It
            // mints the narrow opaque mutation evidence saveAnswer consumes. The
            // route no longer owns question-membership legality, effective-deadline
            // computation, or attempt.deadlineAt read-for-save — those live in
            // saveAnswer / the preparation seam.
            const preAttempt = await attempts.findById(attemptId);
            const saveEpisodeRepo = createInterruptionEpisodeRepoAdapter(
              createAttemptInterruptionRepo(tx),
              ctx,
            );
            const saveEventRepo = createInterruptionEventRepoAdapter(
              createAttemptInterruptionEventRepo(tx),
              ctx,
            );
            const saveResolution: SubmitInterruptionResolution =
              preAttempt?.status === "disrupted"
                ? {
                    mode: "active_interruption",
                    episodeRepo: saveEpisodeRepo,
                    eventRepo: saveEventRepo,
                    hint: {
                      policy:
                        preAttempt.interruptionTimingPolicySnapshot?.policy ??
                        "strict",
                      eligibleSeconds: null,
                      adjustmentId: null,
                      reasonCode: "deadline_terminalization",
                    },
                  }
                : {
                    mode: "none",
                    episodeRepo: saveEpisodeRepo,
                    eventRepo: saveEventRepo,
                  };
            // D8: the write-authorization witness is a lazy closure because the
            // exam policy is only needed at the persistence boundary. It runs
            // exactly once inside saveAnswer, after replay recognition and all
            // protocol rejections, immediately before answers/receipt writes.
            const leaseState: {
              guard: ReturnType<typeof createAttemptLeaseGuard> | null;
            } = { guard: null };
            const assertWriteAuthorized = async (): Promise<void> => {
              if (!leaseState.guard) {
                const attemptRow = await attempts.findById(attemptId);
                if (!attemptRow) throw new NotFoundError("Attempt not found");
                const examRow = await exams.findById(attemptRow.examId);
                if (!examRow) throw new NotFoundError("Exam not found");
                leaseState.guard = createAttemptLeaseGuard({
                  db: tx,
                  ctx,
                  exam: examRow,
                  now,
                  presentedToken: presentedLease,
                });
              }
              await leaseState.guard.assertHolder(attemptId);
            };
            const { attempt: currentAttempt, mutationContext } =
              await prepareReconciledAttemptMutation(
                exams,
                enrollments,
                attempts,
                createGradingWorksetRepoAdapter(
                  createAttemptGradingEntryRepo(tx),
                  ctx,
                ),
                cap,
                now,
                saveResolution,
                { assertWriteAuthorized },
              );
            if (currentAttempt.candidateId !== candidateProfile.id) {
              // i18n-copy-allow: developer-diagnostic — thrown message never reaches the client; the error handler serializes the code only
              throw new NotFoundError("尝试不存在");
            }

            // #301 §21 + canonical Save ordering (#301 §5, order
            // clarified in round 2): the route delegates the WHOLE Save Answer
            // action to the engine, whose actual order is
            //   attempt identity → frozen question membership (P1)
            //     → reconstruct AnswerState → status guards → effective-deadline
            //     guard → answer canonicalization (frozen-question-bound) →
            //     idempotency/version semantics → persist.
            // Question membership therefore precedes the status/deadline guards
            // (it is a ValidationError in saveAnswer, not a protocol rejection).
            // The route supplies only the frozen-question-bound canonicalizer and
            // inspects the returned semantic result to translate it to the wire
            // contract. It does NOT gate validation on attempt status, does NOT
            // validate membership, compute the effective deadline, reconstruct
            // AnswerState, or write attempt.answers itself.
            const saveResult = await saveAnswer(
              attempts,
              mutationContext,
              {
                attemptId,
                questionId,
                answer: body.answer,
                clientSeq: body.clientSeq,
                clientSavedAt: body.clientSavedAt,
                baseVersion: body.baseVersion,
              },
              validateAnswerForQuestion,
            );
            return {
              saved: saveResult,
              leaseToken: leaseState.guard?.takeToken() ?? null,
            };
          },
          {
            // #1006 D6.1: retry WARNs carry the SAME server-minted request.id as
            // the response x-request-id header and the framework request trace.
            // The identity is passed explicitly per call (no ambient/ALS state),
            // and only for the answer-save transaction.
            correlation: {
              requestId: request.id,
              attemptId,
              organizationId: ctx.organizationId,
              operation: "attempt.answer.save",
            },
          },
        );
        saved = outcome.saved;
        leaseToken = outcome.leaseToken;
      } catch (err) {
        if (err instanceof LeaseRevokedError) {
          // D8/Q7-a: save keeps its 200 + {accepted:false, reason} channel.
          // The old end stops writing/retrying; the reason is terminal for
          // this attempt (the client must not auto-retry).
          request.log.warn(
            {
              organizationId: ctx.organizationId,
              actorId: ctx.actorId,
              actorRole: ctx.role,
              attemptId,
              questionId,
              clientSeq: body.clientSeq,
              reason: "LEASE_REVOKED",
            },
            "Answer save rejected",
          );
          return reply.code(200).send(
            SaveAnswerRejectedSchema.parse({
              accepted: false,
              reason: "LEASE_REVOKED",
              message: getSaveAnswerMessage("LEASE_REVOKED"),
              serverVersion: 0,
              savedAt: now.toISOString(),
            }),
          );
        }
        throw err;
      }

      if (leaseToken !== null) {
        reply.setCookie(
          ATTEMPT_LEASE_COOKIE,
          leaseToken,
          attemptLeaseCookieOptions(),
        );
      }

      if (saved.accepted) {
        return SaveAnswerAcceptedSchema.parse({
          accepted: true,
          serverVersion: saved.serverVersion,
          savedAt: saved.savedAt,
        });
      }

      const conflict = saved.conflict;
      // #861: protocol rejections previously left ZERO server-side trace —
      // the verdict existed only in the (ephemeral) 200 body and in 30-day
      // advisory client telemetry. One structured WARN line is the maximal
      // reuse of existing machinery (request correlation via the automatic
      // reqId, no persistence, no schema/contract change, no answer content)
      // and makes "server rejected" greppable for investigations. This is
      // deliberately NOT a durable refusal record — the necessity/write-
      // amplification case failed the #861 decision frame (see
      // docs/operations/save-failure-evidence.md).
      request.log.warn(
        {
          // Tenant/actor scoping per docs/contracts/observability.md: this is
          // a business log line, so it must be searchable by organization.
          organizationId: ctx.organizationId,
          actorId: ctx.actorId,
          actorRole: ctx.role,
          attemptId,
          questionId,
          clientSeq: body.clientSeq,
          reason: conflict.reason,
          serverVersion: saved.serverVersion,
        },
        "Answer save rejected",
      );
      return SaveAnswerRejectedSchema.parse({
        accepted: false,
        reason: conflict.reason,
        message: getSaveAnswerMessage(conflict.reason),
        serverVersion: saved.serverVersion,
        savedAt: saved.savedAt,
        details:
          conflict.reason === "STALE_VERSION"
            ? { serverAnswer: conflict.latestAnswer }
            : undefined,
      });
    },
  );

  /**
   * POST /attempts/:attemptId/submit — Submits an in-progress or disrupted
   * attempt for grading. Grades inline when no subjective grading is
   * pending; a pending_manual attempt holds at `submitted` for the
   * manual-grading queue, which owns the terminal transition.
   */
  fastify.post(
    "/attempts/:attemptId/submit",
    {
      preHandler: [
        fastify.authenticate,
        fastify.requireOwnAttempt(Permission.AttemptSubmit, "attemptId"),
      ],
      schema: {
        params: SubmitAttemptRequestSchema,
        security: cookieAuth,
        "x-role": ["Candidate"],
        response: {
          200: LoadAttemptResponseSchema,
          400: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const parsed = SubmitAttemptRequestSchema.safeParse(request.params);
      if (!parsed.success) {
        return reply.code(400).send(formatZodError(request.id, parsed.error));
      }
      const ctx = getRequestContext(request);
      const { attemptId } = parsed.data;

      const candidateProfile = await getCandidateProfile(fastify, ctx);
      if (!candidateProfile) {
        throw new NotFoundError("Candidate profile not found");
      }

      const now = fastify.now();
      const presentedLease = readPresentedAttemptLease(request);
      const { attempt, leaseToken } = await submitAndGradeAttempt(
        fastify.db,
        ctx,
        attemptId,
        candidateProfile.id,
        now,
        { request },
        { presentedToken: presentedLease },
      );
      const exam = (await createExamRepo(fastify.db).findById(
        ctx,
        attempt.examId,
      )) as Exam | null;
      if (!exam) {
        throw new NotFoundError("Exam not found");
      }

      reply.header("Cache-Control", "no-store");
      if (leaseToken !== null) {
        reply.setCookie(
          ATTEMPT_LEASE_COOKIE,
          leaseToken,
          attemptLeaseCookieOptions(),
        );
      }
      return LoadAttemptResponseSchema.parse(
        toCandidateAttemptResponse(attempt, now, exam),
      );
    },
  );

  /**
   * POST /attempts/:attemptId/heartbeat — Updates the lastActivityAt
   * timestamp on an in-progress attempt to prevent disruption timeout.
   */
  fastify.post(
    "/attempts/:attemptId/heartbeat",
    {
      preHandler: [
        fastify.authenticate,
        fastify.requireOwnAttempt(Permission.AttemptHeartbeatSend, "attemptId"),
      ],
      schema: {
        params: HeartbeatRequestSchema,
        security: cookieAuth,
        "x-role": ["Candidate"],
        response: {
          200: heartbeatResponseSchema,
          400: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const parsed = HeartbeatRequestSchema.safeParse(request.params);
      if (!parsed.success) {
        return reply.code(400).send(formatZodError(request.id, parsed.error));
      }
      const ctx = getRequestContext(request);
      const { attemptId } = parsed.data;
      // ADR-006: one operation now for the heartbeat — used for both the
      // lastActivityAt stamp and the returned serverNow so they cannot drift.
      const now = fastify.now();
      const presentedLease = readPresentedAttemptLease(request);
      const attemptRepo = createAttemptRepo(fastify.db);

      // Ownership gate FIRST (authenticate → capability/ownership → holder).
      // The actual write below is a single conditional UPDATE.
      const owned = await getOwnedAttempt(fastify, ctx, attemptId);
      const exam = (await createExamRepo(fastify.db).findById(
        ctx,
        owned.examId,
      )) as Exam | null;
      if (!exam) throw new NotFoundError("Exam not found");

      const heartbeatError = () =>
        new InvalidStateTransitionError(
          "Cannot heartbeat attempt: status changed or attempt not found",
        );

      // Policy off: the existing status-qualified write, unchanged.
      if (!requiresSingleDeviceAnswering(exam.controlFlags)) {
        const updated = await attemptRepo.refreshLastActivityIfInProgress(
          ctx,
          attemptId,
          now,
        );
        if (!updated) throw heartbeatError();
        return { ok: true as const, serverNow: now.toISOString() };
      }

      if (isTerminalAttemptStatus(owned.status)) {
        throw heartbeatError();
      }

      // Presented token: ONE conditional UPDATE carrying the active lease's
      // token digest + the attempt's current generation in the same WHERE as
      // org/id/status. No pre-read decides this path.
      if (presentedLease !== null) {
        const updated =
          await attemptRepo.refreshLastActivityIfInProgressAndHolder(
            ctx,
            attemptId,
            now,
            hashToken(presentedLease),
          );
        if (updated) {
          return { ok: true as const, serverNow: now.toISOString() };
        }
      }

      // Zero rows (or no token): classify the already-passed ownership premise
      // before any recovery write. A terminal status is not a lease issue.
      const current = await attemptRepo.findById(ctx, attemptId);
      if (!current || isTerminalAttemptStatus(current.status)) {
        throw heartbeatError();
      }

      // Recovery path ONLY: the Attempt row lock serializes the gossip-free
      // first-request mint / generation-0 same-session bootstrap. The update
      // still carries the generation in its WHERE (no read-then-write
      // heartbeat decision).
      const recovered = await executeInTransaction(
        fastify.db,
        async (tx) => {
          const txAttempts = createAttemptRepo(tx);
          const locked = await txAttempts.findByIdForUpdate(ctx, attemptId);
          if (!locked) throw new NotFoundError("Attempt not found");
          if (isTerminalAttemptStatus(locked.status)) throw heartbeatError();
          const txExam = (await createExamRepo(tx).findById(
            ctx,
            locked.examId,
          )) as Exam | null;
          if (!txExam) throw new NotFoundError("Exam not found");
          const generation = await createAttemptLeaseRepo(tx).readGeneration(
            ctx,
            attemptId,
          );
          if (generation === null) throw new NotFoundError("Attempt not found");
          const lease = createAttemptLeaseGuard({
            db: tx,
            ctx,
            exam: txExam,
            now,
            presentedToken: presentedLease,
          });
          await lease.assertHolder(attemptId);
          const updated =
            await txAttempts.refreshLastActivityIfInProgressAtGeneration(
              ctx,
              attemptId,
              now,
              generation,
            );
          return {
            updated,
            leaseToken: lease.takeToken(),
            status: locked.status,
          };
        },
        { isolationLevel: "read committed" },
      );
      if (!recovered.updated) {
        // Zero rows after the holder proof: a non-in_progress status is the
        // pre-existing terminal/disruption signal; a still-in_progress row
        // means the generation moved (lease no longer current).
        if (recovered.status !== "in_progress") {
          throw heartbeatError();
        }
        throw new LeaseRevokedError();
      }
      if (recovered.leaseToken !== null) {
        reply.setCookie(
          ATTEMPT_LEASE_COOKIE,
          recovered.leaseToken,
          attemptLeaseCookieOptions(),
        );
      }
      return { ok: true as const, serverNow: now.toISOString() };
    },
  );

  /**
   * POST /attempts/:attemptId/restore — Explicitly restores a disrupted
   * attempt. ADR-013 §6: returns the frozen restore response
   * contract (command acknowledgement + candidate-safe compensation summary).
   * The response deliberately does NOT expose internal interruption evidence
   * (episode id, detected event, adjustment ledger) — those remain
   * server-side authority. The candidate client re-reads the authoritative
   * take-snapshot via GET after this returns.
   *
   * Lifecycle outcomes:
   *   - `restored` — disrupted → in_progress (possibly with bounded_grace grant);
   *   - `already_in_progress` — the attempt was already active;
   *   - `terminal` — the attempt was already terminal on entry, or the
   *     deadline reconciliation submitted it during this transaction.
   *     All three outcomes return 200 (the terminalization is authoritative).
   */
  fastify.post(
    "/attempts/:attemptId/restore",
    {
      preHandler: [
        fastify.authenticate,
        fastify.requireOwnAttempt(Permission.AttemptRestore, "attemptId"),
      ],
      schema: {
        params: RestoreAttemptRequestSchema,
        security: cookieAuth,
        "x-role": ["Candidate"],
        response: {
          200: RestoreAttemptResponseSchema,
          400: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const parsed = RestoreAttemptRequestSchema.safeParse(request.params);
      if (!parsed.success) {
        return reply.code(400).send(formatZodError(request.id, parsed.error));
      }
      const ctx = getRequestContext(request);
      const { attemptId } = parsed.data;
      await getOwnedAttempt(fastify, ctx, attemptId);

      // ADR-006: one operation now, captured once at the route entry and
      // threaded through the entire restore transaction.
      const now = fastify.now();
      const presentedLease = readPresentedAttemptLease(request);

      const restored = await executeInTransaction(fastify.db, async (tx) => {
        const { exams, attempts, enrollments } = createExamEngineRepos(
          {
            examRepo: createExamRepo(tx),
            attemptRepo: createAttemptRepo(tx),
            enrollmentRepo: createEnrollmentRepo(tx),
          },
          ctx,
        );
        const gradingWorksetRepo = createGradingWorksetRepoAdapter(
          createAttemptGradingEntryRepo(tx),
          ctx,
        );

        // Mint the EA capability via the canonical seam.
        const cap = await lockEnrollmentAndAttempt(
          enrollments,
          attempts,
          attemptId,
        );

        // ADR-030 D8: the holder proof runs AFTER the canonical EA lock and
        // BEFORE any state change/compensation. A pre-lease in-flight attempt
        // mints its first lease here (M-01). Terminal attempts are the
        // read-only exemption (the restore is a terminal reconstruction).
        const lockedAttempt = await attempts.findById(attemptId);
        if (!lockedAttempt) throw new NotFoundError("Attempt not found");
        const txExam = await exams.findById(lockedAttempt.examId);
        if (!txExam) throw new NotFoundError("Exam not found");
        const lease = createAttemptLeaseGuard({
          db: tx,
          ctx,
          exam: txExam,
          now,
          presentedToken: presentedLease,
        });
        const holder = isTerminalAttemptStatus(lockedAttempt.status)
          ? null
          : await lease.assertHolder(attemptId);

        // Build interruption repos (R12: restore uses EA seam, these are
        // the additional repos needed by restoreInterruptedAttempt).
        const episodeRepo = createInterruptionEpisodeRepoAdapter(
          createAttemptInterruptionRepo(tx),
          ctx,
        );
        const eventRepo = createInterruptionEventRepoAdapter(
          createAttemptInterruptionEventRepo(tx),
          ctx,
        );
        const adjustmentRepo = createTimeAdjustmentRepoAdapter(
          createAttemptTimeAdjustmentRepo(tx),
          ctx,
        );

        // Composed restore: handles policy evaluation, deadline
        // reconciliation, time grant (bounded_grace), and lifecycle.
        const restoreResult = await restoreInterruptedAttempt(
          exams,
          attempts,
          enrollments,
          episodeRepo,
          eventRepo,
          adjustmentRepo,
          gradingWorksetRepo,
          cap,
          now,
          {
            compensation: "frozen",
            ...(holder
              ? {
                  expectedGeneration: holder.generation,
                  readCurrentGeneration: holder.readCurrentGeneration,
                }
              : {}),
          },
        );
        return { restoreResult, leaseToken: lease.takeToken() };
      });
      const restoreResult = restored.restoreResult;

      // Project the engine result onto the frozen candidate-facing contract.
      // The engine `lifecycle` union includes `terminal` (already-terminal
      // on entry, or deadline-reconciliation submitted). All three outcomes
      // (`restored`, `already_in_progress`, `terminal`) are legitimate 200
      // results — the schema accepts them all.
      const exam = (await createExamRepo(fastify.db).findById(
        ctx,
        restoreResult.attempt.examId,
      )) as Exam | null;
      if (!exam) {
        throw new NotFoundError("Exam not found");
      }
      reply.header("Cache-Control", "no-store");
      if (restored.leaseToken !== null) {
        reply.setCookie(
          ATTEMPT_LEASE_COOKIE,
          restored.leaseToken,
          attemptLeaseCookieOptions(),
        );
      }
      return RestoreAttemptResponseSchema.parse({
        lifecycle: restoreResult.lifecycle,
        compensation: {
          policy: restoreResult.compensation.policy,
          addedSeconds: restoreResult.compensation.addedSeconds,
        },
        attempt: toCandidateAttemptResponse(restoreResult.attempt, now, exam),
      });
    },
  );
}
