import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateKeyPairSync } from "node:crypto";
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
  // The ADR-031 D3.1 deployment prerequisites (federation audience +
  // transport-policy origin) are read by the runtime-config layer whenever
  // the append contains admission.federated; tests that exercise that slice
  // set them explicitly and the suite restores the entry values. The
  // external-result slice (PR-5, D3.1 :870-873) reads its signing leaves +
  // allowed-networks leaf the same way whenever the append contains
  // integration.external_result.
  const ORIGINAL_FEDERATION_AUDIENCE = process.env.FEDERATION_AUDIENCE;
  const ORIGINAL_PUBLIC_WEB_ORIGIN = process.env.PUBLIC_WEB_ORIGIN;
  const ORIGINAL_EXTERNAL_RESULT_SIGNING_PRIVATE_KEY =
    process.env.EXTERNAL_RESULT_SIGNING_PRIVATE_KEY;
  const ORIGINAL_EXTERNAL_RESULT_SIGNING_ALGORITHM =
    process.env.EXTERNAL_RESULT_SIGNING_ALGORITHM;
  const ORIGINAL_EXTERNAL_RESULT_SIGNING_KID =
    process.env.EXTERNAL_RESULT_SIGNING_KID;
  const ORIGINAL_EXTERNAL_RESULT_WEBHOOK_ALLOWED_CIDRS =
    process.env.EXTERNAL_RESULT_WEBHOOK_ALLOWED_CIDRS;

  // The D3.1 external-result signing prerequisites: a throwaway test-only
  // RSA key (never a real deployment secret), a closed-set algorithm and a
  // kid, mirroring the launchGrant.test.ts keypair fixture idiom.
  const EXTERNAL_RESULT_RSA_KEY = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const TEST_SIGNING_PRIVATE_KEY = EXTERNAL_RESULT_RSA_KEY.privateKey.export({
    type: "pkcs8",
    format: "pem",
  }) as string;
  const TEST_SIGNING_KID = "exam-result-key-2026-12";

  function setExternalResultSigningEnv(): void {
    process.env.EXTERNAL_RESULT_SIGNING_PRIVATE_KEY = TEST_SIGNING_PRIVATE_KEY;
    process.env.EXTERNAL_RESULT_SIGNING_ALGORITHM = "RS256";
    process.env.EXTERNAL_RESULT_SIGNING_KID = TEST_SIGNING_KID;
  }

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

  function restoreEntryEnv(): void {
    for (const [key, value] of [
      ["PRODUCT_PRESET", ORIGINAL_PRESET],
      ["PRODUCT_CAPABILITIES_APPEND", ORIGINAL_APPEND],
      ["FEDERATION_AUDIENCE", ORIGINAL_FEDERATION_AUDIENCE],
      ["PUBLIC_WEB_ORIGIN", ORIGINAL_PUBLIC_WEB_ORIGIN],
      [
        "EXTERNAL_RESULT_SIGNING_PRIVATE_KEY",
        ORIGINAL_EXTERNAL_RESULT_SIGNING_PRIVATE_KEY,
      ],
      [
        "EXTERNAL_RESULT_SIGNING_ALGORITHM",
        ORIGINAL_EXTERNAL_RESULT_SIGNING_ALGORITHM,
      ],
      ["EXTERNAL_RESULT_SIGNING_KID", ORIGINAL_EXTERNAL_RESULT_SIGNING_KID],
      [
        "EXTERNAL_RESULT_WEBHOOK_ALLOWED_CIDRS",
        ORIGINAL_EXTERNAL_RESULT_WEBHOOK_ALLOWED_CIDRS,
      ],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetRuntimeConfigForTest();
    resetResolvedProductConfigurationForTest();
  }

  beforeAll(() => {
    useDeploymentEnv(undefined, undefined);
  });

  afterAll(() => {
    restoreEntryEnv();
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

  it("fails startup resolution on the external-result append without its D3.1 signing prerequisites, naming the missing leaf", () => {
    // integration.external_result left the "unknown or future" negative when
    // the PR-5 slice registered it (ADR-031 D11.1); the startup gate now
    // fails on the D3.1 :870-871 configuration prerequisites instead — the
    // signing private key / algorithm / kid must all be present when the
    // capability is appended, whatever else the append declares.
    for (const key of [
      "EXTERNAL_RESULT_SIGNING_PRIVATE_KEY",
      "EXTERNAL_RESULT_SIGNING_ALGORITHM",
      "EXTERNAL_RESULT_SIGNING_KID",
    ]) {
      delete process.env[key];
    }
    useDeploymentEnv(
      undefined,
      "admission.roster,attempt.single_device,integration.external_result",
    );
    expect(() => getResolvedProductConfiguration()).toThrow(
      /EXTERNAL_RESULT_SIGNING_PRIVATE_KEY/,
    );
  });

  it("appends the external-result capability together with federated admission, other capabilities staying off (D11.1 / #645 PR-5)", () => {
    // The D3.1 prerequisites of BOTH slices: the federation audience +
    // transport origin and the external-result signing leaves satisfy the
    // runtime-config guards, so the composition root resolves with the
    // capability enabled (EXSEM-19: the append channel is the only way it
    // reaches a deployment).
    process.env.FEDERATION_AUDIENCE = "https://issuer.example";
    process.env.PUBLIC_WEB_ORIGIN = "http://localhost:3000";
    setExternalResultSigningEnv();
    useDeploymentEnv(
      undefined,
      "admission.federated,integration.external_result",
    );
    try {
      const resolved = getResolvedProductConfiguration();
      expect(resolved.presentation).toBe("standard");
      expect(resolved.allows("admission.federated")).toBe(true);
      expect(resolved.allows("integration.external_result")).toBe(true);
      // Both new capabilities are their own append channels: the roster
      // pair and provisional admission stay off.
      expect(resolved.allows("admission.roster")).toBe(false);
      expect(resolved.allows("attempt.single_device")).toBe(false);
      expect(resolved.allows("admission.provisional")).toBe(false);
      expect(getProductCapabilityProjection().enabled).toContain(
        "integration.external_result",
      );
    } finally {
      restoreEntryEnv();
    }
  });

  it("fails startup resolution when integration.external_result is appended without admission.federated, naming the dependency (D11.1)", () => {
    // With the signing prerequisites satisfied the vocabulary and config
    // gates pass, and the ONE domain resolver fails closed on the merged
    // final set — external_result cannot stand alone without federated.
    setExternalResultSigningEnv();
    useDeploymentEnv(undefined, "integration.external_result");
    try {
      expect(() => getResolvedProductConfiguration()).toThrow(
        /admission\.federated/,
      );
    } finally {
      restoreEntryEnv();
    }
  });

  it("appends federated admission on its own (D11.1 / #645 PR-4 runtime slice)", () => {
    // The D3.1 deployment prerequisites: a federation audience and a
    // loopback canonical origin satisfy the runtime-config guard, so the
    // composition root resolves with the capability enabled (EXSEM-19: the
    // append channel is the only way it reaches a deployment).
    process.env.FEDERATION_AUDIENCE = "https://issuer.example";
    process.env.PUBLIC_WEB_ORIGIN = "http://localhost:3000";
    useDeploymentEnv(undefined, "admission.federated");
    try {
      const resolved = getResolvedProductConfiguration();
      expect(resolved.presentation).toBe("standard");
      expect(resolved.allows("admission.federated")).toBe(true);
      // Federated launch is its own append group: the roster pair and
      // provisional admission stay off.
      expect(resolved.allows("admission.roster")).toBe(false);
      expect(resolved.allows("attempt.single_device")).toBe(false);
      expect(resolved.allows("admission.provisional")).toBe(false);
      expect(getProductCapabilityProjection().enabled).toContain(
        "admission.federated",
      );
    } finally {
      restoreEntryEnv();
    }
  });

  it("appends federated admission together with provisional admission (D11.1)", () => {
    process.env.FEDERATION_AUDIENCE = "https://issuer.example";
    process.env.PUBLIC_WEB_ORIGIN = "http://localhost:3000";
    useDeploymentEnv(undefined, "admission.provisional,admission.federated");
    try {
      const resolved = getResolvedProductConfiguration();
      expect(resolved.allows("admission.federated")).toBe(true);
      expect(resolved.allows("admission.provisional")).toBe(true);
      expect(resolved.allows("admission.roster")).toBe(false);
    } finally {
      restoreEntryEnv();
    }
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
