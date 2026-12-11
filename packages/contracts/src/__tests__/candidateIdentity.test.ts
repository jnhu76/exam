import { describe, expect, it } from "vitest";
import { CandidateSchema } from "../candidate.js";

/**
 * ADR-030 D2 / Q5-a wire contract: `candidate_profiles.user_id` is nullable,
 * so the candidate DTO's `userId` must be nullable too. The account-source
 * default list always emits a UUID; a roster-source profile before binding
 * emits null.
 */
const base = {
  id: "6f0c1d3e-8a2b-4c5d-9e7f-102132435465",
  organizationId: "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
  fields: {},
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

describe("CandidateSchema — optional account binding", () => {
  it("accepts a null userId (unbound roster profile)", () => {
    expect(CandidateSchema.safeParse({ ...base, userId: null }).success).toBe(
      true,
    );
  });

  it("accepts a UUID userId (bound account regression)", () => {
    expect(
      CandidateSchema.safeParse({
        ...base,
        userId: "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
      }).success,
    ).toBe(true);
  });

  it("rejects a missing userId key (the DTO always carries the binding fact)", () => {
    expect(CandidateSchema.safeParse(base).success).toBe(false);
  });
});
