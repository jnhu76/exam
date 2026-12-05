import type { Exam, Question, QuestionSnapshot } from "@exam/domain";
import {
  InvalidStateTransitionError,
  SUPPORTED_PRODUCT_CAPABILITIES,
  ValidationError,
  deriveQuestionRequiredCapabilities,
  plainTextProjection,
  type ContentDocumentV1,
  type ProductCapabilityId,
  type ResolvedProductConfiguration,
} from "@exam/domain";
import { classifyPersistedQuestionContent } from "@exam/contracts";
import { assertTransition } from "./examStateMachine.js";
import { assertExamPolicyValid } from "./examPolicy.js";

export { assertTransition as assertExamTransition } from "./examStateMachine.js";

/**
 * Placeholder strings that look non-empty but carry no real answer or rubric.
 * CONTEXT.md: "Empty strings like '暂无' do not count as valid."
 * Trimmed + lowercased before comparison so "  N/A  " matches.
 */
const PLACEHOLDER_VALUES: ReadonlySet<string> = new Set([
  // i18n-copy-allow: data-format — candidate answer placeholder tokens; data values, not copy
  "暂无",
  // i18n-copy-allow: data-format — candidate answer placeholder tokens; data values, not copy
  "无",
  "n/a",
  "na",
  "null",
  "none",
]);

/** True when the value is missing, blank, or a known placeholder. */
function isEmptyOrPlaceholder(value: unknown): boolean {
  // Strict null/undefined check (project lint bans == / !=).
  if (value === null || value === undefined) return true;
  if (typeof value === "string") {
    const trimmed = value.trim().toLowerCase();
    return trimmed === "" || PLACEHOLDER_VALUES.has(trimmed);
  }
  // Arrays/objects: empty array or empty object counts as empty.
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object") return Object.keys(value).length === 0;
  // Numbers/booleans: never treated as placeholder answers.
  return false;
}

/** Repository interface for persisting exam records. */
export interface ExamRepository {
  findById(examId: string): Promise<Exam | null> | Exam | null;
  /**
   * Loads an exam under the caller's exclusive row lock (FOR UPDATE).
   * Required by every path that mutates the Exam authority (interruption
   * restore/bounded-grace evaluation, `publishResults`, exam lifecycle
   * commands, scanner recheck, operator grants) and by the attempt-start
   * NEW-attempt path (H-08: the authoritative OPEN re-check before any
   * attempt INSERT) to serialize the authoritative `closeAt` read against
   * exam-window changes. Lock order Enrollment → Attempt → Exam must be
   * preserved; no Exam → Attempt path.
   */
  findByIdForUpdate(examId: string): Promise<Exam | null> | Exam | null;
  /**
   * Loads an exam under a shared row lock (FOR SHARE) — the Candidate
   * Deadline Reader authority read (#668). Same writer-conflict semantics as
   * `findByIdForUpdate` (FOR SHARE conflicts with FOR UPDATE: a writer-first
   * stale snapshot raises 40001; a candidate-first decision blocks
   * conflicting writers), while same-exam reader transactions coexist
   * instead of convoying.
   *
   * INVARIANT: a transaction that takes this shared read must never later
   * upgrade to an Exam write lock in the same transaction — two concurrent
   * shared holders upgrading would deadlock (40P01). Real Exam writes go
   * through `findByIdForUpdate` only.
   */
  findByIdForShare(examId: string): Promise<Exam | null> | Exam | null;
  update(
    examId: string,
    data: Partial<Exam>,
  ): Promise<Exam | null> | Exam | null;
}

/**
 * Builds a snapshot of the questions assigned to an exam, preserving order and copying
 * question data to prevent later bank edits from affecting existing attempts.
 */
export function buildQuestionSnapshot(
  questionIds: string[],
  questions: Question[],
): QuestionSnapshot[] {
  const questionMap = new Map(questions.map((q) => [q.id, q]));
  return questionIds.map((qid, index) => {
    const q = questionMap.get(qid);
    if (!q) {
      throw new ValidationError(`Question ${qid} not found`);
    }
    return {
      originalQuestionId: q.id,
      type: q.type,
      content: q.content,
      // #301: freeze the B′ rich-content authority alongside its derived
      // projection. Null (Plain) on legacy rows.
      contentDocument: q.contentDocument ?? null,
      answerMode: q.answerMode ?? null,
      attachments: q.attachments,
      options: q.options.map((o) => ({
        id: o.id,
        content: o.content,
        contentDocument: o.contentDocument ?? null,
      })),
      standardAnswer: q.standardAnswer,
      score: q.score,
      gradingRule: q.gradingRule,
      order: index,
      // Rubric dual-layer — copy authoring source into the frozen
      // grading source. Always string | null; objective questions carry null.
      rubric: q.rubric ?? null,
    };
  });
}

/**
 * Publish freeze gate for repository-loaded Rich content (#669 D5.1). The
 * document is classified through the single shared persisted-question read
 * authority (@exam/contracts, Phase D5) BEFORE any projection: `rich_valid`
 * returns the trusted document, while `rich_noncanonical` /
 * `unsupported_version` / `corrupt` fail closed as typed ValidationErrors so
 * a historical/bypassed row can never explode inside `plainTextProjection`.
 * INVARIANT: publish validates then freezes — a noncanonical row is never
 * normalized here (repair is a separate migration), and a corrupt document
 * never degrades into the stored `content` projection field.
 */
function assertPublishableRichDocument(
  subject: string,
  contentDocument: unknown,
): ContentDocumentV1 {
  const read = classifyPersistedQuestionContent(contentDocument);
  switch (read.kind) {
    case "rich_valid":
      return read.document;
    case "rich_noncanonical":
      // Publish creates a new frozen commitment, and every durable Rich write
      // boundary must persist only the canonical write seam's output
      // (ADR-019; rich-content-semantic-contract.md §2/§8): a noncanonical
      // row bypassed that seam, so it may not be frozen.
      throw new ValidationError(
        `${subject} contentDocument is not canonical Rich; publish freezes only canonical Rich documents`,
      );
    case "unsupported_version":
      throw new ValidationError(
        `${subject} contentDocument carries an unsupported docVersion`,
      );
    case "corrupt":
      throw new ValidationError(
        `${subject} contentDocument is corrupt or not valid Rich content`,
      );
    case "plain":
      // Unreachable: every caller gates on contentDocument != null, and only
      // null classifies as plain. Fail closed rather than widen the contract.
      throw new ValidationError(`${subject} contentDocument is missing`);
  }
}

/**
 * Publishes an exam: validates all preconditions (questions, scores, timing,
 * policies), judges the deployment product ceiling against the CURRENT
 * question material, builds the question snapshot, and transitions the exam
 * to published status.
 *
 * `deployment` is the caller-resolved product configuration (server
 * composition root, ADR-022 D4) and is REQUIRED: publish creates NEW frozen
 * commitments (product-capability-composition.md §7 layer 4), so a ceiling
 * that was never handed in must fail the compile-time contract instead of
 * silently admitting every material.
 */
export async function publishExam(
  repo: ExamRepository,
  examId: string,
  questions: Question[],
  deployment: ResolvedProductConfiguration,
): Promise<Exam> {
  const exam = await repo.findById(examId);
  if (!exam) {
    throw new ValidationError("Exam not found");
  }

  assertTransition(exam.status, "published");

  if (exam.questionIds.length === 0) {
    throw new ValidationError("Exam must have at least one question");
  }
  // Current-contract invariants. The timing/selection/retake enum values are
  // narrowed by Zod literals at the contract boundary; these guards are the
  // engine-side re-check (publish is the freeze/acceptance gate) and also
  // defend against historically/stale data that predates a narrower contract.
  // Since #291: timed_window/deadline/untimed are publishable; the
  // canonical revalidation below is the authority that rejects timed_sync.
  if (exam.timingMode === "timed_sync") {
    throw new ValidationError("timed_sync exams are not supported");
  }
  if (exam.questionSelectionMode !== "manual") {
    throw new ValidationError(
      "Only manual question selection is supported by the current exam contract",
    );
  }
  if (
    !["unlimited", "max_attempts", "pass_then_stop"].includes(exam.retakePolicy)
  ) {
    throw new ValidationError(
      "Retake policy is not supported by the current exam contract",
    );
  }
  // `duration_minutes` has no DB CHECK (> 0), so publish is the last line for
  // historical/stale rows that bypass the Zod `.positive()` shape boundary
  // (exam-policy-authority §9: duration is "Zod + publish"). Shape invariant, not
  // cross-field — stays here rather than in the canonical validator. Null is
  // legal since #291: deadline/untimed exams carry no duration
  // (their mode matrix lives in the canonical revalidation below).
  if (exam.durationMinutes !== null && exam.durationMinutes <= 0) {
    throw new ValidationError("Duration must be positive");
  }

  // Canonical cross-field policy revalidation (exam-policy-authority §11). Publish is
  // the authority/freeze boundary and revalidates the WHOLE resolved policy —
  // window ordering, passing<=total, max_attempts sanity, and interruption
  // caps (ADR-013). Pure;
  // resource-integrity checks (standardAnswer/rubric, totalScore==sum) below
  // remain here because they need DB-loaded question facts.
  assertExamPolicyValid(exam);

  if (questions.some((question) => question.courseId !== exam.courseId)) {
    throw new ValidationError("Exam questions must belong to its course");
  }

  // Publish validation (CONTEXT.md "Publish validation"):
  //   - auto questions (single_choice/multiple_choice/true_false/fill_blank)
  //     require a non-empty, non-placeholder standardAnswer.
  //   - text_response requires a non-empty, non-placeholder rubric;
  //     standardAnswer is optional for text_response.
  // The write boundary (#437) already rejects null standardAnswer for
  // auto-graded types; publish remains the freeze gate — rubric for
  // text_response, defense-in-depth for answers.
  //
  // The auto-grading check is gated on an explicit autoGradedTypes set rather
  // than a bare `else`, so any future subjective type (added to QuestionType)
  // is NOT silently required to have a standardAnswer.
  const autoGradedTypes: ReadonlySet<Question["type"]> = new Set([
    "single_choice",
    "multiple_choice",
    "true_false",
    "fill_blank",
  ]);
  for (const question of questions) {
    // #301 §16 HARD RULE (publish-side defense in depth): fill_blank is
    // Plain-only. Create/update validation already rejects rich fill_blank;
    // publish is the freeze gate, so stale or bypassing rows fail closed
    // here before any attempt can freeze them.
    if (question.type === "fill_blank" && question.contentDocument != null) {
      throw new ValidationError(
        `fill_blank question ${question.id} must not carry rich content at publish`,
      );
    }
    // #301: answerMode is only meaningful for text_response.
    if (question.answerMode != null && question.type !== "text_response") {
      throw new ValidationError(
        `question ${question.id} carries answerMode but is not text_response`,
      );
    }
    // #301 B′ projection invariant: for Rich questions the stored `content`
    // must be exactly the deterministic projection of the frozen document.
    // A mismatch means a writer bypassed the server-side derivation seam.
    // D5.1: the repository-loaded document is classified through the shared
    // persisted-Rich read authority first — corrupt/unsupported/noncanonical
    // rows are typed publish rejections, never a TypeError escaping
    // plainTextProjection.
    if (question.contentDocument != null) {
      const document = assertPublishableRichDocument(
        `rich question ${question.id}`,
        question.contentDocument,
      );
      const projection = plainTextProjection(document);
      if (question.content !== projection) {
        throw new ValidationError(
          `rich question ${question.id} content must equal plainTextProjection(contentDocument) at publish`,
        );
      }
    }
    // #301: the SAME projection invariant holds for rich
    // OPTIONS — a divergent frozen option would show candidates one text
    // (plain projection) while the rich renderer draws another. Publish is
    // the freeze gate: fail closed, never auto-repair. D5.1 applies the same
    // persisted-Rich trust gate as the question-level path above.
    for (const option of question.options) {
      if (option.contentDocument != null) {
        const document = assertPublishableRichDocument(
          `rich option ${option.id} of question ${question.id}`,
          option.contentDocument,
        );
        const optionProjection = plainTextProjection(document);
        if (option.content !== optionProjection) {
          throw new ValidationError(
            `rich option ${option.id} of question ${question.id} content must equal plainTextProjection(contentDocument) at publish`,
          );
        }
      }
    }
    if (question.type === "text_response") {
      if (isEmptyOrPlaceholder(question.rubric)) {
        throw new ValidationError(
          `text_response question ${question.id} requires a non-empty rubric at publish`,
        );
      }
    } else if (autoGradedTypes.has(question.type)) {
      if (isEmptyOrPlaceholder(question.standardAnswer)) {
        throw new ValidationError(
          `auto-graded question ${question.id} requires a non-empty standardAnswer at publish`,
        );
      }
    }
    // Any other type: publish validation is intentionally permissive here;
    // future subjective types will add their own rubric-style guard as needed.
  }
  // ADR-022 Phase 2 (#678): publish is an authoritative new-commitment
  // boundary, so the deployment ceiling judges the CURRENT material (the
  // rows re-read inside the publish transaction) through the single shared
  // derivation authority — question type and Rich slots, PLUS the exam's
  // own admission policy: freezing `requireQueue` commits the deployment
  // to the queue admission path for this exam's whole lifecycle, so it is
  // judged here exactly like a material requirement. `grading.manual` is
  // transitively enforced by the resolver's question.text_response
  // dependency, never derived from material. Required-but-unadmitted
  // capabilities fail closed as a typed rejection.
  // INVARIANT (validation-before-freeze, D5.1): this gate and every
  // per-question check above run BEFORE buildQuestionSnapshot and the single
  // repo.update, so a rejected publish materializes no snapshot, writes no
  // exam row, and EXSEM-004 residue cannot bypass re-acceptance.
  const requiredCapabilities = new Set<ProductCapabilityId>();
  for (const question of questions) {
    for (const capability of deriveQuestionRequiredCapabilities(question)) {
      requiredCapabilities.add(capability);
    }
  }
  if (exam.controlFlags.requireQueue) {
    requiredCapabilities.add("admission.queue");
  }
  // ADR-030 D7/D8 (#645, requireQueue⇒admission.queue paradigm): freezing
  // `requireRosterAdmission` commits the deployment to roster admission AND
  // single-device answering for this exam's whole lifecycle — the two are
  // the roster-exam pair and must be admitted together (the bootstrap
  // append channel enforces the same pairing at configuration time).
  if (exam.controlFlags.requireRosterAdmission) {
    requiredCapabilities.add("admission.roster");
    requiredCapabilities.add("attempt.single_device");
    // Q4-d ruling: first-round roster exams are limited to attachment-free
    // papers, judged on the ACTUAL material being frozen (the rows re-read
    // inside this transaction). "Enable roster first, then publish" lands
    // HERE; the reverse order lands in the enable command, which re-checks
    // the already-frozen snapshot. Ordinary account exams keep the current
    // attachment rules untouched.
    const withAttachments = questions.filter(
      (question) => question.attachments.length > 0,
    );
    if (withAttachments.length > 0) {
      throw new ValidationError(
        `roster admission requires an attachment-free paper; questions with attachments: ${withAttachments
          .map((question) => question.id)
          .join(", ")}`,
      );
    }
  }
  // ADR-030 D8 (#645): `requireSingleActiveDevice` is the explicit
  // single-device policy carrier. Freezing it commits the deployment to the
  // `attempt.single_device` capability for this exam's whole lifecycle, and
  // Q4-d limits the first round to attachment-free papers — judged on the
  // ACTUAL material being frozen (the rows re-read inside this transaction),
  // naming every offending question. Ordinary account exams that leave the
  // flag false keep the current attachment rules untouched.
  if (exam.controlFlags.requireSingleActiveDevice) {
    requiredCapabilities.add("attempt.single_device");
    const withAttachments = questions.filter(
      (question) => question.attachments.length > 0,
    );
    if (withAttachments.length > 0) {
      const offendingQuestionIds = withAttachments.map(
        (question) => question.id,
      );
      // Q4-d: the rejection names every offending question on the wire.
      throw new ValidationError(
        `single-device answering requires an attachment-free paper; questions with attachments: ${offendingQuestionIds.join(", ")}`,
        { questions: offendingQuestionIds },
      );
    }
  }
  const unadmitted = SUPPORTED_PRODUCT_CAPABILITIES.filter(
    (capability) =>
      requiredCapabilities.has(capability) && !deployment.allows(capability),
  );
  if (unadmitted.length > 0) {
    throw new ValidationError(
      `exam publish exceeds the deployment product ceiling: ${unadmitted.join(", ")}`,
    );
  }

  // INVARIANT (D5.1 validation-before-freeze): the frozen snapshot is built
  // only after every per-question trust/invariant check above passes — a
  // corrupt Rich row is never materialized into a provisional snapshot.
  const questionSnapshot = buildQuestionSnapshot(exam.questionIds, questions);
  const totalScore = questionSnapshot.reduce(
    (sum, question) => sum + question.score,
    0,
  );
  if (exam.totalScore !== totalScore) {
    throw new ValidationError("Exam totalScore must match question scores");
  }
  if (exam.passingScore > totalScore) {
    throw new ValidationError("Passing score cannot exceed total score");
  }

  const updated = await repo.update(examId, {
    status: "published",
    questionSnapshot,
  });
  if (!updated) throw new ValidationError("Exam not found after update");
  return updated;
}

/** Transitions an exam from published to open status, making it available for candidates. */
export async function openExam(
  repo: ExamRepository,
  examId: string,
): Promise<Exam> {
  const exam = await repo.findById(examId);
  if (!exam) {
    throw new ValidationError("Exam not found");
  }

  assertTransition(exam.status, "open");

  const updated = await repo.update(examId, { status: "open" });
  if (!updated) throw new ValidationError("Exam not found after update");
  return updated;
}

/**
 * Transitions an exam from open to closed status, preventing further attempts.
 *
 * Idempotent for `closed` — a `closed` exam returns unchanged (no
 * `InvalidStateTransitionError`). The route layer uses this to detect the
 * idempotent case and suppress the duplicate audit. The unresolved-attempts
 * guard lives at the route layer (it needs the attempt repo); this engine
 * function performs only the status transition.
 */
export async function closeExam(
  repo: ExamRepository,
  examId: string,
): Promise<Exam> {
  const exam = await repo.findById(examId);
  if (!exam) {
    throw new ValidationError("Exam not found");
  }

  // Idempotent: already closed -> return as-is.
  if (exam.status === "closed") {
    return exam;
  }

  assertTransition(exam.status, "closed");

  const updated = await repo.update(examId, { status: "closed" });
  if (!updated) throw new ValidationError("Exam not found after update");
  return updated;
}

/**
 * Cancels an exam abnormally (published -> canceled, open -> canceled).
 *
 * ADR-005: the engine performs only the status transition. It does NOT void or
 * force-submit attempts. The unresolved-attempts guard lives at the route layer
 * (needs the attempt repo), surfacing as EXAM_CANCEL_NOT_ALLOWED /
 * UNRESOLVED_ATTEMPTS_EXIST. cancel is NOT idempotent (canceled -> canceled is
 * rejected); to settle a canceled exam, archive it.
 */
export async function cancelExam(
  repo: ExamRepository,
  examId: string,
): Promise<Exam> {
  const exam = await repo.findById(examId);
  if (!exam) {
    throw new ValidationError("Exam not found");
  }

  assertTransition(exam.status, "canceled");

  const updated = await repo.update(examId, { status: "canceled" });
  if (!updated) throw new ValidationError("Exam not found after update");
  return updated;
}

/**
 * Reverts a published exam back to draft (published -> draft).
 *
 * ADR-005: only allowed from `published`. The route layer
 * reconciles status by now BEFORE calling this, so a stale `published` exam
 * whose openAt already passed (logically `open`) is rejected at the route as
 * `EXAM_UNPUBLISH_NOT_ALLOWED`. This engine function performs only the
 * transition; it never accepts `open -> draft`.
 */
export async function unpublishExam(
  repo: ExamRepository,
  examId: string,
): Promise<Exam> {
  const exam = await repo.findById(examId);
  if (!exam) {
    throw new ValidationError("Exam not found");
  }

  assertTransition(exam.status, "draft");

  const updated = await repo.update(examId, { status: "draft" });
  if (!updated) throw new ValidationError("Exam not found after update");
  return updated;
}

/**
 * Extends an open exam's closeAt by a positive number of minutes
 * (open -> open, only closeAt changes).
 *
 * ADR-005: only allowed for `open`. The route layer reconciles
 * first, so a stale `open` exam whose closeAt already passed (logically
 * `closed`) is rejected at the route as `EXAM_EXTEND_NOT_ALLOWED` and cannot
 * be revived. `extendMinutes` must be a positive integer; the new closeAt is
 * the old closeAt + extendMinutes (keeps the remaining window semantics).
 */
export async function extendExam(
  repo: ExamRepository,
  examId: string,
  extendMinutes: number,
): Promise<Exam> {
  if (!Number.isInteger(extendMinutes) || extendMinutes <= 0) {
    throw new ValidationError("extendMinutes must be a positive integer");
  }

  const exam = await repo.findById(examId);
  if (!exam) {
    throw new ValidationError("Exam not found");
  }

  // extend is NOT a state transition (status stays "open"); it only updates
  // closeAt. So require the status to be exactly "open" rather than using
  // assertTransition (the transition table has no "open -> open" entry).
  if (exam.status !== "open") {
    throw new InvalidStateTransitionError(
      `Cannot extend exam in ${exam.status} state`,
    );
  }

  // Untimed exams have no closeAt to extend.
  if (exam.closeAt === null) {
    throw new ValidationError("Cannot extend an untimed exam (no closeAt)");
  }

  const oldCloseAt = new Date(exam.closeAt);
  const newCloseAt = new Date(oldCloseAt.getTime() + extendMinutes * 60_000);
  const updated = await repo.update(examId, { closeAt: newCloseAt });
  if (!updated) throw new ValidationError("Exam not found after update");
  return updated;
}

/** Result of a check-on-access auto-transition, including whether a transition occurred. */
export interface CheckAndUpdateResult {
  exam: Exam;
  transition?: "open" | "closed";
  previousStatus?: string;
}

/**
 * Check-on-access auto-transition for exam status.
 * Lazily transitions published→open when now >= openAt, and open→closed when
 * now >= closeAt. Untimed exams never auto-close — they are open-ended until
 * an admin lifecycle command closes/cancels them.
 * `timed_sync` exams never auto-open: their open transition belongs to the
 * decision-gated operator sitting start (docs/contracts/timed-sync-semantics.md),
 * so an un-triggered sitting stays published however far past openAt the clock
 * runs. closeAt auto-close still applies once the sitting is open.
 * Returns the exam (potentially updated) with transition info, or null if not found.
 */
export async function checkAndUpdateExamStatus(
  repo: ExamRepository,
  examId: string,
  now: Date,
): Promise<CheckAndUpdateResult | null> {
  let exam = await repo.findById(examId);
  if (!exam) {
    return null;
  }

  const previousStatus = exam.status;
  let transition: "open" | "closed" | undefined;

  if (
    exam.status === "published" &&
    now >= exam.openAt &&
    exam.timingMode !== "timed_sync"
  ) {
    exam = await openExam(repo, examId);
    transition = "open";
  }

  if (exam.status === "open" && exam.closeAt !== null && now >= exam.closeAt) {
    exam = await closeExam(repo, examId);
    transition = "closed";
  }

  return {
    exam,
    ...(transition ? { transition, previousStatus } : {}),
  };
}

/** Transitions an exam to archived status, making it read-only. */
export async function archiveExam(
  repo: ExamRepository,
  examId: string,
): Promise<Exam> {
  const exam = await repo.findById(examId);
  if (!exam) {
    throw new ValidationError("Exam not found");
  }

  assertTransition(exam.status, "archived");

  const updated = await repo.update(examId, { status: "archived" });
  if (!updated) throw new ValidationError("Exam not found after update");
  return updated;
}

/**
 * Publishes results for an exam.
 *
 * Sets `resultsPublishedAt` on the exam so manual-mode result visibility
 * flips from hidden → visible. This is NOT a lifecycle status transition
 * (`status` is unchanged); it only advances the result-visibility state.
 *
 * Allowed only from `published | open | closed` — i.e. any state where the
 * exam is past draft and not in a terminal/canceled state. `draft` (no
 * attempts yet), `canceled`, and `archived` are rejected.
 *
 * Idempotent: if `resultsPublishedAt` is already set, the exam is returned
 * unchanged (the timestamp is never updated on repeat calls). The caller can
 * detect the no-op case via the `alreadyPublished` return flag and suppress
 * duplicate audit/metadata accordingly.
 *
 * RESULT_PUBLISH_IS_SINGLE_WINNER: the `resultsPublishedAt`
 * transition NULL → timestamp happens exactly once per exam. The exam row is
 * locked (FOR UPDATE) and the timestamp re-read under the lock, so two
 * concurrent publishers cannot both observe NULL; the loser returns
 * alreadyPublished=true with the committed truth. The caller MUST invoke this
 * inside a transaction so the row lock and the update commit together.
 *
 * NOTE: publish does NOT itself advance grading. If attempts still have
 * `gradingStatus=pending_manual`, their results stay hidden behind the
 * `not_graded` hiddenReason even after this call. Visibility is the AND of
 * "publish done" (manual mode) and "result computable" (grading done).
 */
export async function publishResults(
  repo: ExamRepository,
  examId: string,
  now: Date,
): Promise<{ exam: Exam; alreadyPublished: boolean }> {
  // Read the exam under the row lock and re-check
  // `resultsPublishedAt` under the lock. Without this serialization two
  // concurrent publishers can both observe NULL and both claim the first
  // publication (double audit, timestamp overwrite).
  const exam = await repo.findByIdForUpdate(examId);
  if (!exam) {
    throw new ValidationError("Exam not found");
  }

  const allowed = new Set(["published", "open", "closed"]);
  if (!allowed.has(exam.status)) {
    throw new InvalidStateTransitionError(
      `Cannot publish results for exam in ${exam.status} state`,
    );
  }

  // Idempotent: already published -> return as-is, flag the no-op.
  if (exam.resultsPublishedAt != null) {
    return { exam, alreadyPublished: true };
  }

  const updated = await repo.update(examId, { resultsPublishedAt: now });
  if (!updated) throw new ValidationError("Exam not found after update");
  return { exam: updated, alreadyPublished: false };
}
