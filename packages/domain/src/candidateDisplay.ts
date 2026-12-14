/**
 * Candidate display projection (ADR-030 D6 / ADR-031 D2.5, #645).
 *
 * ONE read-model authority for "how do we render this candidate's name?".
 * Read surfaces must not each re-implement `leftJoin(users)` + `?? "-"` or
 * any other fallback; they call this projection.
 *
 * Fixed priority:
 *   1. a bound, same-organization account name (`users.name`);
 *   2. the frozen enrollment snapshot name from that candidate's roster row
 *      (D5/Q10-a);
 *   3. an explicit placeholder, mapped from the profile's provenance source
 *      (roster / provisional / federated).
 *
 * The placeholder is NEVER "-" (that reads as an erased value) and a missing
 * projection must never drop the row.
 */

/** Explicit placeholder for a roster candidate with no name anywhere. */
export const CANDIDATE_DISPLAY_PLACEHOLDER = "名册考生";

/** Explicit placeholder for a provisional (Mode C) candidate. */
export const PROVISIONAL_CANDIDATE_DISPLAY_PLACEHOLDER = "临时考生";

/** Explicit placeholder for a federated (Mode D) candidate. */
export const FEDERATED_CANDIDATE_DISPLAY_PLACEHOLDER = "外部考生";

import type { CandidateBindingState } from "./admission.js";

/**
 * Provenance of a candidate profile, read from `candidate_profiles.source`.
 * Derived from the binding state's one source union (ADR-031 D1), not
 * re-declared.
 */
export type CandidateProfileSource = CandidateBindingState["source"];

export type CandidateDisplaySource =
  | "account"
  | "roster_snapshot"
  | "placeholder";

export interface CandidateDisplay {
  readonly name: string;
  readonly source: CandidateDisplaySource;
}

export interface CandidateDisplayInput {
  /** The profile's provenance; selects the source-specific placeholder. */
  readonly profileSource: CandidateProfileSource;
  /** `users.name` when the candidate is bound to an account in this org. */
  readonly accountName?: string | null;
  /** The roster row's frozen `snapshot.name` (write-once at registration). */
  readonly rosterSnapshotName?: string | null;
}

function nonEmpty(value: string | null | undefined): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function placeholderFor(source: CandidateProfileSource): string {
  switch (source) {
    case "provisional":
      return PROVISIONAL_CANDIDATE_DISPLAY_PLACEHOLDER;
    case "federated":
      return FEDERATED_CANDIDATE_DISPLAY_PLACEHOLDER;
    // An account profile can legally become account-less: ADR-030 D2 makes
    // unbind an approved capability, and its `source` stays "account". With
    // no name the legacy roster placeholder is the total fallback; roster
    // profiles use it by design.
    case "account":
    case "roster":
      return CANDIDATE_DISPLAY_PLACEHOLDER;
  }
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
  return {
    name: placeholderFor(input.profileSource),
    source: "placeholder",
  };
}

/**
 * Display short code for an account-less candidate session (ADR-031 D2.5).
 *
 * It separates multiple candidates who share the same source placeholder in
 * the operator console. It is derived from the server-generated profile id,
 * is display-only, and is NEVER an admission or recovery selector.
 */
export function candidateShortCode(
  source: CandidateProfileSource,
  candidateProfileId: string,
): string {
  return `${source}-${candidateProfileId.slice(0, 8)}`;
}
