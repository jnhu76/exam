import type { AttemptStatus } from "./enums.js";
import type { ControlFlags } from "./types.js";

/**
 * Answer-lease protocol vocabulary (ADR-030 D8, #645).
 *
 * The lease is a POST-AUTH session-holding factor: it can only deny, never
 * grant. It never enters `ctx.capabilities` and never replaces the
 * authenticate → capability + ownership chain. These constants are the ONE
 * protocol carrier shared by the engine, the API routes, and the persistence
 * layer; a second copy of any of them would be a protocol drift.
 */

/** Who holds a lease: an account login session or an admission session. */
export type AttemptLeaseHolderKind = "account_session" | "admission_session";

/**
 * Handoff lifetime (ADR-030 D8: "短 TTL（默认 300 秒，服务器时间为权威）").
 * The handoff — not the lease — is the short-lived object.
 */
export const DEFAULT_LEASE_HANDOFF_TTL_SECONDS = 300;

/**
 * Operator-facing takeover request lifetime. The request id binds
 * (attempt, new-device session) so the operator console can authorize a
 * handoff; it is NOT a bearer credential and cannot redeem anything by
 * itself. The ADR fixes no separate value, so it mirrors the handoff TTL:
 * an approval older than the handoff window is stale by construction.
 */
export const DEFAULT_TAKEOVER_REQUEST_TTL_SECONDS = 300;

/**
 * The ONE derived single-device policy predicate.
 *
 * `requireSingleActiveDevice` is the explicit per-exam carrier (ADR-030 D8).
 * `requireRosterAdmission` independently entails single-device answering —
 * roster admission is a single-device admission mechanism (ADR-030 D3/D7,
 * and the W2 publish gate already freezes the roster pair together). Both
 * fields are frozen per-exam facts; this derivation is the only place that
 * combines them, so no entry point can invent a third rule.
 */
export function requiresSingleDeviceAnswering(
  flags: Pick<
    ControlFlags,
    "requireSingleActiveDevice" | "requireRosterAdmission"
  >,
): boolean {
  return (
    flags.requireSingleActiveDevice === true ||
    flags.requireRosterAdmission === true
  );
}

/**
 * The ONE terminal-status list (ADR-030 D8): SQL predicates that must treat a
 * bound attempt as finished read this list instead of re-spelling it.
 */
export const TERMINAL_ATTEMPT_STATUSES = [
  "submitted",
  "graded",
  "voided",
] as const satisfies readonly AttemptStatus[];

/**
 * Terminal attempt statuses never participate in lease issuance or takeover
 * (ADR-030 D8: terminal → no generation advance, no handoff). One predicate so
 * the orchestrator and the issuance entry points cannot drift.
 */
export function isTerminalAttemptStatus(status: AttemptStatus): boolean {
  return TERMINAL_ATTEMPT_STATUSES.some(
    (terminalStatus) => terminalStatus === status,
  );
}
