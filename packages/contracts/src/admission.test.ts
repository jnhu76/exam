import { describe, expect, it } from "vitest";
import {
  AdmissionConsoleCredentialSchema,
  IssueAdmissionCredentialRequestSchema,
  IssuedAdmissionCredentialSchema,
} from "./admission.js";

/**
 * ADR-031 D2.3/D13 wire contracts (#645, C3.2a): one issue command with two
 * provenance branches (roster / provisional), and read models that no longer
 * assume every credential belongs to a roster entry.
 */

const EXAM_ID = "11111111-1111-4111-8111-111111111111";
const CREDENTIAL_ID = "22222222-2222-4222-8222-222222222222";
const ROSTER_ENTRY_ID = "33333333-3333-4333-8333-333333333333";
const ISSUED_AT = "2026-06-01T09:00:00.000Z";
const EXPIRES_AT = "2026-06-01T10:00:00.000Z";

describe("IssueAdmissionCredentialRequestSchema (ADR-031 D2.3)", () => {
  it("keeps the roster branch as the unchanged three-field command", () => {
    const parsed = IssueAdmissionCredentialRequestSchema.parse({
      rosterEntryId: ROSTER_ENTRY_ID,
      operationId: "op-roster-0001",
      ttlSeconds: 600,
    });

    expect(parsed).toEqual({
      rosterEntryId: ROSTER_ENTRY_ID,
      operationId: "op-roster-0001",
      ttlSeconds: 600,
    });
  });

  it("accepts the provisional branch discriminated by kind", () => {
    const parsed = IssueAdmissionCredentialRequestSchema.parse({
      kind: "provisional",
      operationId: "op-provisional-0001",
      ttlSeconds: 600,
    });

    expect(parsed).toEqual({
      kind: "provisional",
      operationId: "op-provisional-0001",
      ttlSeconds: 600,
    });
  });

  it("rejects any explicit kind other than provisional", () => {
    for (const kind of ["roster", "federated", "account"] as const) {
      const result = IssueAdmissionCredentialRequestSchema.safeParse({
        kind,
        rosterEntryId: ROSTER_ENTRY_ID,
        operationId: "op-bad-kind-0001",
        ttlSeconds: 600,
      });
      expect(result.success, `kind=${kind} must be rejected`).toBe(false);
    }
  });
});

describe("IssuedAdmissionCredentialSchema (ADR-031 D13)", () => {
  it("keeps the roster-shaped response unchanged", () => {
    const parsed = IssuedAdmissionCredentialSchema.parse({
      credentialId: CREDENTIAL_ID,
      examId: EXAM_ID,
      rosterEntryId: ROSTER_ENTRY_ID,
      expiresAt: EXPIRES_AT,
      token: "raw-token-delivered-once",
      newlyIssued: true,
    });

    expect(parsed.rosterEntryId).toBe(ROSTER_ENTRY_ID);
  });

  it("represents a provisional credential with a null roster locator", () => {
    const parsed = IssuedAdmissionCredentialSchema.parse({
      credentialId: CREDENTIAL_ID,
      examId: EXAM_ID,
      rosterEntryId: null,
      expiresAt: EXPIRES_AT,
      token: "raw-token-delivered-once",
      newlyIssued: true,
    });

    expect(parsed.rosterEntryId).toBeNull();
  });
});

describe("AdmissionConsoleCredentialSchema (ADR-031 D13)", () => {
  function credential(
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      credentialId: CREDENTIAL_ID,
      rosterEntryId: ROSTER_ENTRY_ID,
      source: "roster",
      status: "issued",
      issuedAt: ISSUED_AT,
      expiresAt: EXPIRES_AT,
      consumedAt: null,
      revokedAt: null,
      ...overrides,
    };
  }

  it("keeps roster provenance on a rostered credential", () => {
    const parsed = AdmissionConsoleCredentialSchema.parse(credential());
    expect(parsed.source).toBe("roster");
    expect(parsed.rosterEntryId).toBe(ROSTER_ENTRY_ID);
  });

  it("carries the derived provisional source and a null roster locator", () => {
    const parsed = AdmissionConsoleCredentialSchema.parse(
      credential({ rosterEntryId: null, source: "provisional" }),
    );
    expect(parsed.rosterEntryId).toBeNull();
    expect(parsed.source).toBe("provisional");
  });

  it("requires the derived source on every credential row", () => {
    const withoutSource = credential();
    delete withoutSource.source;
    expect(() =>
      AdmissionConsoleCredentialSchema.parse(withoutSource),
    ).toThrow();
  });
});
