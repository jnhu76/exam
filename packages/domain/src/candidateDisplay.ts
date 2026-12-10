/**
 * Candidate display projection (ADR-030 D6, #645).
 *
 * ONE read-model authority for "how do we render this candidate's name?".
 * Read surfaces must not each re-implement `leftJoin(users)` + `?? "-"` or
 * any other fallback; they call this projection.
 *
 * Fixed priority:
 *   1. a bound, same-organization account name (`users.name`);
 *   2. for an account-less roster profile, the frozen enrollment snapshot
 *      name from that candidate's roster row (D5/Q10-a);
 *   3. an explicit placeholder ("名册考生").
 *
 * The placeholder is NEVER "-" (that reads as an erased value) and a missing
 * projection must never drop the row.
 */

/** Explicit placeholder for a roster candidate with no name anywhere. */
export const CANDIDATE_DISPLAY_PLACEHOLDER = "名册考生";

export type CandidateDisplaySource =
  | "account"
  | "roster_snapshot"
  | "placeholder";

export interface CandidateDisplay {
  readonly name: string;
  readonly source: CandidateDisplaySource;
}

export interface CandidateDisplayInput {
  /** `users.name` when the candidate is bound to an account in this org. */
  readonly accountName?: string | null;
  /** The roster row's frozen `snapshot.name` (write-once at registration). */
  readonly rosterSnapshotName?: string | null;
}

function nonEmpty(value: string | null | undefined): value is string {
  return typeof value === "string" && value.trim() !== "";
}

/** Projects one candidate's display name with the fixed priority. */
export function projectCandidateDisplay(
  input: CandidateDisplayInput,
): CandidateDisplay {
  if (nonEmpty(input.accountName)) {
    return { name: input.accountName, source: "account" };
  }
  if (nonEmpty(input.rosterSnapshotName)) {
    return { name: input.rosterSnapshotName, source: "roster_snapshot" };
  }
  return { name: CANDIDATE_DISPLAY_PLACEHOLDER, source: "placeholder" };
}
