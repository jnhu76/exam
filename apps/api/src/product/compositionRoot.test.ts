import { describe, expect, it } from "vitest";
import { STANDARD_PRODUCT_CONFIGURATION } from "@exam/domain";
import {
  getProductCapabilityProjection,
  getResolvedProductConfiguration,
} from "./compositionRoot.js";

describe("single server product composition root (#678 Phase 1)", () => {
  it("uses the same Standard instance on every read", () => {
    expect(getResolvedProductConfiguration()).toBe(
      getResolvedProductConfiguration(),
    );
    expect(getResolvedProductConfiguration().enabled).toEqual(
      STANDARD_PRODUCT_CONFIGURATION.enabled,
    );
  });

  it("projects only product availability (no RBAC, secrets or writable flags)", () => {
    const projection = getProductCapabilityProjection();
    expect(projection).toEqual({
      revision: 1,
      presentation: "standard",
      enabled: STANDARD_PRODUCT_CONFIGURATION.enabled,
    });
    expect(Object.keys(projection).sort()).toEqual([
      "enabled",
      "presentation",
      "revision",
    ]);
    projection.enabled.pop();
    expect(getProductCapabilityProjection().enabled).toEqual(
      STANDARD_PRODUCT_CONFIGURATION.enabled,
    );
  });
});
