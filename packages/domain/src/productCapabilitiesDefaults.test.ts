import { describe, expect, it } from "vitest";
import {
  MINIMAL_PRODUCT_CONFIGURATION,
  STANDARD_PRODUCT_CONFIGURATION,
  resolveDeploymentProductConfiguration,
} from "./productCapabilities.js";

/**
 * #645 / ADR-030 D7 deployment-preset ruling (2026-11-26): the DEFAULT
 * effective capability sets of the two shipped presets are pinned here as
 * INDEPENDENT expected values — hardcoded literals, never read back from
 * `SUPPORTED_PRODUCT_CAPABILITIES` or the preset constants (which would make
 * the test same-source with the implementation). Anything that would let a
 * catalog entry silently enter a preset's defaults — the pre-#645
 * whole-catalog reference in Standard's `enabled`, or a future catalog
 * extension — must fail this characterization, because a plain Standard or
 * Minimal deployment must keep its exact behavior across upgrades
 * (`admission.roster` / `attempt.single_device` do not enter default
 * presets; a deployment opts in through the explicit bootstrap channel).
 */

/** The Standard default set, pinned as shipped (catalog order). */
const STANDARD_DEFAULT_ENABLED = [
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
] as const;

/** The Minimal default set, pinned as shipped (catalog order). */
const MINIMAL_DEFAULT_ENABLED = [
  "question.single_choice",
  "question.true_false",
  "question.text_response",
  "grading.manual",
  "admission.account",
  "result.publication",
] as const;

/** Standard defaults minus Minimal defaults = what Minimal turns OFF. */
const MINIMAL_DEFAULT_SET = new Set<string>(MINIMAL_DEFAULT_ENABLED);
const STANDARD_ONLY = STANDARD_DEFAULT_ENABLED.filter(
  (capability) => !MINIMAL_DEFAULT_SET.has(capability),
);

describe("deployment preset default capability sets (#645 expectation regression)", () => {
  it("pins the Standard default configuration and its effective set", () => {
    expect(STANDARD_PRODUCT_CONFIGURATION.preset).toBe("standard");
    expect(STANDARD_PRODUCT_CONFIGURATION.revision).toBe(1);
    expect(STANDARD_PRODUCT_CONFIGURATION.presentation).toBe("standard");
    expect(STANDARD_PRODUCT_CONFIGURATION.enabled).toEqual(
      STANDARD_DEFAULT_ENABLED,
    );

    const resolved = resolveDeploymentProductConfiguration(
      STANDARD_PRODUCT_CONFIGURATION,
    );
    expect(resolved.revision).toBe(1);
    expect(resolved.presentation).toBe("standard");
    expect(resolved.enabled).toEqual(STANDARD_DEFAULT_ENABLED);
    for (const capability of STANDARD_DEFAULT_ENABLED) {
      expect(resolved.allows(capability)).toBe(true);
    }
    // D11.1 default-set regression (ADR-031 :1827): catalog registration of
    // the external-result capability must not widen the Standard default —
    // a plain deployment keeps its exact pre-registration effective set.
    expect(resolved.enabled).not.toContain("integration.external_result");
    expect(resolved.allows("integration.external_result")).toBe(false);
  });

  it("pins the Minimal default configuration and its effective set", () => {
    expect(MINIMAL_PRODUCT_CONFIGURATION.preset).toBe("minimal");
    expect(MINIMAL_PRODUCT_CONFIGURATION.revision).toBe(1);
    expect(MINIMAL_PRODUCT_CONFIGURATION.presentation).toBe("minimal");
    expect(MINIMAL_PRODUCT_CONFIGURATION.enabled).toEqual(
      MINIMAL_DEFAULT_ENABLED,
    );

    const resolved = resolveDeploymentProductConfiguration(
      MINIMAL_PRODUCT_CONFIGURATION,
    );
    expect(resolved.revision).toBe(1);
    expect(resolved.presentation).toBe("minimal");
    expect(resolved.enabled).toEqual(MINIMAL_DEFAULT_ENABLED);
    for (const capability of MINIMAL_DEFAULT_ENABLED) {
      expect(resolved.allows(capability)).toBe(true);
    }
    for (const disabled of STANDARD_ONLY) {
      expect(resolved.allows(disabled)).toBe(false);
    }
    // D11.1 default-set regression (ADR-031 :1827), Minimal side: the
    // external-result capability never enters the Minimal default either.
    expect(resolved.enabled).not.toContain("integration.external_result");
    expect(resolved.allows("integration.external_result")).toBe(false);
  });

  it("keeps caller input ordering from changing either default set", () => {
    const standard = resolveDeploymentProductConfiguration({
      ...STANDARD_PRODUCT_CONFIGURATION,
      enabled: [...STANDARD_PRODUCT_CONFIGURATION.enabled].reverse(),
    });
    expect(standard.enabled).toEqual(STANDARD_DEFAULT_ENABLED);

    const minimal = resolveDeploymentProductConfiguration({
      ...MINIMAL_PRODUCT_CONFIGURATION,
      enabled: [...MINIMAL_PRODUCT_CONFIGURATION.enabled].reverse(),
    });
    expect(minimal.enabled).toEqual(MINIMAL_DEFAULT_ENABLED);
  });
});
