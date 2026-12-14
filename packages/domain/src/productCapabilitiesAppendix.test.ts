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
 * the channel's validation (vocabulary, append groups, duplicates); the
 * final preset ⊕ appendix combination is always judged by the ONE resolver,
 * never by a second authority. Expected values are pinned here as literals.
 */
describe("bootstrap capability appendix (#645 / ADR-030 D7 option (b))", () => {
  it("exposes the trial pair plus the independently appendable provisional and federated admission", () => {
    expect(BOOTSTRAP_CAPABILITY_APPENDIX).toEqual([
      "admission.roster",
      "attempt.single_device",
      "admission.provisional",
      "admission.federated",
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

  it("resolves provisional admission on its own (group-wise pairing, ADR-031 D11.1)", () => {
    // #645 / ADR-031 D11.1: pairing is now per GROUP. Only the roster pair
    // requires its counterpart; provisional admission is independently
    // appendable.
    expect(
      resolveBootstrapCapabilityAppendix(["admission.provisional"]),
    ).toEqual(["admission.provisional"]);
  });

  it("resolves federated admission on its own (group-wise pairing, ADR-031 D11.1 / PR-4)", () => {
    // Federated launch belongs to NO append group: like provisional
    // admission, it is independently appendable and a single-member-less
    // group never triggers the pairing check. It depends on neither roster
    // nor single-device enablement.
    expect(resolveBootstrapCapabilityAppendix(["admission.federated"])).toEqual(
      ["admission.federated"],
    );
  });

  it("resolves federated admission together with the roster pair in catalog order", () => {
    expect(
      resolveBootstrapCapabilityAppendix([
        "admission.federated",
        "attempt.single_device",
        "admission.roster",
      ]),
    ).toEqual([
      "admission.roster",
      "admission.federated",
      "attempt.single_device",
    ]);
  });

  it("resolves provisional together with the full roster pair in catalog order", () => {
    expect(
      resolveBootstrapCapabilityAppendix([
        "admission.provisional",
        "attempt.single_device",
        "admission.roster",
      ]),
    ).toEqual([
      "admission.roster",
      "admission.provisional",
      "attempt.single_device",
    ]);
  });

  it("still enforces the roster pair when provisional is present", () => {
    // Provisional admission must not act as a substitute for the roster
    // counterpart, and the failure names the actual missing group member.
    expect(() =>
      resolveBootstrapCapabilityAppendix([
        "admission.provisional",
        "admission.roster",
      ]),
    ).toThrow(/missing: attempt\.single_device/);
    expect(() =>
      resolveBootstrapCapabilityAppendix([
        "admission.provisional",
        "attempt.single_device",
      ]),
    ).toThrow(/missing: admission\.roster/);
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
    // admission.federated left this negative when PR-4 registered it; the
    // external-result id stays future until PR-5 (ADR-031 D11.1).
    expect(() =>
      resolveBootstrapCapabilityAppendix([
        "admission.roster",
        "attempt.single_device",
        "integration.external_result",
      ]),
    ).toThrow(
      /Unknown or future product capability in the append list: "integration\.external_result"/,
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
