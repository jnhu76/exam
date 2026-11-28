import type { Exam, QuestionSnapshot } from "@exam/domain";
import { ValidationError } from "@exam/domain";

/**
 * Roster-admission enablement (ADR-030 D3/D8, #645): the staff command that
 * turns roster admission on for ONE exam, covering the reverse enablement
 * order — "enable roster on an ALREADY PUBLISHED paper" (Q4-d). The forward
 * order ("enable roster first, then publish") is judged inside
 * `publishExam` against the material being frozen; this module judges the
 * SAME Q4-d rule against the exam's ALREADY-FROZEN question snapshot, so
 * both orders check the actual paper the exam will run on.
 *
 * The deployment ceiling (admission.roster + attempt.single_device) is
 * judged by the route through the composition root before this pure check;
 * the capability derivation at publish (`requireRosterAdmission ⇒ the
 * roster pair`) is the same commitment this enablement freezes in.
 */

/**
 * Q4-d attachment-free rule over the FROZEN question snapshot: every
 * question of the paper the exam will actually run must carry an empty
 * attachments array. Returns the offending question ids (stable order) so
 * the rejection can name them.
 */
export function findRosterAttachmentViolations(
  snapshot: readonly QuestionSnapshot[],
): string[] {
  return snapshot
    .filter((question) => question.attachments.length > 0)
    .map((question) => question.originalQuestionId);
}

/**
 * Pure enablement predicate for the reverse order: a PUBLISHED exam may
 * enable roster admission only when its frozen snapshot is attachment-free.
 * The command caller supplies the exam's own `questionSnapshot` (the frozen
 * truth — never re-derived from the live question bank), so the check is
 * immune to post-publish question edits by construction.
 *
 * Throwing variant used by the command route; the finder above serves
 * tests and non-throwing callers.
 */
export function assertRosterEnablementOnFrozenSnapshot(exam: Exam): void {
  const offenders = findRosterAttachmentViolations(exam.questionSnapshot);
  if (offenders.length > 0) {
    throw new ValidationError(
      `roster admission requires an attachment-free paper; frozen snapshot questions with attachments: ${offenders.join(", ")}`,
    );
  }
}
