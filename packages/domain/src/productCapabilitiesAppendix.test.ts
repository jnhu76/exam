import { describe, expect, it } from "vitest";
import {
  BOOTSTRAP_CAPABILITY_APPENDIX,
  MINIMAL_PRODUCT_CONFIGURATION,
  STANDARD_PRODUCT_CONFIGURATION,
  SUPPORTED_PRODUCT_CAPABILITIES,
  resolveBootstrapCapabilityAppendix,
  resolveDeploymentProductConfiguration,
} from "./productCapabilities.js";

/**
 * #645 / ADR-030 D7 deployment-preset ruling (2026-11-26, option (b)): the
 * bootstrap capability append channel — the deployment's ONLY explicit
 * configuration input beside the preset vocabulary. The domain module owns
 * the channel's validation (vocabulary, first-round pair,
 * declare-both-or-neither, duplicates); the final preset ⊕ appendix
 * combination is always judged by the ONE resolver, never by a second
 * authority. Expected values are pinned here as literals.
 */
describe("bootstrap capability appendix (#645 / ADR-030 D7 option (b))", () => {
  it("exposes exactly the first-round trial pair from the closed catalog", () => {
    expect(BOOTSTRAP_CAPABILITY_APPENDIX).toEqual([
      "admission.roster",
      "attempt.single_device",
    ]);
    for (const capability of BOOTSTRAP_CAPABILITY_APPENDIX) {
      expect(SUPPORTED_PRODUCT_CAPABILITIES).toContain(capability);
    }
  });

  it("resolves the declared pair in catalog order, independent of input order", () => {
    expect(
      resolveBootstrapCapabilityAppendix([
        "attempt.single_device",
        "admission.roster",
      ]),
    ).toEqual(["admission.roster", "attempt.single_device"]);
  });

  it("treats an empty list as no append", () => {
    expect(resolveBootstrapCapabilityAppendix([])).toEqual([]);
  });

  it("rejects structural violations", () => {
    expect(() =>
      resolveBootstrapCapabilityAppendix("admission.roster"),
    ).toThrow(/must be an array/);
    expect(() =>
      resolveBootstrapCapabilityAppendix([{ "0": "admission.roster" }]),
    ).toThrow(/must be strings/);
  });

  it("rejects an unknown or future capability, naming the offender", () => {
    expect(() =>
      resolveBootstrapCapabilityAppendix([
        "admission.roster",
        "attempt.single_device",
        "admission.federated",
      ]),
    ).toThrow(
      /Unknown or future product capability in the append list: "admission\.federated"/,
    );
  });

  it("rejects a catalog capability that is not open for bootstrap append", () => {
    expect(() =>
      resolveBootstrapCapabilityAppendix([
        "admission.roster",
        "attempt.single_device",
        "grading.manual",
      ]),
    ).toThrow(
      /"grading\.manual" is in the catalog but not open for bootstrap append/,
    );
    expect(() =>
      resolveBootstrapCapabilityAppendix(["admission.queue"]),
    ).toThrow(/not open for bootstrap append/);
  });

  it("rejects a duplicate entry, naming the duplicated value", () => {
    expect(() =>
      resolveBootstrapCapabilityAppendix([
        "admission.roster",
        "attempt.single_device",
        "admission.roster",
      ]),
    ).toThrow(
      /Duplicate product capability in the append list: "admission\.roster"/,
    );
  });

  it("rejects a single-item declaration, naming the missing counterpart", () => {
    expect(() =>
      resolveBootstrapCapabilityAppendix(["admission.roster"]),
    ).toThrow(
      /must declare admission\.roster and attempt\.single_device together \(missing: attempt\.single_device\)/,
    );
    expect(() =>
      resolveBootstrapCapabilityAppendix(["attempt.single_device"]),
    ).toThrow(/missing: admission\.roster/);
  });

  it("feeds the pair into the one resolver on top of either preset", () => {
    // The merge shape the composition root performs: preset defaults ⊕ the
    // validated appendix, then the ONE resolver judges the final combination.
    const appendix = resolveBootstrapCapabilityAppendix([
      "attempt.single_device",
      "admission.roster",
    ]);

    const standardPlusPair = resolveDeploymentProductConfiguration({
      ...STANDARD_PRODUCT_CONFIGURATION,
      enabled: [...STANDARD_PRODUCT_CONFIGURATION.enabled, ...appendix],
    });
    expect(standardPlusPair.presentation).toBe("standard");
    expect(standardPlusPair.allows("admission.roster")).toBe(true);
    expect(standardPlusPair.allows("attempt.single_device")).toBe(true);
    // Catalog-order projection of the merged set.
    expect(standardPlusPair.enabled).toEqual([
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
      "attempt.single_device",
      "result.publication",
      "operator.monitoring",
    ]);

    const minimalPlusPair = resolveDeploymentProductConfiguration({
      ...MINIMAL_PRODUCT_CONFIGURATION,
      enabled: [...MINIMAL_PRODUCT_CONFIGURATION.enabled, ...appendix],
    });
    expect(minimalPlusPair.presentation).toBe("minimal");
    expect(minimalPlusPair.allows("admission.roster")).toBe(true);
    expect(minimalPlusPair.allows("attempt.single_device")).toBe(true);
    expect(minimalPlusPair.enabled).toEqual([
      "question.single_choice",
      "question.true_false",
      "question.text_response",
      "grading.manual",
      "admission.account",
      "admission.roster",
      "attempt.single_device",
      "result.publication",
    ]);
  });
});
