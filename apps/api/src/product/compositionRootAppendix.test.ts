import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resetRuntimeConfigForTest } from "../config/runtimeConfig.js";
import {
  getProductCapabilityProjection,
  getResolvedProductConfiguration,
  resetResolvedProductConfigurationForTest,
} from "./compositionRoot.js";

/**
 * #645 / ADR-030 D7 deployment-preset ruling (option (b)): the deployment's
 * single bootstrap append input, `PRODUCT_CAPABILITIES_APPEND`, read by the
 * composition root and judged by the one domain resolver module. The FIRST
 * accessor is the startup gate (server.ts resolves before listening), so an
 * invalid entry fails startup naming the offending item. Expected values are
 * hardcoded literals (no same-source oracle); the controlled seam mirrors
 * `resetRuntimeConfigForTest` — production resolution is untouched and there
 * is no runtime write path: the only way a change takes effect is the next
 * server start (bootstrap re-read).
 */
describe("bootstrap capability append channel (#645 / ADR-030 D7)", () => {
  const ORIGINAL_PRESET = process.env.PRODUCT_PRESET;
  const ORIGINAL_APPEND = process.env.PRODUCT_CAPABILITIES_APPEND;

  function useDeploymentEnv(
    preset: string | undefined,
    append: string | undefined,
  ): void {
    if (preset === undefined) {
      delete process.env.PRODUCT_PRESET;
    } else {
      process.env.PRODUCT_PRESET = preset;
    }
    if (append === undefined) {
      delete process.env.PRODUCT_CAPABILITIES_APPEND;
    } else {
      process.env.PRODUCT_CAPABILITIES_APPEND = append;
    }
    resetRuntimeConfigForTest();
    resetResolvedProductConfigurationForTest();
  }

  beforeAll(() => {
    useDeploymentEnv(undefined, undefined);
  });

  afterAll(() => {
    useDeploymentEnv(ORIGINAL_PRESET, ORIGINAL_APPEND);
  });

  it("keeps the presets' defaults when nothing is appended", () => {
    const resolved = getResolvedProductConfiguration();
    expect(resolved.allows("admission.roster")).toBe(false);
    expect(resolved.allows("attempt.single_device")).toBe(false);
    // ADR-031 D11.1: the newly registered provisional capability is not
    // in any preset default and does not appear in the public projection
    // unless the deployment appends it.
    expect(resolved.allows("admission.provisional")).toBe(false);
    expect(getProductCapabilityProjection().enabled).not.toContain(
      "admission.provisional",
    );
  });

  it("appends provisional admission on its own (independent group)", () => {
    useDeploymentEnv(undefined, "admission.provisional");

    const resolved = getResolvedProductConfiguration();
    expect(resolved.presentation).toBe("standard");
    expect(resolved.allows("admission.provisional")).toBe(true);
    // The roster pair stays off: provisional is its own append group.
    expect(resolved.allows("admission.roster")).toBe(false);
    expect(resolved.allows("attempt.single_device")).toBe(false);
    expect(resolved.enabled).toEqual([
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
      "admission.provisional",
      "result.publication",
      "operator.monitoring",
    ]);
  });

  it("still requires the roster pair when provisional is appended alongside one half", () => {
    useDeploymentEnv(undefined, "admission.provisional,admission.roster");
    expect(() => getResolvedProductConfiguration()).toThrow(
      /missing: attempt\.single_device/,
    );

    useDeploymentEnv(undefined, "admission.provisional,attempt.single_device");
    expect(() => getResolvedProductConfiguration()).toThrow(
      /missing: admission\.roster/,
    );
  });

  it("appends the declared pair on top of Standard (preset unset)", () => {
    useDeploymentEnv(undefined, "admission.roster,attempt.single_device");

    const resolved = getResolvedProductConfiguration();
    expect(resolved.presentation).toBe("standard");
    expect(resolved.allows("admission.roster")).toBe(true);
    expect(resolved.allows("attempt.single_device")).toBe(true);
    expect(resolved.enabled).toEqual([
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

    // Web and API consume the SAME resolution: the public-config projection
    // (what apps/web validates and prunes with) is the resolved instance's
    // projection, not a second list.
    expect(getProductCapabilityProjection()).toEqual({
      revision: 1,
      presentation: "standard",
      enabled: [...resolved.enabled],
    });
  });

  it("appends the declared pair on top of Minimal", () => {
    useDeploymentEnv("minimal", "admission.roster,attempt.single_device");

    const resolved = getResolvedProductConfiguration();
    expect(resolved.presentation).toBe("minimal");
    expect(resolved.allows("admission.roster")).toBe(true);
    expect(resolved.allows("attempt.single_device")).toBe(true);
    expect(resolved.enabled).toEqual([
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

  it("takes effect only through bootstrap re-read (no runtime write channel)", () => {
    useDeploymentEnv(undefined, "admission.roster,attempt.single_device");
    expect(getResolvedProductConfiguration().allows("admission.roster")).toBe(
      true,
    );

    // "Removing the configuration" — the R2 rehearsal input — only changes
    // the next boot's resolution; nothing in the running process mutates it.
    useDeploymentEnv(undefined, undefined);
    const resolved = getResolvedProductConfiguration();
    expect(resolved.allows("admission.roster")).toBe(false);
    expect(resolved.allows("attempt.single_device")).toBe(false);
  });

  it("fails startup resolution on a single-item declaration, naming the missing counterpart", () => {
    useDeploymentEnv(undefined, "admission.roster");
    expect(() => getResolvedProductConfiguration()).toThrow(
      /must declare admission\.roster and attempt\.single_device together \(missing: attempt\.single_device\)/,
    );
  });

  it("fails startup resolution on an unknown entry, naming the offender", () => {
    useDeploymentEnv(
      undefined,
      "admission.roster,attempt.single_device,admission.federated",
    );
    expect(() => getResolvedProductConfiguration()).toThrow(
      /Unknown or future product capability in the append list: "admission\.federated"/,
    );
  });

  it("keeps federated launch unknown even when provisional is appended (D11.1)", () => {
    useDeploymentEnv(undefined, "admission.provisional,admission.federated");
    expect(() => getResolvedProductConfiguration()).toThrow(
      /Unknown or future product capability in the append list: "admission\.federated"/,
    );
  });

  it("fails startup resolution on a catalog entry that is not open for append", () => {
    useDeploymentEnv(
      undefined,
      "admission.roster,attempt.single_device,grading.manual",
    );
    expect(() => getResolvedProductConfiguration()).toThrow(
      /"grading\.manual" is in the catalog but not open for bootstrap append/,
    );
  });

  it("fails startup resolution on a duplicate entry, naming the duplicated value", () => {
    useDeploymentEnv(
      undefined,
      "admission.roster,attempt.single_device,admission.roster",
    );
    expect(() => getResolvedProductConfiguration()).toThrow(
      /Duplicate product capability in the append list: "admission\.roster"/,
    );
  });
});
