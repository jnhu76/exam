import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resetRuntimeConfigForTest } from "../config/runtimeConfig.js";
import {
  getProductCapabilityProjection,
  getResolvedProductConfiguration,
  resetResolvedProductConfigurationForTest,
} from "./compositionRoot.js";

/**
 * #645 / ADR-030 D7 deployment-preset ruling (2026-11-26): the composition
 * root's DEFAULT resolution per `PRODUCT_PRESET` is pinned here with
 * HARDCODED expected values — never read back from the domain catalog or
 * preset constants (no same-source oracle). `getProductCapabilityProjection`
 * is the exact block the Web consumes via `GET /system/public-config`, so
 * these assertions characterize the default Web-visible projection; a plain
 * Standard or Minimal deployment must keep it across upgrades, and only an
 * explicit bootstrap append may widen it.
 */

/** Standard default enabled set as shipped (catalog order). */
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

/** Minimal default enabled set as shipped (catalog order). */
const MINIMAL_DEFAULT_ENABLED = [
  "question.single_choice",
  "question.true_false",
  "question.text_response",
  "grading.manual",
  "admission.account",
  "result.publication",
] as const;

describe("composition root default projections (#645 expectation regression)", () => {
  const ORIGINAL_PRESET = process.env.PRODUCT_PRESET;

  function useDeploymentPreset(preset: string | undefined): void {
    if (preset === undefined) {
      delete process.env.PRODUCT_PRESET;
    } else {
      process.env.PRODUCT_PRESET = preset;
    }
    resetRuntimeConfigForTest();
    resetResolvedProductConfigurationForTest();
  }

  beforeAll(() => {
    useDeploymentPreset(undefined);
  });

  afterAll(() => {
    if (ORIGINAL_PRESET === undefined) {
      delete process.env.PRODUCT_PRESET;
    } else {
      process.env.PRODUCT_PRESET = ORIGINAL_PRESET;
    }
    resetRuntimeConfigForTest();
    resetResolvedProductConfigurationForTest();
  });

  it("projects the Standard default resolution (preset unset)", () => {
    const resolved = getResolvedProductConfiguration();
    expect(resolved.presentation).toBe("standard");
    expect(resolved.enabled).toEqual(STANDARD_DEFAULT_ENABLED);

    // D11.1 default-set regression (ADR-031 :1827): registering the
    // external-result capability must not widen the default composition
    // root resolution — a deployment that never appends it keeps the exact
    // pre-registration projection (and cannot make its NEW commitments).
    expect(resolved.enabled).not.toContain("integration.external_result");
    expect(resolved.allows("integration.external_result")).toBe(false);

    // The Web-visible projection (GET /system/public-config consumes this).
    expect(getProductCapabilityProjection()).toEqual({
      revision: 1,
      presentation: "standard",
      enabled: [...STANDARD_DEFAULT_ENABLED],
    });
    expect(getProductCapabilityProjection().enabled).not.toContain(
      "integration.external_result",
    );
  });

  it("projects the Minimal default resolution (PRODUCT_PRESET=minimal)", () => {
    useDeploymentPreset("minimal");

    const resolved = getResolvedProductConfiguration();
    expect(resolved.presentation).toBe("minimal");
    expect(resolved.enabled).toEqual(MINIMAL_DEFAULT_ENABLED);

    // D11.1 default-set regression (ADR-031 :1827), Minimal side.
    expect(resolved.enabled).not.toContain("integration.external_result");
    expect(resolved.allows("integration.external_result")).toBe(false);

    expect(getProductCapabilityProjection()).toEqual({
      revision: 1,
      presentation: "minimal",
      enabled: [...MINIMAL_DEFAULT_ENABLED],
    });
    expect(getProductCapabilityProjection().enabled).not.toContain(
      "integration.external_result",
    );
  });
});
