import type { QuestionSnapshot } from "@exam/domain";

/*
 * Roster-admission enablement (ADR-030 D3/D8, #645): the Q4-d rule has two
 * enablement orders, each judged against the paper the exam will run on.
 *
 *   - "Reverse order" — the staff command that turns roster admission on for
 *     ONE already-published exam — consumes the finder below over the FROZEN
 *     question snapshot.
 *   - "Enable roster first, then publish" — `publishExam` — judges the
 *     question rows re-read inside its own transaction; no snapshot exists
 *     yet at that point, so it applies the same predicate in row form
 *     (`question.id`) rather than through this snapshot finder.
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
