import { ValidationError } from "@exam/domain";
import { getResolvedProductConfiguration } from "./compositionRoot.js";

/**
 * ADR-022 Phase 2 authoritative write guard for roster admission (#645 /
 * ADR-030 D3): the deployment's resolved product ceiling must admit
 * `admission.roster` before a NEW roster commitment (registering a roster
 * entry, issuing an admission credential) may be made. The ceiling is read
 * through the canonical composition root per call — no cached instance, no
 * second resolver.
 *
 * EXSEM-19: the capability id is REGISTERED in the catalog (S4-a), and this
 * guard is what keeps it honest — on a default deployment (the trial pair
 * not appended via PRODUCT_CAPABILITIES_APPEND) every new-commitment command
 * is rejected here, so registration alone never widens behavior.
 *
 * Deliberately NOT gated (ADR-030 D7 R2 discipline): revocations and key
 * corrections — shutting down and correcting existing evidence is not a new
 * product commitment and must stay available under a ceiling that has
 * roster admission disabled.
 */
export function assertRosterAdmissionCapability(): void {
  const resolved = getResolvedProductConfiguration();
  if (!resolved.allows("admission.roster")) {
    throw new ValidationError(
      "roster admission is not admitted by the deployment product ceiling " +
        "(admission.roster; enable via the bootstrap append channel)",
      { capability: "admission.roster" },
    );
  }
}

/**
 * ADR-031 D2.3/D11.1: a provisional ticket is a NEW admission commitment
 * under its own product capability. It is appendable independently of the
 * roster pair, and a deployment that did not admit it must refuse the
 * command — registration alone never widens behavior (EXSEM-19).
 */
export function assertProvisionalAdmissionCapability(): void {
  const resolved = getResolvedProductConfiguration();
  if (!resolved.allows("admission.provisional")) {
    throw new ValidationError(
      "provisional admission is not admitted by the deployment product " +
        "ceiling (admission.provisional; enable via the bootstrap append " +
        "channel)",
      { capability: "admission.provisional" },
    );
  }
}

/**
 * ADR-031 D3.2 :912-915 / D11.1 :1835-1837 (#645 PR-4): creating or
 * enabling an external issuer, creating an external exam binding and
 * redeeming a LaunchGrant are NEW product commitments under
 * `admission.federated`. Same EXSEM-19 discipline as the roster and
 * provisional guards: catalog registration alone never widens behavior — a
 * deployment that did not append the capability refuses the commands here.
 *
 * Deliberately NOT gated (D11.1 ceiling discipline, R2): revocations,
 * disabling issuers, unbinding identities, corrections and reissues are not
 * new commitments and must stay available under a ceiling without
 * federated admission.
 */
export function assertFederatedAdmissionCapability(): void {
  const resolved = getResolvedProductConfiguration();
  if (!resolved.allows("admission.federated")) {
    throw new ValidationError(
      "federated admission is not admitted by the deployment product " +
        "ceiling (admission.federated; enable via the bootstrap append " +
        "channel)",
      { capability: "admission.federated" },
    );
  }
}

/**
 * ADR-031 D11.1 :1817-1820 / D8.4 (#645 PR-5): configuring an issuer's
 * `webhook_endpoint_url` is a NEW product commitment under
 * `integration.external_result` — the deployment must admit the capability
 * before a webhook target can be promised. Same EXSEM-19 discipline as the
 * sibling guards: catalog registration alone never widens behavior.
 *
 * Deliberately NOT gated (D11.1 ceiling discipline, R2): revocations,
 * disabling issuers, unbinding identities, corrections and Pull reads are
 * not new commitments and must stay available under a ceiling without the
 * capability; authentication paths never read the ceiling.
 */
export function assertExternalResultDeliveryCapability(): void {
  const resolved = getResolvedProductConfiguration();
  if (!resolved.allows("integration.external_result")) {
    throw new ValidationError(
      "external result delivery is not admitted by the deployment product " +
        "ceiling (integration.external_result; enable via the bootstrap " +
        "append channel)",
      { capability: "integration.external_result" },
    );
  }
}
