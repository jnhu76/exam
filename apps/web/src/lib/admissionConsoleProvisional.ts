/**
 * Pure visibility and display mapping for the provisional admission console
 * (ADR-031 D2.3/D2.5/D2.7, #645 C3.3).
 *
 * Two independent authorities gate the console:
 * - actor authorization (Permission capabilities, UX-only here);
 * - the deployment product ceiling (`admission.provisional`), which only
 *   decides whether the deployment may make a NEW provisional commitment.
 *
 * Keeping the combination in one pure module makes the console's rules
 * testable without rendering, and keeps the page from re-deriving them.
 */
import type { AdmissionConsoleCredential } from "@exam/contracts";

/** The contract's provenance union, not a second declaration of it. */
export type AdmissionConsoleSource = AdmissionConsoleCredential["source"];

export interface AdmissionConsoleActionGates {
  canIssueCredential: boolean;
  canViewSessions: boolean;
  canRevokeSessions: boolean;
  canApproveRecovery: boolean;
  allowsProvisionalAdmission: boolean;
}

export interface AdmissionConsoleActions {
  /** Both the issue permission AND the deployment ceiling (D2.3/D11.1). */
  issueProvisionalTicket: boolean;
  /** Session read-model fetch/table follows the READ permission (D2.7). */
  viewSessions: boolean;
  /** Session revocation follows its own permission (D2.7). */
  revokeSessions: boolean;
  /** Recovery approval follows the reissue permission (D2.7). */
  approveRecovery: boolean;
}

export function resolveAdmissionConsoleActions(
  gates: AdmissionConsoleActionGates,
): AdmissionConsoleActions {
  return {
    issueProvisionalTicket:
      gates.canIssueCredential && gates.allowsProvisionalAdmission,
    viewSessions: gates.canViewSessions,
    revokeSessions: gates.canRevokeSessions,
    approveRecovery: gates.canApproveRecovery,
  };
}

export type AdmissionSourceLabelKey =
  | "admin.admissionConsole.source.roster"
  | "admin.admissionConsole.source.provisional"
  | "admin.admissionConsole.source.federated";

const SOURCE_LABEL_KEYS: Record<
  AdmissionConsoleSource,
  AdmissionSourceLabelKey
> = {
  roster: "admin.admissionConsole.source.roster",
  provisional: "admin.admissionConsole.source.provisional",
  federated: "admin.admissionConsole.source.federated",
};

export function admissionSourceLabelKey(
  source: AdmissionConsoleSource,
): AdmissionSourceLabelKey {
  return SOURCE_LABEL_KEYS[source];
}

/** Display-only short code; never blank, never an admission selector (D2.5). */
export function admissionShortCodeText(
  shortCode: string | null | undefined,
): string {
  return shortCode !== null && shortCode !== undefined && shortCode.length > 0
    ? shortCode
    : "—";
}

/** Rendering helper for the nullable granting credential (D13). */
export function admissionCredentialIdText(credentialId: string | null): string {
  return credentialId ?? "—";
}
