import { describe, it, expect } from "vitest";
import {
  CANDIDATE_ACTOR_PREFIX,
  createCandidateActorId,
  isCandidateActorId,
  parseCandidateActorId,
} from "./candidateActorId.js";

// Fixed UUID literals keep this package's typecheck free of Node builtins.
const candidateId = "6f0c1d3e-8a2b-4c5d-9e7f-102132435465";
const orgId = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const otherOrgId = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";

describe("candidateActorId — construct", () => {
  it("mints candidate:<uuid> for a UUID candidate id", () => {
    expect(createCandidateActorId(candidateId)).toBe(
      `${CANDIDATE_ACTOR_PREFIX}${candidateId}`,
    );
  });

  it("rejects a non-UUID candidate id (never an untracked actor)", () => {
    expect(() => createCandidateActorId("not-a-uuid")).toThrow(
      /expected a UUID/,
    );
    expect(() => createCandidateActorId("")).toThrow(/expected a UUID/);
    expect(() =>
      createCandidateActorId(`${CANDIDATE_ACTOR_PREFIX}${candidateId}`),
    ).toThrow(/expected a UUID/);
  });
});

describe("candidateActorId — parse", () => {
  it("parses a matching actor and candidate organization", () => {
    expect(
      parseCandidateActorId(`${CANDIDATE_ACTOR_PREFIX}${candidateId}`, {
        candidateOrganizationId: orgId,
        organizationId: orgId,
      }),
    ).toEqual({
      candidateId,
      actorId: `${CANDIDATE_ACTOR_PREFIX}${candidateId}`,
    });
  });

  it("rejects a non-candidate namespace", () => {
    expect(() =>
      parseCandidateActorId(`system:deadline-scanner`, {
        candidateOrganizationId: orgId,
        organizationId: orgId,
      }),
    ).toThrow(/not in the candidate:/);
  });

  it("rejects a malformed candidate suffix", () => {
    expect(() =>
      parseCandidateActorId(`${CANDIDATE_ACTOR_PREFIX}not-a-uuid`, {
        candidateOrganizationId: orgId,
        organizationId: orgId,
      }),
    ).toThrow(/malformed candidate id/);
  });

  it("rejects a cross-organization candidate actor", () => {
    expect(() =>
      parseCandidateActorId(`${CANDIDATE_ACTOR_PREFIX}${candidateId}`, {
        candidateOrganizationId: otherOrgId,
        organizationId: orgId,
      }),
    ).toThrow(/organization mismatch/);
  });

  it("rejects an empty organization anchor", () => {
    expect(() =>
      parseCandidateActorId(`${CANDIDATE_ACTOR_PREFIX}${candidateId}`, {
        candidateOrganizationId: "",
        organizationId: orgId,
      }),
    ).toThrow(/requires both organizations/);
  });
});

describe("candidateActorId — type guard", () => {
  it("accepts only prefix + UUID shaped values", () => {
    expect(isCandidateActorId(`candidate:${candidateId}`)).toBe(true);
    expect(isCandidateActorId("candidate:abc")).toBe(false);
    expect(isCandidateActorId(`system:${candidateId}`)).toBe(false);
  });
});
