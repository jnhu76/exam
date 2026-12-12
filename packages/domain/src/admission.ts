import { InvalidStateTransitionError, ValidationError } from "./errors.js";
import { utf8ByteLength } from "./utf8.js";

/**
 * Roster admission domain rules (ADR-030 D3 / D2, #645) — pure, DB-free
 * invariants shared by the API command layer. Storage semantics (CAS,
 * uniqueness) live in @exam/db repos; these functions own the state-machine
 * and normalization authority so no route re-derives them.
 */

/**
 * Registration key (admission SELECTOR): a normalized locator for a roster
 * row — an external registration id, seat number, or similar predictable
 * value. A locator is NEVER a secret and never a proof (D3: identity ≠
 * proof); normalization is case-insensitive with collapsed whitespace so
 * two spellings of the same key converge on one roster row.
 */
export function normalizeRosterRegistrationKey(raw: string): string {
  const normalized = raw.trim().replace(/\s+/g, " ").toLowerCase();
  if (normalized.length === 0) {
    throw new ValidationError("Roster registration key must not be empty");
  }
  if (normalized.length > 100) {
    throw new ValidationError(
      "Roster registration key must be at most 100 characters",
    );
  }
  return normalized;
}

/**
 * Q10-a frozen enrollment snapshot: "the minimal roster fields needed to
 * explain THIS admission", write-once at registration. Bounded so one row
 * cannot become an unbounded identity blob: at most 50 keys of at most 100
 * chars, at most 4_096 bytes serialized. The bound is a safety envelope, not
 * a semantic claim about which fields an institution stores.
 */
export const ROSTER_SNAPSHOT_MAX_FIELDS = 50;
export const ROSTER_SNAPSHOT_MAX_BYTES = 4_096;

export function validateRosterSnapshot(
  snapshot: Record<string, unknown>,
): Record<string, unknown> {
  const keys = Object.keys(snapshot);
  if (keys.length === 0) {
    throw new ValidationError("Roster snapshot must not be empty");
  }
  if (keys.length > ROSTER_SNAPSHOT_MAX_FIELDS) {
    throw new ValidationError(
      `Roster snapshot must have at most ${ROSTER_SNAPSHOT_MAX_FIELDS} fields`,
    );
  }
  for (const key of keys) {
    if (key.length === 0 || key.length > 100) {
      throw new ValidationError(
        "Roster snapshot field names must be 1-100 characters",
      );
    }
  }
  // The envelope is a byte envelope: serialized length is measured in
  // UTF-8 bytes, never in UTF-16 code units.
  if (utf8ByteLength(JSON.stringify(snapshot)) > ROSTER_SNAPSHOT_MAX_BYTES) {
    throw new ValidationError(
      `Roster snapshot must be at most ${ROSTER_SNAPSHOT_MAX_BYTES} bytes serialized`,
    );
  }
  return snapshot;
}

/**
 * Candidate binding commands (ADR-030 D2, #645). Bind and claim share the
 * same transition (UNBOUND → BOUND) — a claim IS a bind event after
 * ownership verification — but claim is reserved for roster-source profiles
 * (the roster-profile → account association path). Unbind (Q5.1: approved
 * capability) and rebind (privileged correction BOUND(A) → BOUND(B)) both
 * start from a BOUND state.
 */
export type CandidateBindingCommand = "bind" | "claim" | "unbind" | "rebind";

/** The binding-relevant projection of a candidate profile row. */
export interface CandidateBindingState {
  readonly userId: string | null;
  readonly source: "account" | "roster" | "provisional" | "federated";
}

/** The before/after account pointers a binding audit event must carry. */
export interface CandidateBindingTransition {
  readonly previousUserId: string | null;
  readonly nextUserId: string | null;
}

/**
 * Pure transition planner. Monotonicity (D2): the ORDINARY path may only go
 * UNBOUND → BOUND; every BOUND → * transition is a privileged command.
 * The planner is the single state authority — the repo CAS enforces it
 * against concurrent writers, and any route-level precondition must defer
 * to the same rules instead of re-deriving them.
 */
export function planCandidateBindingTransition(
  state: CandidateBindingState,
  command: CandidateBindingCommand,
  targetUserId: string | null,
): CandidateBindingTransition {
  switch (command) {
    case "bind":
      if (targetUserId === null) {
        throw new ValidationError("bind requires a target account");
      }
      if (state.userId !== null) {
        throw new InvalidStateTransitionError(
          "candidate profile is already bound; privileged correction requires rebind",
        );
      }
      return { previousUserId: null, nextUserId: targetUserId };
    case "claim":
      if (targetUserId === null) {
        throw new ValidationError("claim requires a target account");
      }
      if (state.userId !== null) {
        throw new InvalidStateTransitionError(
          "candidate profile is already bound; claiming requires an unbound profile",
        );
      }
      if (state.source !== "roster") {
        // Claim is the roster-profile association path (D1/D2): an
        // account-source profile is created WITH its account and is never
        // claimed.
        throw new InvalidStateTransitionError(
          "only roster-source profiles can be claimed",
        );
      }
      return { previousUserId: null, nextUserId: targetUserId };
    case "unbind":
      if (state.userId === null) {
        throw new InvalidStateTransitionError(
          "candidate profile is not bound; unbind requires a bound profile",
        );
      }
      return { previousUserId: state.userId, nextUserId: null };
    case "rebind":
      if (targetUserId === null) {
        throw new ValidationError("rebind requires a target account");
      }
      if (state.userId === null) {
        throw new InvalidStateTransitionError(
          "candidate profile is not bound; rebind is a privileged correction of an existing binding",
        );
      }
      if (state.userId === targetUserId) {
        // A correction to the same account changes nothing and would only
        // pollute the binding ledger with a no-op event.
        throw new InvalidStateTransitionError(
          "candidate profile is already bound to that account",
        );
      }
      return { previousUserId: state.userId, nextUserId: targetUserId };
  }
}
