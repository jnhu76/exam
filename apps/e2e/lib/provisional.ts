import type { APIRequestContext } from "@playwright/test";
import { seedExam, type SeededExam } from "./seed";

/**
 * Non-UI preparation for the provisional admission MAIN PATH (C3.3).
 *
 * A provisional ticket is issueable only for a published/open exam that has
 * NOT declared `requireRosterAdmission` (ADR-031 D2.3). `seedExam` publishes
 * the exam and seeds no roster flag, so this wrapper pins the rest of the
 * main-path shape (one objective question, manual result publication) and
 * nothing else.
 *
 * Deliberately NOT reusing the roster recovery helper: that helper drives a
 * recovery request keyed by `registrationKey`, which a provisional candidate
 * never has. The ticket itself is always issued by the spec through the real
 * staff console UI — this helper never mints a credential over the API.
 */
export async function seedProvisionalExam(
  request: APIRequestContext,
  unique: string,
): Promise<SeededExam> {
  return seedExam(request, unique, {
    questionScore: 100,
    objectiveQuestionCount: 1,
    passingScore: 0,
    totalScore: 100,
    resultPublicationMode: "manual",
  });
}
