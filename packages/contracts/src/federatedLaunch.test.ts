import { describe, expect, it } from "vitest";
import { errorMessages, isErrorCode } from "./messageRegistry.js";

/**
 * ADR-031 D4.1/D7/D13 (#645, C4.4): the federated launch wire contract.
 * The endpoint is POST /federation/launch (public), body `{ grant }`,
 * response `{ launched: true, examId }`, and the two new error codes are
 * registered in the message registry — "未登记即视为未实现" (D13).
 *
 * The schema module does not exist yet (Mode D has zero product code), so
 * the schema tests resolve it with a dynamic import: the red failure is the
 * missing contract itself, and the import resolves unchanged once
 * `federatedLaunch.ts` lands.
 */

async function federatedLaunchModule(): Promise<{
  FederatedLaunchRequestSchema: {
    parse: (v: unknown) => unknown;
    safeParse: (v: unknown) => { success: boolean };
  };
  FederatedLaunchResponseSchema: {
    parse: (v: unknown) => unknown;
    safeParse: (v: unknown) => { success: boolean };
  };
}> {
  return (await import("./federatedLaunch.js")) as never;
}

describe("FederatedLaunchRequestSchema (ADR-031 D4.1 :1002, D7 :1247)", () => {
  it("accepts exactly `{ grant }` and bounds the grant at 8192 characters", async () => {
    const { FederatedLaunchRequestSchema } = await federatedLaunchModule();
    expect(
      FederatedLaunchRequestSchema.parse({ grant: "g".repeat(8192) }),
    ).toEqual({
      grant: "g".repeat(8192),
    });
    expect(
      FederatedLaunchRequestSchema.parse({ grant: "aaa.bbb.ccc" }),
    ).toEqual({
      grant: "aaa.bbb.ccc",
    });
  });

  it("rejects a grant over the 8192-character verification input bound", async () => {
    const { FederatedLaunchRequestSchema } = await federatedLaunchModule();
    expect(
      FederatedLaunchRequestSchema.safeParse({ grant: "g".repeat(8193) })
        .success,
    ).toBe(false);
  });

  it("rejects a missing grant and extra keys (JSON body only)", async () => {
    const { FederatedLaunchRequestSchema } = await federatedLaunchModule();
    expect(FederatedLaunchRequestSchema.safeParse({}).success).toBe(false);
    expect(
      FederatedLaunchRequestSchema.safeParse({
        grant: "aaa.bbb.ccc",
        token: "smuggled",
      }).success,
    ).toBe(false);
  });
});

describe("FederatedLaunchResponseSchema (ADR-031 D7 :1247-1248)", () => {
  it("accepts `{ launched: true, examId }`", async () => {
    const { FederatedLaunchResponseSchema } = await federatedLaunchModule();
    expect(
      FederatedLaunchResponseSchema.parse({
        launched: true,
        examId: "11111111-1111-4111-8111-111111111111",
      }),
    ).toEqual({
      launched: true,
      examId: "11111111-1111-4111-8111-111111111111",
    });
  });

  it("rejects a missing examId, a non-true launched flag and extra keys", async () => {
    const { FederatedLaunchResponseSchema } = await federatedLaunchModule();
    expect(
      FederatedLaunchResponseSchema.safeParse({ launched: true }).success,
    ).toBe(false);
    expect(
      FederatedLaunchResponseSchema.safeParse({
        launched: false,
        examId: "11111111-1111-4111-8111-111111111111",
      }).success,
    ).toBe(false);
    expect(
      FederatedLaunchResponseSchema.safeParse({
        launched: true,
        examId: "11111111-1111-4111-8111-111111111111",
        sessionToken: "cookie-only delivery forbids this",
      }).success,
    ).toBe(false);
  });
});

describe("federated launch error codes in the message registry (ADR-031 D13 :2041-2047)", () => {
  it("registers LAUNCH_GRANT_INVALID with the frozen compatibility copy", () => {
    expect(isErrorCode("LAUNCH_GRANT_INVALID")).toBe(true);
    // D4.2 :1029-1030 pins the single opaque message; the browser renders
    // its own i18n text, the server registry is the zh-CN default.
    expect(errorMessages.LAUNCH_GRANT_INVALID).toBe(
      "启动链接无效或已过期，请回到发起系统重新进入",
    );
  });

  it("registers EXTERNAL_IDENTITY_CONFLICT", () => {
    expect(isErrorCode("EXTERNAL_IDENTITY_CONFLICT")).toBe(true);
    expect(typeof errorMessages.EXTERNAL_IDENTITY_CONFLICT).toBe("string");
  });

  it("registers INTEGRATION_UNAUTHORIZED as the Pull auth-failure code (D8.6 :1754-1756, D13 :2055-2062, #645 C5.9)", () => {
    // The Pull route slice consumes this code: unknown issuer, disabled
    // issuer, key mismatch and digest multi-hit all return the same-shape
    // 401, so the registry entry is the "未登记即视为未实现" gate (D13).
    expect(isErrorCode("INTEGRATION_UNAUTHORIZED")).toBe(true);
    expect(typeof errorMessages.INTEGRATION_UNAUTHORIZED).toBe("string");
  });
});
