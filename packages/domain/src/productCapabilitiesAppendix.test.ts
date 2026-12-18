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
  it("exposes the trial pair plus the independently appendable provisional, federated and external-result capabilities", () => {
    expect(BOOTSTRAP_CAPABILITY_APPENDIX).toEqual([
      "admission.roster",
      "attempt.single_device",
      "admission.provisional",
      "admission.federated",
      "integration.external_result",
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

  it("resolves the external-result capability on its own (no append group, ADR-031 D11.1 / PR-5)", () => {
    // integration.external_result belongs to NO append group: like
    // provisional and federated admission it is independently appendable.
    // Its dependency on admission.federated is a RESOLVER-level judgment on
    // the merged final set (tested below), not a group pairing at this
    // vocabulary boundary.
    expect(
      resolveBootstrapCapabilityAppendix(["integration.external_result"]),
    ).toEqual(["integration.external_result"]);
  });

  it("resolves the external-result capability together with federated admission in catalog order", () => {
    expect(
      resolveBootstrapCapabilityAppendix([
        "integration.external_result",
        "admission.federated",
      ]),
    ).toEqual(["admission.federated", "integration.external_result"]);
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
    // admission.federated left this negative when PR-4 registered it and
    // integration.external_result left it when PR-5 registered it
    // (ADR-031 D11.1); a still-unregistered name keeps the oracle honest.
    expect(() =>
      resolveBootstrapCapabilityAppendix([
        "admission.roster",
        "attempt.single_device",
        "proctor.camera",
      ]),
    ).toThrow(
      /Unknown or future product capability in the append list: "proctor\.camera"/,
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

  it("resolves provisional admission on its own on either preset, leaving the other admission capabilities off (ADR-031 D11.1 / AC19)", () => {
    // Completes the 2 preset × 4 admission-item orthogonality grid at the
    // resolver level (roster pair above, external-result cells below):
    // appending provisional alone must not drag in any other admission
    // capability on either preset (AC19: admission mechanism orthogonal to
    // product preset).
    const appendix = resolveBootstrapCapabilityAppendix([
      "admission.provisional",
    ]);

    const standardResolved = resolveDeploymentProductConfiguration({
      ...STANDARD_PRODUCT_CONFIGURATION,
      enabled: [...STANDARD_PRODUCT_CONFIGURATION.enabled, ...appendix],
    });
    expect(standardResolved.presentation).toBe("standard");
    expect(standardResolved.allows("admission.provisional")).toBe(true);
    expect(standardResolved.allows("admission.roster")).toBe(false);
    expect(standardResolved.allows("attempt.single_device")).toBe(false);
    expect(standardResolved.allows("admission.federated")).toBe(false);

    const minimalResolved = resolveDeploymentProductConfiguration({
      ...MINIMAL_PRODUCT_CONFIGURATION,
      enabled: [...MINIMAL_PRODUCT_CONFIGURATION.enabled, ...appendix],
    });
    expect(minimalResolved.presentation).toBe("minimal");
    expect(minimalResolved.allows("admission.provisional")).toBe(true);
    expect(minimalResolved.allows("admission.roster")).toBe(false);
    expect(minimalResolved.allows("attempt.single_device")).toBe(false);
    expect(minimalResolved.allows("admission.federated")).toBe(false);
  });

  it("resolves federated admission on its own on either preset, leaving the other admission capabilities off (ADR-031 D11.1 / AC19)", () => {
    // The federated-alone column of the same grid: federated admission is
    // independently appendable and its one-directional dependency is judged
    // only when integration.external_result is present (cell below).
    const appendix = resolveBootstrapCapabilityAppendix([
      "admission.federated",
    ]);

    const standardResolved = resolveDeploymentProductConfiguration({
      ...STANDARD_PRODUCT_CONFIGURATION,
      enabled: [...STANDARD_PRODUCT_CONFIGURATION.enabled, ...appendix],
    });
    expect(standardResolved.presentation).toBe("standard");
    expect(standardResolved.allows("admission.federated")).toBe(true);
    expect(standardResolved.allows("admission.roster")).toBe(false);
    expect(standardResolved.allows("attempt.single_device")).toBe(false);
    expect(standardResolved.allows("admission.provisional")).toBe(false);

    const minimalResolved = resolveDeploymentProductConfiguration({
      ...MINIMAL_PRODUCT_CONFIGURATION,
      enabled: [...MINIMAL_PRODUCT_CONFIGURATION.enabled, ...appendix],
    });
    expect(minimalResolved.presentation).toBe("minimal");
    expect(minimalResolved.allows("admission.federated")).toBe(true);
    expect(minimalResolved.allows("admission.roster")).toBe(false);
    expect(minimalResolved.allows("attempt.single_device")).toBe(false);
    expect(minimalResolved.allows("admission.provisional")).toBe(false);
  });

  it("fails the final resolution when integration.external_result is appended without admission.federated, naming the dependency (ADR-031 D11.1)", () => {
    // D11.1 :1829-1831: the dependency is judged on the MERGED FINAL
    // capability set by the ONE resolver (the question.text_response →
    // grading.manual precedent), not at the vocabulary boundary — the
    // appendix resolves fine on its own and the merged combination fails
    // closed naming the missing dependency.
    const appendix = resolveBootstrapCapabilityAppendix([
      "integration.external_result",
    ]);

    const standardPlusExternalResult = () =>
      resolveDeploymentProductConfiguration({
        ...STANDARD_PRODUCT_CONFIGURATION,
        enabled: [...STANDARD_PRODUCT_CONFIGURATION.enabled, ...appendix],
      });
    expect(standardPlusExternalResult).toThrow(/admission\.federated/);

    const minimalPlusExternalResult = () =>
      resolveDeploymentProductConfiguration({
        ...MINIMAL_PRODUCT_CONFIGURATION,
        enabled: [...MINIMAL_PRODUCT_CONFIGURATION.enabled, ...appendix],
      });
    expect(minimalPlusExternalResult).toThrow(/admission\.federated/);
  });

  it("resolves the external-result capability only together with federated admission, on either preset (ADR-031 D11.1)", () => {
    // The dependency holds on the merged final set: appending BOTH ids
    // resolves under either preset; the roster pair and provisional stay
    // off (external_result is its own append channel, no group membership).
    const appendix = resolveBootstrapCapabilityAppendix([
      "admission.federated",
      "integration.external_result",
    ]);

    const standardResolved = resolveDeploymentProductConfiguration({
      ...STANDARD_PRODUCT_CONFIGURATION,
      enabled: [...STANDARD_PRODUCT_CONFIGURATION.enabled, ...appendix],
    });
    expect(standardResolved.allows("admission.federated")).toBe(true);
    expect(standardResolved.allows("integration.external_result")).toBe(true);
    expect(standardResolved.allows("admission.roster")).toBe(false);
    expect(standardResolved.allows("attempt.single_device")).toBe(false);
    expect(standardResolved.allows("admission.provisional")).toBe(false);

    const minimalResolved = resolveDeploymentProductConfiguration({
      ...MINIMAL_PRODUCT_CONFIGURATION,
      enabled: [...MINIMAL_PRODUCT_CONFIGURATION.enabled, ...appendix],
    });
    expect(minimalResolved.presentation).toBe("minimal");
    expect(minimalResolved.allows("integration.external_result")).toBe(true);
    expect(minimalResolved.allows("admission.federated")).toBe(true);
  });
});
