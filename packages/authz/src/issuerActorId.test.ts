import { describe, it, expect } from "vitest";
import {
  ISSUER_ACTOR_PREFIX,
  createIssuerActorId,
  isIssuerActorId,
  parseIssuerActorId,
} from "./issuerActorId.js";

// ADR-031 D12 (:1902-1906): the issuer is the second non-`users` audit
// subject, isomorphic to candidateActorId — branded type, unique constructor,
// and an organization-asserting parser that throws out of bounds. It is the
// only legitimate actor for `integration.jit.provision` (D6 :1233-1236); a
// candidate-self-asserted or staff identity must never stand in for it.
// Fixed UUID literals keep this package's typecheck free of Node builtins.
const issuerId = "7c1d2e3f-8a4b-4c5d-9e7f-102132435465";
const orgId = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const otherOrgId = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";

describe("issuerActorId — construct", () => {
  it("mints issuer:<uuid> for a UUID issuer id", () => {
    expect(createIssuerActorId(issuerId)).toBe(
      `${ISSUER_ACTOR_PREFIX}${issuerId}`,
    );
  });

  it("rejects a non-UUID issuer id (never an untracked actor)", () => {
    expect(() => createIssuerActorId("not-a-uuid")).toThrow(/expected a UUID/);
    expect(() => createIssuerActorId("")).toThrow(/expected a UUID/);
    expect(() =>
      createIssuerActorId(`${ISSUER_ACTOR_PREFIX}${issuerId}`),
    ).toThrow(/expected a UUID/);
  });
});

describe("issuerActorId — parse", () => {
  it("parses a matching actor and issuer organization", () => {
    expect(
      parseIssuerActorId(`issuer:${issuerId}`, {
        issuerOrganizationId: orgId,
        organizationId: orgId,
      }),
    ).toEqual({
      issuerId,
      actorId: `issuer:${issuerId}`,
    });
  });

  it("rejects a non-issuer namespace", () => {
    // candidate:/system: rows must never be reinterpreted as issuer actors.
    expect(() =>
      parseIssuerActorId(`candidate:${issuerId}`, {
        issuerOrganizationId: orgId,
        organizationId: orgId,
      }),
    ).toThrow(/not in the issuer:/);
    expect(() =>
      parseIssuerActorId("system:deadline-scanner", {
        issuerOrganizationId: orgId,
        organizationId: orgId,
      }),
    ).toThrow(/not in the issuer:/);
  });

  it("rejects a malformed issuer suffix", () => {
    expect(() =>
      parseIssuerActorId(`issuer:not-a-uuid`, {
        issuerOrganizationId: orgId,
        organizationId: orgId,
      }),
    ).toThrow(/malformed issuer id/);
  });

  it("rejects a cross-organization issuer actor", () => {
    expect(() =>
      parseIssuerActorId(`issuer:${issuerId}`, {
        issuerOrganizationId: otherOrgId,
        organizationId: orgId,
      }),
    ).toThrow(/organization mismatch/);
  });

  it("rejects an empty organization anchor", () => {
    expect(() =>
      parseIssuerActorId(`issuer:${issuerId}`, {
        issuerOrganizationId: "",
        organizationId: orgId,
      }),
    ).toThrow(/requires both organizations/);
  });
});

describe("issuerActorId — type guard", () => {
  it("accepts only prefix + UUID shaped values", () => {
    expect(isIssuerActorId(`issuer:${issuerId}`)).toBe(true);
    expect(isIssuerActorId("issuer:abc")).toBe(false);
    expect(isIssuerActorId(`candidate:${issuerId}`)).toBe(false);
    expect(isIssuerActorId(`system:${issuerId}`)).toBe(false);
  });
});
