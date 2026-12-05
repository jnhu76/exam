import type {
  Exam,
  ExamAttempt,
  ExamEnrollment,
  QuestionSnapshot,
  SubmitSource,
} from "@exam/domain";
import {
  AttemptLateEntryClosedError,
  AttemptStartSubmitInfeasibleError,
  AttemptSubmitTooEarlyError,
  AttemptDeadlineExceedsExamCloseError,
  ExamNotOpenError,
  InvalidStateTransitionError,
  NotFoundError,
  ValidationError,
  MaxAttemptsReachedError,
  ExamAlreadyPassedError,
  RetakeDeferredError,
  GradingStatus,
  requiresManualGrading,
} from "@exam/domain";
import { buildSubmittedAnswersSnapshot } from "./answerProtocol.js";
import {
  materializeAttemptPresentation,
  type RandomSource,
} from "./attemptPresentation.js";
import { isCandidateRetakeDeferred } from "./candidateResultVisibility.js";
import {
  calculateDeadlineAt,
  computeEffectiveDeadline,
  computeSyncDeadline,
} from "./timer.js";
import type { ExamRepository } from "./examCommands.js";
import { assertTransition as assertEnrollmentTransition } from "./enrollmentStateMachine.js";
import {
  transition,
  isTransitionOk,
  type AttemptCommand,
} from "./attemptStateMachine.js";
import type { GradingWorksetRepository } from "./gradingWorkset.js";
import {
  materializeGradingWorkset,
  validateGradingWorksetConsistency,
} from "./gradingWorkset.js";
import type {
  InterruptionEpisodeRepository,
  InterruptionEventRepository,
  TimeAdjustmentRepository,
} from "./interruptionRepositories.js";
import type {
  RestoreHolderGeneration,
  SubmitInterruptionResolution,
} from "./restoreInterruption.js";
import {
  resolveActiveInterruptionOnTerminalization,
  restoreInterruptedAttempt,
} from "./restoreInterruption.js";
import { resolveAttemptTimingPolicySnapshotFromExam } from "./interruptionPolicy.js";
import {
  lockEnrollmentAndActiveAttempt,
  type EnrollmentActiveAttemptLock,
} from "./lockSeam.js";
import {
  ensureStartAdmission,
  type AdmissionDeps,
  type ExamAdmissionRecord,
} from "./admissionCommands.js";

/**
 * One accepted SaveAnswer replay receipt (#669): the semantic minimum
 * needed to recognize and replay a prior acceptance for one
 * (attempt, questionId, clientSeq) key.
 *
 * SEMANTIC_RECEIPT_FIELDS:
 *   - answerIdentity — the storage representation of the canonical answer
 *     identity (sha256 over the deterministic serialization of the
 *     accepted canonical value). Identity remains DEFINED by structural
 *     equality of canonical values (rich-content-semantic-contract §3.1/§12);
 *     the digest is a collision-resistant representation, not the semantic
 *     authority.
 *   - version / savedAt — the acknowledgement fields replay must reproduce
 *     verbatim (prior serverVersion + prior savedAt).
 *
 * The full answer payload is deliberately NOT retained: replay equality is
 * decided on identity, and the CONFLICTING_PAYLOAD `latestAnswer` field is
 * engine-internal only (never serialized to the wire for that reason).
 */
export interface AnswerReceipt {
  questionId: string;
  clientSeq: number;
  answerIdentity: string;
  version: number;
  savedAt: Date;
}

/** Repository interface for persisting exam attempt records. */
export interface AttemptRepository {
  findById(attemptId: string): Promise<ExamAttempt | null> | ExamAttempt | null;
  findByIdForUpdate(
    attemptId: string,
  ): Promise<ExamAttempt | null> | ExamAttempt | null;
  findActiveByEnrollment(
    enrollmentId: string,
  ): Promise<ExamAttempt | null> | ExamAttempt | null;
  findByEnrollmentAndAttemptNo(
    enrollmentId: string,
    attemptNo: number,
  ): Promise<ExamAttempt | null> | ExamAttempt | null;
  create(
    input: Omit<ExamAttempt, "id" | "createdAt" | "updatedAt"> & {
      id?: string;
    },
  ): Promise<ExamAttempt> | ExamAttempt;
  update(
    attemptId: string,
    data: Partial<ExamAttempt>,
  ): Promise<ExamAttempt | null> | ExamAttempt | null;
  /**
   * Atomic status-qualified heartbeat write. Updates `lastActivityAt`
   * iff the row is still `in_progress`, returning the updated row or null
   * (zero rows). This is the write-time predicate that closes the
   * heartbeat/scanner TOCTOU: a `disrupted` or terminal row updates zero
   * rows and cannot produce heartbeat success.
   */
  refreshLastActivityIfInProgress(
    attemptId: string,
    now: Date,
  ): Promise<ExamAttempt | null> | ExamAttempt | null;
  /**
   * O(1) indexed replay lookup for ONE replay key (#669) — the
   * receipt for (attemptId, questionId, clientSeq) if a prior save accepted
   * it, else null. Receipt and accepted answer mutation share the caller's
   * transaction: implementations MUST use the same transaction-scoped handle
   * the rest of this repository uses.
   */
  findAnswerReceipt(
    attemptId: string,
    questionId: string,
    clientSeq: number,
  ): Promise<AnswerReceipt | null> | AnswerReceipt | null;
  /**
   * Appends one immutable replay receipt. Part of the SaveAnswer protocol
   * commit: the caller (saveAnswer) invokes it in the same transaction as the
   * accepted answers write, so receipt creation and answer acceptance are one
   * atomic protocol commit. Duplicate keys are rejected by the database
   * unique constraint (one replay key → at most one accepted canonical
   * identity) — production paths never reach it because every save serializes
   * on the Attempt row lock before deciding.
   */
  appendAnswerReceipt(attemptId: string, receipt: AnswerReceipt): Promise<void>;
}

/** Repository interface for persisting exam enrollment records. */
export interface EnrollmentRepository {
  findByExamAndCandidate(
    examId: string,
    candidateId: string,
  ): Promise<ExamEnrollment | null> | ExamEnrollment | null;
  findByExamAndCandidateForUpdate(
    examId: string,
    candidateId: string,
  ): Promise<ExamEnrollment | null> | ExamEnrollment | null;
  create(
    input: Omit<ExamEnrollment, "id" | "createdAt" | "updatedAt"> & {
      id?: string;
    },
  ): Promise<ExamEnrollment> | ExamEnrollment;
  update(
    enrollmentId: string,
    data: Partial<ExamEnrollment>,
  ): Promise<ExamEnrollment | null> | ExamEnrollment | null;
}

/** Exam statuses that are considered open for candidate participation. */
const OPEN_STATUSES: Set<string> = new Set(["published", "open"]);

/** Error message returned when a candidate is not enrolled in the exam. */
const NOT_ENROLLED_MESSAGE =
  "Candidate is not enrolled in this exam. An Admin must assign the candidate first.";

/** Result returned when starting or restoring an attempt. */
export interface StartAttemptResult {
  attempt: ExamAttempt;
  isNew: boolean;
}

/**
 * OPEN gates for a candidate start, evaluated against ONE exam snapshot.
 * Throws the established EXAM_NOT_OPEN contract on the pre-lock fast-path
 * read and again on the new-attempt path's authoritative locked re-read;
 * the messages are message-level distinctions only (same error type, same
 * wire contract). Returns the timed_sync shared deadline so callers never
 * derive it from a snapshot other than the one these gates validated.
 */
function assertExamOpenForStart(
  exam: Exam,
  now: Date,
): { syncDeadline: Date | null } {
  if (!OPEN_STATUSES.has(exam.status)) {
    throw new ExamNotOpenError("Exam is not open");
  }

  // Admission window. openAt gates every mode; closeAt gates only when the
  // exam carries one (untimed has no closeAt — canonical timing matrix).
  if (now < exam.openAt || (exam.closeAt !== null && now >= exam.closeAt)) {
    throw new ExamNotOpenError("Current time is outside exam open window");
  }

  // timed_sync entry is owned by the operator-triggered sitting (Model A
  // freeze, docs/contracts/timed-sync-semantics.md). Before T0 there is no
  // shared clock to join; after the global deadline a new attempt would be
  // born expired. Both keep the EXAM_NOT_OPEN (409) contract — the distinction
  // is message-level only.
  let syncDeadline: Date | null = null;
  if (exam.timingMode === "timed_sync") {
    if (exam.syncStartedAt === null) {
      throw new ExamNotOpenError("Synchronized exam has not been started");
    }
    syncDeadline = computeSyncDeadline(exam);
    if (syncDeadline !== null && now.getTime() >= syncDeadline.getTime()) {
      throw new ExamNotOpenError("Synchronized exam deadline has passed");
    }
  }
  return { syncDeadline };
}

/** Options for customizing the un-assigned candidate error behavior. */
export interface StartAttemptOptions {
  unassignedErrorFactory?: (message: string) => Error;
  /**
   * #294 — injectable RNG seam for the per-attempt presentation materializer.
   * Production defaults to Math.random inside the materializer; tests inject
   * a deterministic sequence so shuffle behavior is proven without
   * probability. The draw happens exactly once per new-attempt creation;
   * resume/restore never re-randomizes.
   */
  rng?: RandomSource;
  /**
   * Answer-lease holder guard (ADR-030 D8, #645). When the exam requires
   * single-device answering, the route supplies this so the `in_progress`
   * resume and `disrupted` restore branches validate the CURRENT holder inside
   * the A lock, before returning the paper/answers or performing the restore.
   * For a pre-lease in-flight attempt (generation 0, no active lease) the guard
   * mints the first lease for the current session. Throws `LeaseRevokedError`
   * for a non-holder. An exam that does not require single-device answering
   * resolves `undefined`: no generation guard is handed to the restore.
   */
  lease?: {
    assertHolder(
      attemptId: string,
    ): Promise<RestoreHolderGeneration | undefined>;
  };
}

/** Required interruption/grading dependencies for the restore path. */
export interface StartOrRestoreDependencies {
  episodeRepo: InterruptionEpisodeRepository;
  eventRepo: InterruptionEventRepository;
  adjustmentRepo: TimeAdjustmentRepository;
  gradingWorksetRepo: GradingWorksetRepository;
}

/**
 * #292 — durable admission gate. REQUIRED (fail-closed) whenever the exam's
 * frozen controlFlags have requireQueue=true; irrelevant otherwise. There is
 * no in-engine default: omitting it for a requireQueue exam throws, so a
 * caller cannot silently bypass admission.
 */
export interface StartAdmissionDependency {
  admission: AdmissionDeps;
}

/**
 * Starts or restores an exam attempt for the given candidate.
 *
 * Uses the canonical Enrollment→active-Attempt lock seam (R3/R8). If an
 * active in-progress attempt exists, returns it directly. If a disrupted
 * attempt exists, restores it via the composed restore command. Otherwise,
 * validates eligibility and creates a new attempt with the interruption
 * timing policy snapshot.
 *
 * NEW-attempt lifecycle authority (H-08): the new-attempt path re-reads the
 * exam under the Exam row write lock (Enrollment → Attempt → Exam, the
 * terminal Exam position shared with restore/operator-grant/scanner) and
 * re-applies the OPEN gates before any state changes. The plain pre-seam
 * read is a fast path only; close/cancel commits that raced the pre-lock
 * read are observed by the locked re-read, so no attempt can be created
 * from a stale OPEN snapshot. Resume/restore never take this extra lock
 * (resume mutates nothing; restore locks the exam inside the composed
 * restore command), and close/cancel cannot pass its unresolved-attempt
 * guard while a committed in_progress/disrupted attempt exists.
 *
 * All interruption and grading repos are REQUIRED — there is no valid
 * production or test invocation that omits them.
 */
export async function startOrRestoreAttempt(
  examRepo: ExamRepository,
  enrollmentRepo: EnrollmentRepository,
  attemptRepo: AttemptRepository,
  examId: string,
  candidateId: string,
  now: Date,
  options: StartAttemptOptions &
    StartOrRestoreDependencies &
    Partial<StartAdmissionDependency>,
): Promise<StartAttemptResult> {
  const exam = await examRepo.findById(examId);
  if (!exam) {
    throw new ValidationError("Exam not found");
  }

  // Fast-path gates on the plain read. Resume/restore take this read only;
  // the NEW-attempt path re-applies the SAME gates below under the Exam row
  // lock (H-08) — a start that read OPEN before a concurrent close/cancel
  // committed must not decide from this stale snapshot.
  assertExamOpenForStart(exam, now);

  // Use the canonical Enrollment→active-Attempt lock seam (R3).
  let lockResult: EnrollmentActiveAttemptLock;
  try {
    lockResult = await lockEnrollmentAndActiveAttempt(
      enrollmentRepo,
      attemptRepo,
      examId,
      candidateId,
    );
  } catch (err) {
    // Convert NotFoundError from the seam to the caller's expected error type.
    if (err instanceof NotFoundError) {
      throw options.unassignedErrorFactory
        ? options.unassignedErrorFactory(NOT_ENROLLED_MESSAGE)
        : new ValidationError(NOT_ENROLLED_MESSAGE);
    }
    throw err;
  }

  if (lockResult.activeAttempt) {
    if (lockResult.activeAttempt.status === "in_progress") {
      // D8: resume returns the full paper + confirmed answers, so the holder
      // proof is checked under the A lock before any response construction.
      await options.lease?.assertHolder(lockResult.activeAttempt.id);
      return { attempt: lockResult.activeAttempt, isNew: false };
    }
    if (
      lockResult.activeAttempt.status === "disrupted" &&
      lockResult.capability
    ) {
      // D8: check/mint under the A lock BEFORE the restore mutates state; the
      // generation result is the restore command's explicit expected value.
      const holder = await options.lease?.assertHolder(
        lockResult.activeAttempt.id,
      );
      const result = await restoreInterruptedAttempt(
        examRepo,
        attemptRepo,
        enrollmentRepo,
        options.episodeRepo,
        options.eventRepo,
        options.adjustmentRepo,
        options.gradingWorksetRepo,
        lockResult.capability,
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
      return { attempt: result.attempt, isNew: false };
    }
    throw new ValidationError(
      `Cannot start: active attempt in unexpected state ${lockResult.activeAttempt.status}`,
    );
  }

  // No active attempt — validate and create a new one.
  // The seam already locked the enrollment; use it directly.
  const enrollment = lockResult.enrollment;

  // H-08: authoritative final-state recheck. LOCK ORDER: Enrollment →
  // (Attempt) → Exam — the same terminal Exam position as the restore,
  // operator-grant, and deadline-scanner paths. The lock is acquired BEFORE
  // the attempt INSERT, so this transaction never holds the exam row's
  // FK-induced FOR KEY SHARE while another transaction waits an Exam write
  // lock on it (no start-vs-start 40P01 upgrade cycle). INVARIANT (I1): a
  // start that read OPEN above, before a concurrent close/cancel committed,
  // is serialized here behind that commit and re-decides on the locked,
  // latest-committed row — under READ COMMITTED the locking read cannot
  // return the stale pre-close snapshot. The same Exam write lock conflicts
  // with the admin transition executor's first-statement FOR UPDATE, which
  // (with that executor's READ COMMITTED snapshot) makes the close/cancel
  // unresolved-attempt guard observe this attempt once it commits (I2).
  // Every new-attempt decision below reads the authoritative row only.
  const authoritativeExam = await examRepo.findByIdForUpdate(examId);
  if (!authoritativeExam) {
    throw new ValidationError("Exam not found");
  }
  const { syncDeadline: authoritativeSyncDeadline } = assertExamOpenForStart(
    authoritativeExam,
    now,
  );

  if (
    authoritativeExam.retakePolicy === "max_attempts" &&
    enrollment.attemptCount >= authoritativeExam.maxAttempts
  ) {
    throw new MaxAttemptsReachedError("Maximum attempt count reached");
  }

  if (authoritativeExam.retakePolicy === "pass_then_stop") {
    // #324: the retake-defer decision is made UNDER the enrollment
    // lock — the SAME serialization boundary the grading finalizer uses when it
    // commits finalScore/finalPassed/finalAttemptId. A decision made from a
    // pre-transaction read (the round-1 route pre-check) could observe
    // pre-terminalization state and, once grading commits, leak a pass/fail
    // oracle (passed 409 vs failed 201) while the result is hidden. Under the
    // lock, terminalization either already committed — in which case we defer
    // BOTH outcomes until the result is visible — or it is still blocked behind
    // us. The final attempt row is read non-locking; because the finalizer
    // writes attempt-terminal and enrollment-final in one transaction, a
    // committed finalAttemptId always resolves to committed attempt state.
    const finalAttempt = enrollment.finalAttemptId
      ? await attemptRepo.findById(enrollment.finalAttemptId)
      : null;
    if (
      isCandidateRetakeDeferred(authoritativeExam, enrollment, finalAttempt)
    ) {
      throw new RetakeDeferredError();
    }
    if (enrollment.finalPassed === true) {
      throw new ExamAlreadyPassedError("Already passed this exam");
    }
  }

  // #292: durable admission gates the NEW-attempt path only — resume and
  // restore return earlier without consulting the queue (admission gates
  // START, not re-entry). The gate runs inside this transaction AFTER the
  // enrollment lock; consumption is committed atomically with the attempt
  // create below, so "admitted → attempt" has no crash window and no
  // duplicate-admission path.
  let admission: AdmissionDeps | null = null;
  let admissionRecord: ExamAdmissionRecord | null = null;
  if (authoritativeExam.controlFlags.requireQueue) {
    if (!options.admission) {
      throw new ValidationError(
        "Admission gate dependency is required when the exam requires queue admission",
      );
    }
    admission = options.admission;
    admissionRecord = await ensureStartAdmission(
      admission,
      authoritativeExam,
      candidateId,
      now,
    );
  }

  // ADR-005: late-entry cutoff on a NEW attempt only.
  // For timed_sync the buffer is anchored at the operator-
  // triggered sitting start (T0), not at openAt — the buffer is relative to
  // when the sitting actually began. The null-anchor branch is unreachable
  // (the pre-T0 guard above already threw) but keeps the type honest.
  if (authoritativeExam.latestStartOffsetMinutes != null) {
    const lateEntryAnchor =
      authoritativeExam.timingMode === "timed_sync"
        ? authoritativeExam.syncStartedAt
        : authoritativeExam.openAt;
    if (lateEntryAnchor !== null) {
      const latestStartAt = new Date(
        lateEntryAnchor.getTime() +
          authoritativeExam.latestStartOffsetMinutes * 60_000,
      );
      if (now.getTime() > latestStartAt.getTime()) {
        throw new AttemptLateEntryClosedError({ latestStartAt, now });
      }
    }
  }

  const attemptNo = enrollment.attemptCount + 1;
  // Deadline model per timing mode. timed_window carries a personal
  // deadline (start instant + duration). timed_sync copies the sitting's
  // SHARED global deadline (derived from the durable T0, never from this
  // candidate's start instant — two starts at different instants resolve to
  // the same value). The global closeAt of a deadline-mode exam must never
  // be mis-modelled as a personal deadline (computeEffectiveDeadline derives
  // it from the exam row). Canonical policy validation guarantees
  // durationMinutes for reachable timed_window exams; the null guard keeps
  // that type-honest.
  const deadlineAt =
    authoritativeExam.timingMode === "timed_window" &&
    authoritativeExam.durationMinutes !== null
      ? calculateDeadlineAt(now, authoritativeExam.durationMinutes)
      : authoritativeExam.timingMode === "timed_sync"
        ? authoritativeSyncDeadline
        : null;

  // A NEW attempt must retain a non-empty candidate manual-submit window:
  // candidate submit is legal at/after earliestSubmitAt, while the effective
  // deadline expires at equality, so feasibility requires strict `<`.
  //
  // INVARIANT: new attempts only — resume/restore must never hit this check —
  // and a rejection must precede both the attempt create and the enrollment
  // update. The effective deadline flows through the canonical kernel so
  // every timing mode shares one rule; a null deadline never rejects.
  if (authoritativeExam.minSubmitAfterStartMinutes != null) {
    const effectiveDeadline = computeEffectiveDeadline(authoritativeExam, {
      deadlineAt,
    });
    if (effectiveDeadline !== null) {
      const earliestSubmitAt = calculateDeadlineAt(
        now,
        authoritativeExam.minSubmitAfterStartMinutes,
      );
      if (earliestSubmitAt.getTime() >= effectiveDeadline.getTime()) {
        throw new AttemptStartSubmitInfeasibleError({
          earliestSubmitAt,
          effectiveDeadline,
        });
      }
    }
  }

  const snapshot =
    resolveAttemptTimingPolicySnapshotFromExam(authoritativeExam);

  const attempt = await attemptRepo.create({
    organizationId: authoritativeExam.organizationId,
    examId,
    enrollmentId: enrollment.id,
    candidateId,
    attemptNo,
    status: "in_progress",
    questionSnapshot: materializeAttemptPresentation(
      authoritativeExam.questionSnapshot as QuestionSnapshot[],
      authoritativeExam.controlFlags,
      options.rng,
    ),
    answers: [],
    startedAt: now,
    deadlineAt,
    lastActivityAt: now,
    interruptionTimingPolicySnapshot: snapshot,
  });

  // #292: consume the admission membership in the SAME transaction as the
  // attempt create (THE atomic admitted → start boundary). The enrollment
  // lock serializes concurrent starts, so the CAS below cannot race; zero
  // rows is a programming error and must abort the whole transaction.
  if (admission) {
    const consumed = await admission.repo.consumeActive(
      authoritativeExam.organizationId,
      examId,
      candidateId,
      now,
      attempt.id,
    );
    if (!consumed) {
      throw new ValidationError(
        "Admission membership was not consumable for this start",
      );
    }
  }

  if (enrollment.status !== "started") {
    assertEnrollmentTransition(enrollment.status, "started");
  }
  const updatedEnrollment = await enrollmentRepo.update(enrollment.id, {
    status: "started",
    attemptCount: attemptNo,
  });
  if (!updatedEnrollment) {
    throw new ValidationError("Enrollment not found after update");
  }

  return { attempt, isNew: true };
}

/**
 * Submits an attempt, transitioning in_progress/disrupted -> submitted.
 *
 * This is the SINGLE authoritative submit/freeze/materialization seam.
 * A successful return guarantees:
 *
 *   - `submitted_answers` is frozen from draft answers
 *   - exactly one grading entry exists per frozen question
 *   - every grading entry is consistent with frozen grading truth
 *   - attempt lifecycle state is consistent with the grading workset
 *
 * Row-lock discipline: the attempt is read via `findByIdForUpdate` so the
 * read → validate → write window is serialized against a concurrent
 * deadline-scanner autoSubmit (and admin force-submit) on the same row.
 *
 * ADR-005 guard ordering (binding):
 * 1. Idempotent already-submitted path FIRST: if the attempt is already in a
 *    terminal/post-submit state (submitted/graded), validate the
 *    existing workset for exact consistency and return it as-is. A re-submit
 *    after the deadline scanner already submitted must not be re-rejected by
 *    the early-submit guard.
 * 2. State-machine transition assertion.
 * 3. Only for a genuine in_progress/disrupted -> submitted transition with
 *    `source === "candidate"` -> apply minSubmitAfterStartMinutes. Other
 *    sources (deadline_scanner/proctor/system) bypass it.
 *
 * Workset materialization is owned by this function, NOT by callers. The
 * `gradingWorksetRepo` parameter is REQUIRED — there is no valid production
 * invocation that skips grading workset ownership.
 */
export async function submitAttempt(
  attemptRepo: AttemptRepository,
  gradingWorksetRepo: GradingWorksetRepository,
  attemptId: string,
  now: Date,
  opts: {
    source?: SubmitSource;
    minSubmitAfterStartMinutes?: number | null;
    /**
     * Why the attempt is being submitted. Defaults to `'manual'`
     * (candidate submit). Deadline auto-submit callers pass `'deadline'`.
     * Persisted to `exam_attempts.submission_reason` alongside the frozen
     * `submitted_answers` snapshot.
     */
    submissionReason?: "manual" | "deadline";
    /**
     * Interruption resolution for submit terminalization (R1/R9).
     * REQUIRED for every submit call. The caller must provide:
     * - `mode: "none"` when the attempt is `in_progress` (no active interruption).
     * - `mode: "active_interruption"` when the attempt is `disrupted`, with the
     *   policy evaluator's output hint.
     *
     * Under-lock enforcement:
     * - `disrupted + mode=none` → fail closed.
     * - `in_progress + mode=active_interruption` → fail closed.
     */
    resolution: SubmitInterruptionResolution;
    /**
     * Actual instant at which this caller observed/processed the
     * terminalization. Used ONLY as the `terminalized` interruption event's
     * `occurredAt`; never as `submittedAt`.
     *
     * Deadline submission callers pass `now` because their `submitAttempt`
     * time argument is the business-effective deadline D (backdated), while
     * the interruption outcome records when the terminalization was actually
     * processed. Defaults to `now` for callers whose submit time already IS
     * the observation instant (manual submit, admin force-submit).
     */
    terminalizationObservedAt?: Date;
  },
): Promise<ExamAttempt> {
  const attempt = await attemptRepo.findByIdForUpdate(attemptId);
  if (!attempt) {
    throw new ValidationError("Attempt not found");
  }

  // R1/R9: resolve interruption terminalization BEFORE the status transition.
  // Every submit call provides an explicit resolution. The resolution function
  // enforces the under-lock status/mode consistency rules.
  await resolveActiveInterruptionOnTerminalization(
    attempt,
    opts.resolution,
    opts.terminalizationObservedAt ?? now,
  );

  const existingEntries = await gradingWorksetRepo.findByAttempt(attemptId);

  // 1. Idempotent already-submitted path — runs BEFORE any other check.
  // Do NOT rebuild submittedAnswers here — return the existing
  // frozen snapshot + reason + submittedAt unchanged (double-submit safety).
  // Validate the existing workset for exact consistency — fail
  // closed on partial, mismatched, or extra entries.
  if (attempt.status === "submitted" || attempt.status === "graded") {
    validateGradingWorksetConsistency(attempt, existingEntries);
    return attempt;
  }

  // 2. State-machine transition assertion.
  const result = transition(attempt.status, "submit" as AttemptCommand);
  if (!isTransitionOk(result)) {
    throw new InvalidStateTransitionError(
      `Cannot submit attempt in ${attempt.status} state`,
    );
  }

  // 3. Candidate min-submit guard (source-gated).
  if (opts.source === "candidate" && opts.minSubmitAfterStartMinutes != null) {
    const startedAt = attempt.startedAt;
    if (startedAt) {
      const earliestSubmitAt = new Date(
        startedAt.getTime() + opts.minSubmitAfterStartMinutes * 60_000,
      );
      if (now.getTime() < earliestSubmitAt.getTime()) {
        throw new AttemptSubmitTooEarlyError({
          earliestSubmitAt,
          remainingSeconds: Math.ceil(
            (earliestSubmitAt.getTime() - now.getTime()) / 1000,
          ),
        });
      }
    }
  }

  // 4. Fresh-submit precondition: zero pre-existing grading entries.
  // If entries exist before the authoritative submission freeze, the model is
  // violated — fail closed. Do not merge, fill gaps, or delete-and-rebuild.
  if (existingEntries.length > 0) {
    throw new Error(
      `Grading workset entries exist before authoritative submission freeze ` +
        `for attempt ${attemptId}: found ${existingEntries.length} entries. ` +
        "The submit freeze barrier must be the sole workset creation authority.",
    );
  }

  // 5. Submit freeze barrier (ADR-008): normalize the locked draft
  // answers into a clean SubmittedAnswersSnapshot BEFORE the status flip.
  const submittedAnswers = buildSubmittedAnswersSnapshot(
    attempt.answers,
    attempt.questionSnapshot,
  );

  // Classify the manual-grading requirement ONCE, at the freeze
  // barrier, from the authoritative frozen question snapshot. protocol §1.4
  // — text_response is the manual-grading QuestionType, NOT standardAnswer.
  const gradingStatus = requiresManualGrading(attempt.questionSnapshot)
    ? GradingStatus.PendingManual
    : GradingStatus.AutoGraded;

  // 6. Persist submit lifecycle state (freeze barrier).
  //    Clear interruption pointers when transitioning from disrupted (R1).
  const submitted = await attemptRepo.update(attemptId, {
    status: "submitted",
    submittedAt: now,
    submittedAnswers,
    submissionReason: opts.submissionReason ?? "manual",
    gradingStatus,
    currentInterruptionId: null,
    interruptedAt: null,
  });
  if (!submitted) throw new ValidationError("Attempt not found after update");

  // 7. Materialize the durable grading workset from frozen truth.
  // This is the sole workset creation site. Atomic with the submit update
  // within the same caller transaction.
  await materializeGradingWorkset(submitted, gradingWorksetRepo);

  return submitted;
}

/**
 * Outcome of the scanner's attempt to mark an attempt as disrupted.
 *
 * - `marked`: the attempt was successfully transitioned to `disrupted` with a
 *   new episode + detected event.
 * - `fresh_under_lock`: under the row lock the attempt was still `in_progress`
 *   but its `lastActivityAt` was recent enough that no disruption was needed
 *   (race between the scan and a heartbeat refresh).
 * - `state_changed_before_lock`: by the time the row lock was acquired the
 *   attempt was no longer `in_progress` (concurrent submit/restore/etc.).
 * - `missing`: no row exists for the given id.
 */
export type ScannerDisruptResult =
  | { outcome: "marked"; attempt: ExamAttempt }
  | { outcome: "fresh_under_lock" }
  | { outcome: "state_changed_before_lock" }
  | { outcome: "missing" };

/**
 * Marks an attempt as disrupted due to heartbeat timeout.
 *
 * Owns the authoritative staleness decision under the attempt row lock
 * (Attempt-only locking protocol, R12). Creates the interruption episode
 * parent, inserts a `detected` event, and transitions the attempt to
 * `disrupted` with the active pointer in one atomic unit.
 *
 * @param attemptRepo - Attempt repository (must support FOR UPDATE).
 * @param episodeRepo - Interruption episode repository.
 * @param eventRepo - Interruption event repository.
 * @param attemptId - The attempt to disrupt.
 * @param scannerTickNow - The scanner's single authoritative tick timestamp.
 * @param heartbeatTimeoutSeconds - Staleness threshold in whole seconds.
 * @returns The disruption outcome (see {@link ScannerDisruptResult}).
 */
export async function markDisrupted(
  attemptRepo: AttemptRepository,
  episodeRepo: InterruptionEpisodeRepository,
  eventRepo: InterruptionEventRepository,
  attemptId: string,
  scannerTickNow: Date,
  heartbeatTimeoutSeconds: number,
): Promise<ScannerDisruptResult> {
  // 1. Lock the attempt row (Attempt-only, R12).
  const attempt = await attemptRepo.findByIdForUpdate(attemptId);
  if (!attempt) {
    return { outcome: "missing" };
  }

  // 2. Recheck status under the row lock against the authoritative
  //    transition table — `in_progress:disrupt` is the only disrupt row, so
  //    every other status (including retained values) maps to
  //    `state_changed_before_lock`.
  const disrupt = transition(attempt.status, "disrupt");
  if (!isTransitionOk(disrupt)) {
    return { outcome: "state_changed_before_lock" };
  }

  // 3. Recheck staleness under the row lock. A concurrent heartbeat refresh
  //    may have pushed lastActivityAt past the threshold between the scan and
  //    the row lock.
  if (
    !attempt.lastActivityAt ||
    scannerTickNow.getTime() - attempt.lastActivityAt.getTime() <
      heartbeatTimeoutSeconds * 1000
  ) {
    return { outcome: "fresh_under_lock" };
  }

  // 4. Resolve the policy snapshot for the detected event. Post-I2 migration,
  //    every active attempt MUST have a snapshot; fail closed if missing.
  if (!attempt.interruptionTimingPolicySnapshot) {
    throw new ValidationError(
      "Cannot disrupt attempt: missing interruption timing policy snapshot",
    );
  }
  const policy = attempt.interruptionTimingPolicySnapshot.policy;

  // 5. Create the episode parent.
  const episode = await episodeRepo.create(attemptId);

  // 6. Insert the detected event.
  await eventRepo.insert({
    attemptId,
    interruptionId: episode.id,
    eventType: "detected",
    occurredAt: scannerTickNow,
    observedLastActivityAt: attempt.lastActivityAt,
    detectionSource: "heartbeat_timeout",
    timeoutSeconds: heartbeatTimeoutSeconds,
    policy,
    eligibleSeconds: null,
    timeAdjustmentId: null,
    actorId: null,
    reasonCode: "heartbeat_timeout",
  });

  // 7. Transition the attempt to disrupted, set the active pointer.
  const updated = await attemptRepo.update(attemptId, {
    status: "disrupted",
    currentInterruptionId: episode.id,
    interruptedAt: scannerTickNow,
  });
  if (!updated) {
    return { outcome: "missing" };
  }

  return { outcome: "marked", attempt: updated };
}

/**
 * Lifecycle outcome of {@link restoreAttemptState}. The composed restore
 * command interprets these to build its internal result.
 */
export type RestoreLifecycleOutcome =
  | "restored"
  | "already_in_progress"
  | "terminal";

/**
 * Performs the lifecycle-only portion of an interrupted-attempt restore
 * (ADR-013 §6, R7).
 *
 * This function consumes the **already-locked** attempt (the composed
 * command owns all locking). It ONLY performs the `disrupted → in_progress`
 * transition plus the `lastActivityAt` refresh and active-pointer/interrupted
 * mirror clearing. It MUST NOT:
 *   - read `lastActivityAt` to compute compensation;
 *   - read the Exam policy;
 *   - mutate the deadline;
 *   - insert a time-adjustment ledger row;
 *   - decide bounded caps.
 *
 * Compensation is the separate {@link evaluateInterruptionTimePolicy}
 * concern, composed in one transaction by {@link restoreInterruptedAttempt}.
 *
 * Returns:
 *   - `"already_in_progress"` when the locked attempt is already in_progress;
 *   - `"terminal"` when it is in a terminal (submitted|graded|voided)
 *     state;
 *   - `"restored"` after a successful disrupted → in_progress transition.
 *
 * Non-disrupted, non-terminal states (not_started|queued) fail closed.
 */
export async function restoreAttemptState(
  attempt: ExamAttempt,
  attemptRepo: AttemptRepository,
  now: Date,
): Promise<{ outcome: RestoreLifecycleOutcome; attempt: ExamAttempt }> {
  if (attempt.status === "in_progress") {
    return { outcome: "already_in_progress", attempt };
  }
  if (
    attempt.status === "submitted" ||
    attempt.status === "graded" ||
    attempt.status === "voided"
  ) {
    return { outcome: "terminal", attempt };
  }
  // Business outcomes above deliberately precede the table lookup: restore
  // legality for the remaining statuses comes from the authoritative
  // transition table (`disrupted:restore` is the only restore row), so
  // non-disrupted, non-terminal states (not_started|queued) fail closed with
  // the same error shape as before.
  const restore = transition(attempt.status, "restore");
  if (!isTransitionOk(restore)) {
    throw new InvalidStateTransitionError(
      `Cannot restore attempt from ${attempt.status} state`,
    );
  }
  const restored = await attemptRepo.update(attempt.id, {
    status: "in_progress",
    lastActivityAt: now,
    currentInterruptionId: null,
    interruptedAt: null,
  });
  if (!restored) throw new ValidationError("Attempt not found after update");
  return { outcome: "restored", attempt: restored };
}
