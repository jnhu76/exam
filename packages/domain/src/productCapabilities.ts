/**
 * #678 / ADR-022: the CLOSED catalog of product capability ids the resolver
 * admits. This is product availability, not actor RBAC.
 *
 * A capability in this list is not a new QuestionType, an ExamPolicyProfile,
 * or permission to act on a resource. Unknown/future capability names do not
 * become supported merely because they appear in a proposal.
 *
 * Catalog membership alone does NOT put a capability into a preset's
 * defaults: both shipped presets pin their enabled sets explicitly
 * (STANDARD_ENABLED / MINIMAL_ENABLED), so a catalog extension can never
 * silently widen a default deployment (ADR-030 D7, 2026-11-26). The #645
 * trial pair (`admission.roster` / `attempt.single_device`), provisional
 * admission (`admission.provisional`, ADR-031 D11.1), federated launch
 * (`admission.federated`, ADR-031 D11.1) and external result delivery
 * (`integration.external_result`, ADR-031 D11.1) reach a deployment only
 * through the bootstrap append channel below.
 */
export const SUPPORTED_PRODUCT_CAPABILITIES = Object.freeze([
  "question.single_choice",
  "question.multiple_choice",
  "question.true_false",
  "question.fill_blank",
  "question.text_response",
  "content.prompt.rich",
  "content.option.rich",
  "answer.text.rich",
  "grading.manual",
  "admission.account",
  "admission.queue",
  "admission.roster",
  "admission.provisional",
  "admission.federated",
  "attempt.single_device",
  "result.publication",
  "operator.monitoring",
  "integration.external_result",
] as const);

export type ProductCapabilityId =
  (typeof SUPPORTED_PRODUCT_CAPABILITIES)[number];

/**
 * Phase 1 shipped the Standard configuration; Phase 2 added BOUNDED subsets
 * of it (ADR-022 authoritative write guards); Phase 3 adds the Minimal
 * preset (ADR-022 "Presets accepted for initial design") as the second
 * static bootstrap configuration. The preset name only picks a canonical
 * default configuration and its presentation; it is never a runtime
 * semantic discriminator after resolution.
 *
 * Every field is a closed literal so an internal TypeScript caller cannot
 * construct a configuration the resolver would reject. External input stays
 * `unknown` at the resolver boundary because JSON/config/deployment sources
 * are not type-checked.
 */
export type ProductPreset = "standard" | "minimal";
export type ProductPresentation = "standard" | "minimal";

export type DeploymentProductConfiguration = Readonly<{
  preset: ProductPreset;
  revision: 1;
  presentation: ProductPresentation;
  enabled: readonly ProductCapabilityId[];
}>;

export interface ResolvedProductConfiguration {
  /**
   * Catalog/configuration FORMAT revision for the static deployment
   * configuration. It is NOT a deployment-configuration state revision and
   * MUST NOT be used as an optimistic-concurrency token; Phase 4 introduces
   * transactional revisions when persisted configuration writes exist.
   */
  readonly revision: 1;
  readonly presentation: ProductPresentation;
  readonly enabled: readonly ProductCapabilityId[];
  /**
   * Product availability only: may this deployment make a NEW product
   * commitment? `true` does NOT mean the actor has Permission, the current
   * exam enabled the capability (for example `admission.queue` still depends
   * on the frozen per-exam `requireQueue` policy), or an existing obligation
   * (pending manual grading, historical Rich content, recovery/incident
   * work) is present. Callers MUST still resolve actor scope, policy and
   * lifecycle facts through their existing authorities.
   */
  allows(capability: ProductCapabilityId): boolean;
}

/**
 * The Standard preset's default enabled set is an EXPLICIT list, not a
 * reference to the whole catalog (ADR-030 D7 deployment-preset ruling,
 * 2026-11-26: `admission.roster` and `attempt.single_device` are registered
 * in the catalog but must never enter a default preset — a deployment opts
 * in through the bootstrap append channel only). A catalog entry therefore
 * stops being auto-enabled by Standard the moment it is added; the pinned
 * set is characterized independently by
 * `productCapabilitiesDefaults.test.ts`.
 */
const STANDARD_ENABLED = Object.freeze([
  "question.single_choice",
  "question.multiple_choice",
  "question.true_false",
  "question.fill_blank",
  "question.text_response",
  "content.prompt.rich",
  "content.option.rich",
  "answer.text.rich",
  "grading.manual",
  "admission.account",
  "admission.queue",
  "result.publication",
  "operator.monitoring",
] as const satisfies readonly ProductCapabilityId[]);

export const STANDARD_PRODUCT_CONFIGURATION = Object.freeze({
  preset: "standard",
  revision: 1,
  presentation: "standard",
  enabled: STANDARD_ENABLED,
} as const satisfies DeploymentProductConfiguration);

/**
 * ADR-022 Phase 3 Minimal preset (product-capability-composition.md §10
 * table, row by row): single_choice + true_false + Plain text_response with
 * basic manual grading (the §5 dependency), account admission ("当前
 * Account + Candidate") and the existing result publication authority.
 * `multiple_choice` stays opt-in ("可批准"), `fill_blank` is not listed, the
 * three Rich slots stay off ("默认 Plain；不要求 Rich editor"),
 * `admission.queue` stays off ("默认不要求 queue") and `operator.monitoring`
 * stays off ("不要求数字监考"). Pending manual/recovery/incident work
 * remaining reachable is a §4.4 presentation obligation, NOT an entry in
 * this set.
 */
const MINIMAL_ENABLED = Object.freeze([
  "question.single_choice",
  "question.true_false",
  "question.text_response",
  "grading.manual",
  "admission.account",
  "result.publication",
] as const satisfies readonly ProductCapabilityId[]);

export const MINIMAL_PRODUCT_CONFIGURATION = Object.freeze({
  preset: "minimal",
  revision: 1,
  presentation: "minimal",
  enabled: MINIMAL_ENABLED,
} as const satisfies DeploymentProductConfiguration);

/**
 * #645 / ADR-030 D7 deployment-preset ruling (2026-11-26, option (b)): the
 * deployment's ONLY explicit configuration channel beside the preset
 * vocabulary — a STATIC, bootstrap-time append list. A deployment keeps the
 * `standard`/`minimal` default experience and may explicitly append the
 * registered admission capabilities.
 *
 * `admission.roster` + `attempt.single_device` remain one unit of enablement
 * because 名册 is the admission mechanism and 单设备 is its answering
 * constraint (ADR-030: a roster exam requires both together).
 * `admission.provisional` (ADR-031 D11.1) is independently appendable: it
 * reuses the existing admission entities/commands and depends on neither
 * roster nor single-device enablement. `admission.federated` (ADR-031
 * D11.1, #645 PR-4) is likewise independently appendable with its runtime
 * slice. `integration.external_result` (ADR-031 D11.1, #645 PR-5) is
 * independently appendable too (no group member); its admission.federated
 * dependency is a RESOLVER-level judgment on the merged final set below,
 * not a vocabulary pairing. Appending it also engages the deployment
 * configuration guard in apps/api runtimeConfig (D3.1 :870-873 signing
 * prerequisites), which keys on the same append list.
 *
 * EXSEM-19 discipline: catalog registration makes the ids AVAILABLE for this
 * channel; it does not by itself claim a feature surface is supported —
 * external result delivery ships with the #645 PR-5 slices that consume it.
 */
export const BOOTSTRAP_CAPABILITY_APPENDIX = Object.freeze([
  "admission.roster",
  "attempt.single_device",
  "admission.provisional",
  "admission.federated",
  "integration.external_result",
] as const satisfies readonly ProductCapabilityId[]);

/**
 * Append groups (ADR-031 D11.1): a group is validated only when one of its
 * members appears, and capabilities in no group (provisional admission,
 * federated launch) are independently appendable. The roster pair is the
 * one unit because a roster exam requires its single-device answering
 * constraint.
 */
const BOOTSTRAP_APPENDIX_GROUPS = Object.freeze([
  Object.freeze(["admission.roster", "attempt.single_device"] as const),
] as const satisfies readonly (readonly ProductCapabilityId[])[]);

/**
 * Validates the raw bootstrap append input (unknown at this boundary, like
 * the resolver itself) against the catalog and the append vocabulary, and
 * returns the validated appendix in catalog order. The caller merges the
 * result into its preset configuration and feeds the final combination
 * through `resolveDeploymentProductConfiguration` — the one resolver judges
 * the merged set, so no second semantic source exists.
 *
 * Fail-closed, each error naming the offending entry so an operator sees
 * WHICH item and WHAT is wrong at startup:
 * - non-array input / non-string entries are structural failures;
 * - entries outside the catalog never resolve (unknown or future);
 * - catalog entries outside `BOOTSTRAP_CAPABILITY_APPENDIX` are not open
 *   for bootstrap append;
 * - duplicates never resolve;
 * - each append GROUP must be declared together — the roster pair only when
 *   one of its members appears, with the missing counterpart named; a
 *   single-member group (provisional admission) is independent (ADR-031
 *   D11.1).
 *
 * An empty input means "no append" and resolves to an empty appendix: the
 * preset defaults alone (pinned independently by
 * `productCapabilitiesDefaults.test.ts`).
 */
export function resolveBootstrapCapabilityAppendix(
  input: unknown,
): readonly ProductCapabilityId[] {
  if (!Array.isArray(input)) {
    throw new Error("Product capability append list must be an array");
  }
  const seen = new Set<string>();
  for (const value of input) {
    if (typeof value !== "string") {
      throw new Error(
        `Product capability append entries must be strings (got ${JSON.stringify(
          value,
        )})`,
      );
    }
    if (!supported.has(value)) {
      throw new Error(
        `Unknown or future product capability in the append list: "${value}"`,
      );
    }
    if (!bootstrapAppendable.has(value)) {
      throw new Error(
        `Product capability "${value}" is in the catalog but not open for bootstrap append ` +
          `(appendable: ${BOOTSTRAP_CAPABILITY_APPENDIX.join(", ")})`,
      );
    }
    if (seen.has(value)) {
      throw new Error(
        `Duplicate product capability in the append list: "${value}"`,
      );
    }
    seen.add(value);
  }
  for (const group of BOOTSTRAP_APPENDIX_GROUPS) {
    const present = group.filter((capability) => seen.has(capability));
    if (present.length === 0 || present.length === group.length) continue;
    const missing = group.filter((capability) => !seen.has(capability));
    throw new Error(
      `The bootstrap append list must declare ${group.join(
        " and ",
      )} together (missing: ${missing.join(", ")})`,
    );
  }
  // Catalog-order projection of the validated appendix, independent of
  // caller ordering — mirrors the resolver's own projection discipline.
  return Object.freeze(
    SUPPORTED_PRODUCT_CAPABILITIES.filter((capability) => seen.has(capability)),
  );
}

const supported = new Set<string>(SUPPORTED_PRODUCT_CAPABILITIES);
const bootstrapAppendable = new Set<string>(BOOTSTRAP_CAPABILITY_APPENDIX);
const configFields = new Set(["preset", "revision", "presentation", "enabled"]);

/**
 * Each preset owns exactly one canonical presentation; a configuration
 * claiming the other pairing is incoherent and fails closed. This is a
 * validation pairing only — there is no runtime branch on the preset name
 * after resolution (§6: consumers read `allows()`/projection, never the
 * preset name).
 */
const PRESENTATION_BY_PRESET: Record<ProductPreset, ProductPresentation> = {
  standard: "standard",
  minimal: "minimal",
};

/**
 * Pure, deterministic, fail-closed resolver (ADR-022 Phase 2/3). Accepts the
 * full catalog, any guarded subset of it, or either preset configuration —
 * including a preset merged with the bootstrap appendix (#645), which the
 * composition root assembles before this boundary. `enabled` lists the
 * capabilities this deployment may make NEW commitments with; every omitted
 * catalog capability is disabled at the authoritative write boundaries.
 * Fail-closed invariants are unchanged: unknown/future names, duplicates,
 * structural violations, unshipped presets and preset/presentation
 * mismatches never resolve. In-catalog dependencies, each judged on the
 * merged final set: subjective questions cannot be enabled without their
 * manual completion path, and external result delivery cannot be enabled
 * without federated issuers (ADR-031 D11.1). No DB state, environment
 * variables, permissions or UI flags enter here.
 */
export function resolveDeploymentProductConfiguration(
  input: unknown,
): ResolvedProductConfiguration {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new Error("Invalid deployment product configuration");
  }
  const raw = input as Record<string, unknown>;
  const fields = Object.keys(raw);
  if (
    fields.length !== configFields.size ||
    fields.some((field) => !configFields.has(field))
  ) {
    throw new Error("Unknown or missing product configuration field");
  }
  if (raw.revision !== 1) {
    throw new Error("Product configuration revision not supported");
  }
  if (raw.preset !== "standard" && raw.preset !== "minimal") {
    throw new Error(
      "Product preset not supported: standard and minimal are the shipped presets",
    );
  }
  const preset = raw.preset;
  if (raw.presentation !== PRESENTATION_BY_PRESET[preset]) {
    throw new Error(
      `Product presentation must be "${PRESENTATION_BY_PRESET[preset]}" for preset "${preset}"`,
    );
  }
  if (!Array.isArray(raw.enabled)) {
    throw new Error("Product capability list must be an array");
  }

  const seen = new Set<string>();
  for (const value of raw.enabled) {
    if (typeof value !== "string" || !supported.has(value)) {
      throw new Error("Unknown or future product capability");
    }
    if (seen.has(value)) {
      throw new Error("Duplicate product capability");
    }
    seen.add(value);
  }
  if (seen.has("question.text_response") && !seen.has("grading.manual")) {
    // product-capability-composition.md §5: 不能开启主观题却关闭其
    // completion path. The message names the missing dependency so a broken
    // deployment fails with an actionable cause.
    throw new Error(
      "question.text_response requires grading.manual (a deployment cannot enable subjective questions without their manual completion path)",
    );
  }
  if (
    seen.has("integration.external_result") &&
    !seen.has("admission.federated")
  ) {
    // ADR-031 D11.1 (:1820, :1829-1831): the external-result capability
    // delivers results for federated issuers — it cannot stand alone. The
    // dependency is judged on the MERGED FINAL capability set (preset ⊕
    // appendix), the same precedent as the text_response/manual pairing
    // above; the message names the missing dependency.
    throw new Error(
      "integration.external_result requires admission.federated (a deployment cannot enable external result delivery without federated issuers)",
    );
  }

  // Stable catalog-order projection of the VALIDATED subset, independent of
  // caller ordering; a disabled capability must never appear as effective.
  // No exposed mutable set, and no runtime branch on the preset name after
  // resolution.
  const enabled = Object.freeze(
    SUPPORTED_PRODUCT_CAPABILITIES.filter((capability) => seen.has(capability)),
  );
  const allowed = new Set<string>(enabled);
  return Object.freeze({
    revision: 1 as const,
    presentation: PRESENTATION_BY_PRESET[preset],
    enabled,
    allows(capability: ProductCapabilityId): boolean {
      return allowed.has(capability);
    },
  });
}
