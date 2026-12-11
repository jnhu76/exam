import {
  MINIMAL_PRODUCT_CONFIGURATION,
  STANDARD_PRODUCT_CONFIGURATION,
  resolveBootstrapCapabilityAppendix,
  resolveDeploymentProductConfiguration,
  type DeploymentProductConfiguration,
  type ProductPreset,
  type ResolvedProductConfiguration,
} from "@exam/domain";
import { getRuntimeConfig } from "../config/runtimeConfig.js";

/**
 * Canonical server composition root (#678 / ADR-022).
 *
 * One validated instance for the entire process, resolved by the ONE domain
 * resolver from the deployment's STATIC bootstrap configuration
 * (`PRODUCT_PRESET` + the optional `PRODUCT_CAPABILITIES_APPEND` list,
 * ADR-022 Phase 3 / #645 ADR-030 D7; product-capability-composition.md §8:
 * configuration is read at bootstrap only until Phase 4 introduces persisted
 * configuration). The composition root READS the input: it parses nothing
 * semantically, validates no vocabulary, and merges the domain-validated
 * appendix into the preset's canonical configuration before the one domain
 * resolver judges the final combination — no second capability definition
 * and no second validation authority. The Phase 2 authoritative write
 * guards consume the result per call through `getResolvedProductConfiguration`;
 * there is no runtime configuration write path, so a configuration change
 * takes effect on the next server start.
 *
 * The FIRST accessor is the startup fail-closed gate: `server.ts` resolves
 * (and runs the deployment-switch preflight) before listening, so an
 * unsupported deployment configuration — or an invalid append entry, which
 * the domain resolver rejects naming the offending item — fails startup
 * instead of serving. There is no runtime branch on the preset name —
 * consumers read `allows()` and the projection, never the preset name (§6).
 *
 * Product availability is not actor authorization, and does not interpret
 * ExamPolicyProfile or persisted Exam/Attempt/Result facts.
 */

// Total over the settings-validated preset vocabulary; the resolver still
// judges the full configuration, so this mapping never becomes a second
// validation authority.
const CONFIGURATION_BY_PRESET: Record<
  ProductPreset,
  DeploymentProductConfiguration
> = {
  standard: STANDARD_PRODUCT_CONFIGURATION,
  minimal: MINIMAL_PRODUCT_CONFIGURATION,
};

let resolvedProduct: ResolvedProductConfiguration | undefined;

function resolveOnce(): ResolvedProductConfiguration {
  if (resolvedProduct === undefined) {
    const runtime = getRuntimeConfig().product;
    const base = CONFIGURATION_BY_PRESET[runtime.preset];
    // The ONE explicit channel beside the preset vocabulary (#645 /
    // ADR-030 D7): the domain resolver module validates the bootstrap
    // append list (vocabulary, first-round pair, declare-both-or-neither,
    // duplicates — each failure names the item), and the one domain
    // resolver then judges the merged final combination.
    const appendix = resolveBootstrapCapabilityAppendix(
      runtime.appendCapabilities,
    );
    resolvedProduct = resolveDeploymentProductConfiguration(
      appendix.length === 0
        ? base
        : { ...base, enabled: [...base.enabled, ...appendix] },
    );
  }
  return resolvedProduct;
}

export function getResolvedProductConfiguration(): ResolvedProductConfiguration {
  return resolveOnce();
}

/**
 * Candidate/Admin-safe read projection, intentionally free of permissions,
 * secrets, dynamic host settings and per-Exam policy.
 *
 * Consumed by `GET /system/public-config`. `enabled` means the deployment may
 * make a NEW commitment; it says nothing about the current actor, exam policy,
 * attempt state, or existing obligations (pending manual grading, recovery,
 * incidents, historical Rich content). `revision` is a catalog/format
 * revision, not a CAS token.
 */
export function getProductCapabilityProjection() {
  const resolved = resolveOnce();
  return {
    revision: resolved.revision,
    presentation: resolved.presentation,
    enabled: [...resolved.enabled],
  };
}

/**
 * Test seam (mirrors `resetRuntimeConfigForTest`): drops the memoized
 * instance so the next accessor re-resolves from the current environment.
 * Never called by production code paths.
 */
export function resetResolvedProductConfigurationForTest(): void {
  resolvedProduct = undefined;
}
