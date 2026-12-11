import type { QuestionSnapshot } from "@exam/domain";

/**
 * Roster-admission enablement (ADR-030 D3/D8, #645): the Q4-d rule shared by
 * BOTH enablement orders — the staff command that turns roster admission on
 * for ONE already-published exam ("reverse order") and `publishExam` ("enable
 * roster first, then publish" — judged there against the material being
 * frozen). Both consume this finder so the check always names the actual
 * paper the exam will run on.
 *
 * The deployment ceiling (admission.roster + attempt.single_device) is
 * judged by the route through the composition root before this pure check;
 * the capability derivation at publish (`requireRosterAdmission ⇒ the
 * roster pair`) is the same commitment the enablement freezes in.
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
