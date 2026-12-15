import { describe, expect, it } from "vitest";
import * as admissionContracts from "./admission.js";
import {
  AdmissionConsoleCredentialKindEnum,
  AdmissionConsoleCredentialSchema,
  AdmissionConsoleSessionSchema,
  AdmissionRecoveryApproveRequestSchema,
  AdmissionRecoveryRequestSchema,
  CandidateBindingResponseSchema,
  CandidateBindingTargetSchema,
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

describe("AdmissionConsoleSessionSchema (ADR-031 D2.5/D13)", () => {
  const SESSION_ID = "66666666-6666-4666-8666-666666666666";
  const PROFILE_ID = "77777777-7777-4777-8777-777777777777";

  function session(
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      sessionId: SESSION_ID,
      rosterEntryId: ROSTER_ENTRY_ID,
      candidateProfileId: PROFILE_ID,
      source: "roster",
      credentialId: CREDENTIAL_ID,
      candidateShortCode: "roster-77777777",
      boundAttemptId: null,
      status: "active",
      issuedAt: ISSUED_AT,
      expiresAt: EXPIRES_AT,
      revokedAt: null,
      ...overrides,
    };
  }

  it("projects a provisional session with a nullable roster locator", () => {
    const parsed = AdmissionConsoleSessionSchema.parse(
      session({
        rosterEntryId: null,
        source: "provisional",
        credentialId: CREDENTIAL_ID,
        candidateShortCode: "provisional-77777777",
      }),
    );
    expect(parsed).toMatchObject({
      sessionId: SESSION_ID,
      rosterEntryId: null,
      candidateProfileId: PROFILE_ID,
      source: "provisional",
      credentialId: CREDENTIAL_ID,
      candidateShortCode: "provisional-77777777",
    });
  });

  it("keeps the roster session shape and the credential id", () => {
    const parsed = AdmissionConsoleSessionSchema.parse(session());
    expect(parsed).toMatchObject({
      rosterEntryId: ROSTER_ENTRY_ID,
      source: "roster",
      credentialId: CREDENTIAL_ID,
    });
  });

  it("accepts a session without a granting credential row", () => {
    // The credential id is nullable for session shapes that have no
    // credential origin (e.g. the future federated launch grant).
    const parsed = AdmissionConsoleSessionSchema.parse(
      session({ credentialId: null }),
    );
    expect(parsed.credentialId).toBeNull();
  });
});

describe("candidate binding wire contracts (ADR-031 D2.6/D13)", () => {
  const PROFILE_ID = "44444444-4444-4444-8444-444444444444";
  const USER_ID = "55555555-5555-4555-8555-555555555555";
  const TICKET = `ticket-${"a".repeat(32)}`;

  it("carries the plaintext consumed ticket as an optional body field", () => {
    // The ticket is the ONLY proof that this anonymous profile's holder is
    // the person being bound (D2.6); it travels in the request body only.
    const withTicket = CandidateBindingTargetSchema.parse({
      userId: USER_ID,
      basis: "持票核验后绑定账号",
      token: TICKET,
    });
    expect(withTicket.token).toBe(TICKET);

    // Roster profiles keep the original two-field command shape.
    const withoutTicket = CandidateBindingTargetSchema.parse({
      userId: USER_ID,
      basis: "名册档案直接绑定",
    });
    expect(withoutTicket.userId).toBe(USER_ID);
    expect(withoutTicket).not.toHaveProperty("token");
  });

  it("projects all four profile sources on the binding response", () => {
    for (const source of [
      "account",
      "roster",
      "provisional",
      "federated",
    ] as const) {
      const parsed = CandidateBindingResponseSchema.parse({
        candidateProfileId: PROFILE_ID,
        userId: null,
        source,
      });
      expect(parsed.source, `source=${source}`).toBe(source);
    }
    // The enum stays closed: no new source can leak through the wire.
    expect(() =>
      CandidateBindingResponseSchema.parse({
        candidateProfileId: PROFILE_ID,
        userId: null,
        source: "external",
      }),
    ).toThrow();
  });
});

describe("AdmissionRecoveryRequestSchema two-branch selector (ADR-031 D2.7)", () => {
  const TOKEN = `recovery-ticket-${"a".repeat(32)}`;

  it("keeps the roster branch as the unchanged {examId, registrationKey} command", () => {
    const parsed = AdmissionRecoveryRequestSchema.parse({
      examId: EXAM_ID,
      registrationKey: "ROSTER-KEY-1",
    });
    expect(parsed).toEqual({
      examId: EXAM_ID,
      registrationKey: "ROSTER-KEY-1",
    });
  });

  it("accepts the provisional branch {examId, token} (body only)", () => {
    const parsed = AdmissionRecoveryRequestSchema.parse({
      examId: EXAM_ID,
      token: TOKEN,
    });
    expect(parsed).toEqual({ examId: EXAM_ID, token: TOKEN });
  });

  it("rejects a selector carrying both locators or an unknown key", () => {
    expect(
      AdmissionRecoveryRequestSchema.safeParse({
        examId: EXAM_ID,
        registrationKey: "ROSTER-KEY-1",
        token: TOKEN,
      }).success,
    ).toBe(false);
    expect(
      AdmissionRecoveryRequestSchema.safeParse({
        examId: EXAM_ID,
        token: TOKEN,
        sessionId: "99999999-9999-4999-8999-999999999999",
      }).success,
    ).toBe(false);
  });

  it("bounds the token branch like the redemption proof", () => {
    expect(
      AdmissionRecoveryRequestSchema.safeParse({
        examId: EXAM_ID,
        token: "short",
      }).success,
    ).toBe(false);
  });
});

describe("AdmissionRecoveryApproveRequestSchema (ADR-031 D2.7)", () => {
  it("requires exactly a verification basis", () => {
    const parsed = AdmissionRecoveryApproveRequestSchema.parse({
      verificationBasis: "考务现场核验持票人与新设备",
    });
    expect(parsed).toEqual({
      verificationBasis: "考务现场核验持票人与新设备",
    });
  });

  it("rejects a missing, blank-only or empty verification basis", () => {
    expect(AdmissionRecoveryApproveRequestSchema.safeParse({}).success).toBe(
      false,
    );
    expect(
      AdmissionRecoveryApproveRequestSchema.safeParse({
        verificationBasis: "",
      }).success,
    ).toBe(false);
    expect(
      AdmissionRecoveryApproveRequestSchema.safeParse({
        verificationBasis: "   ",
      }).success,
    ).toBe(false);
  });

  it("bounds the basis inside the audit metadata envelope and trims it", () => {
    // The 1_000-UNIT cap bounds UTF-8 bytes at 3_000 (three bytes per BMP
    // unit), which stays inside the audit writer's 4_096-byte envelope.
    expect(
      AdmissionRecoveryApproveRequestSchema.safeParse({
        verificationBasis: "a".repeat(1_000),
      }).success,
    ).toBe(true);
    expect(
      AdmissionRecoveryApproveRequestSchema.safeParse({
        verificationBasis: "中".repeat(1_000),
      }).success,
    ).toBe(true);
    expect(
      AdmissionRecoveryApproveRequestSchema.parse({
        verificationBasis: "  考务现场核验  ",
      }),
    ).toEqual({ verificationBasis: "考务现场核验" });
    expect(
      AdmissionRecoveryApproveRequestSchema.safeParse({
        verificationBasis: "a".repeat(1_001),
      }).success,
    ).toBe(false);
  });

  it("rejects sessionId: the operator cannot redirect the approval", () => {
    expect(
      AdmissionRecoveryApproveRequestSchema.safeParse({
        verificationBasis: "考务现场核验",
        sessionId: "99999999-9999-4999-8999-999999999999",
      }).success,
    ).toBe(false);
  });
});

describe("AdmissionConsoleCredentialKindEnum (ADR-031 D2.5/D3.2 :894, #645 C4.4)", () => {
  // The proctoring console list projects `admission_sessions` rows for ALL
  // three grant origins; a federated session row derives `kind =
  // 'federated'` (ADR-031 SI6), so the read-model enum must carry the value
  // or the console list 500s on the first federated admission.
  it("accepts the federated source alongside roster and provisional", () => {
    expect(
      AdmissionConsoleCredentialKindEnum.safeParse("federated").success,
    ).toBe(true);
    expect(AdmissionConsoleCredentialKindEnum.options).toContain("federated");
  });

  it("keeps the enum closed over the three admission origins", () => {
    expect([...AdmissionConsoleCredentialKindEnum.options].sort()).toEqual([
      "federated",
      "provisional",
      "roster",
    ]);
    expect(
      AdmissionConsoleCredentialKindEnum.safeParse("account").success,
    ).toBe(false);
  });
});

/**
 * Federated offline recovery handoff wire contracts (ADR-031 D7.1
 * :1463-1466/:1493-1494, D13 :2041-2045, #645 C4.7).
 *
 * The red indirection (`contractExport`) exists because the propose/confirm
 * schemas are the deliverable under test: the lookup must resolve to a
 * registered contract once the handoff channel lands, and must fail loudly
 * ("contract missing") until then.
 */

/** Crockford base32 excludes I, L, O, U (ADR-031 D7.1 :1464-1465). */
const HANDOFF_CODE = "AB2CD3EF4GH5JK6M";
const HANDOFF_PROFILE_ID = "88888888-8888-4888-8888-888888888888";
const HANDOFF_SESSION_ID = "99999999-9999-4999-8999-999999999999";
const HANDOFF_REQUEST_ID = "aaaaaaa1-0000-4000-8000-000000000001";
const HANDOFF_EXPIRES_AT = "2026-06-01T09:05:00.000Z";

interface ZodLike {
  parse: (input: unknown) => unknown;
  safeParse: (input: unknown) => { success: boolean };
}

function contractExport(name: string): unknown {
  return (admissionContracts as unknown as Record<string, unknown>)[name];
}

describe("AdmissionRecoveryRequestSchema federated handoff selector (ADR-031 D7.1, C4.7)", () => {
  it("accepts the third handoffCode selector and keeps the union exclusive", () => {
    // The union currently has only the roster + provisional members, so a
    // handoffCode selector is rejected today: this parse IS the red.
    const parsed = AdmissionRecoveryRequestSchema.parse({
      examId: EXAM_ID,
      handoffCode: HANDOFF_CODE,
    });
    expect(parsed).toEqual({ examId: EXAM_ID, handoffCode: HANDOFF_CODE });

    // The handoff selector is exclusive: it cannot carry another selector's
    // locator, and the 16-character one-time code keeps the token bounds.
    expect(
      AdmissionRecoveryRequestSchema.safeParse({
        examId: EXAM_ID,
        handoffCode: HANDOFF_CODE,
        token: `recovery-ticket-${"a".repeat(32)}`,
      }).success,
    ).toBe(false);
    expect(
      AdmissionRecoveryRequestSchema.safeParse({
        examId: EXAM_ID,
        handoffCode: HANDOFF_CODE,
        registrationKey: "ROSTER-KEY-1",
      }).success,
    ).toBe(false);
    expect(
      AdmissionRecoveryRequestSchema.safeParse({
        examId: EXAM_ID,
        handoffCode: "AB2CD3EF4GH5JK6",
      }).success,
    ).toBe(false);
    expect(
      AdmissionRecoveryRequestSchema.safeParse({
        examId: EXAM_ID,
        handoffCode: `${HANDOFF_CODE}X`,
      }).success,
    ).toBe(false);
  });
});

describe("federated handoff propose/confirm contracts (ADR-031 D7.1, D13 :2041-2045)", () => {
  const BASIS = "考生当面核验，身份由上游记录核对";

  it("exposes the proposal contract: session + profile locator with a basis", () => {
    const propose = contractExport(
      "AdmissionRecoveryHandoffProposeRequestSchema",
    ) as ZodLike | undefined;
    expect(
      propose,
      "D13 :2041-2045 requires the recovery-handoff propose schema in @exam/contracts",
    ).toBeDefined();

    expect(
      propose!.parse({
        candidateProfileId: HANDOFF_PROFILE_ID,
        sessionId: HANDOFF_SESSION_ID,
        verificationBasis: BASIS,
      }),
    ).toEqual({
      candidateProfileId: HANDOFF_PROFILE_ID,
      sessionId: HANDOFF_SESSION_ID,
      verificationBasis: BASIS,
    });
    // The operator cannot redirect the proposal: no missing locator and no
    // extra selector key.
    expect(
      propose!.safeParse({
        candidateProfileId: HANDOFF_PROFILE_ID,
        verificationBasis: BASIS,
      }).success,
    ).toBe(false);
    expect(
      propose!.safeParse({
        candidateProfileId: HANDOFF_PROFILE_ID,
        sessionId: HANDOFF_SESSION_ID,
        verificationBasis: "",
      }).success,
    ).toBe(false);
  });

  it("exposes the proposal response: locator, expiry and the ONE-TIME plaintext code", () => {
    const proposeResponse = contractExport(
      "AdmissionRecoveryHandoffProposeResponseSchema",
    ) as ZodLike | undefined;
    expect(
      proposeResponse,
      "D7.1 :1462 requires the plaintext handoff code to be returned exactly once",
    ).toBeDefined();

    expect(
      proposeResponse!.parse({
        requestId: HANDOFF_REQUEST_ID,
        expiresAt: HANDOFF_EXPIRES_AT,
        handoffCode: HANDOFF_CODE,
      }),
    ).toEqual({
      requestId: HANDOFF_REQUEST_ID,
      expiresAt: HANDOFF_EXPIRES_AT,
      handoffCode: HANDOFF_CODE,
    });
    // A proposal without the plaintext code cannot reach the operator.
    expect(
      proposeResponse!.safeParse({
        requestId: HANDOFF_REQUEST_ID,
        expiresAt: HANDOFF_EXPIRES_AT,
      }).success,
    ).toBe(false);
  });

  it("exposes the confirm contract: only a verification basis, sessionId unrepresentable", () => {
    const confirm = contractExport(
      "AdmissionRecoveryHandoffConfirmRequestSchema",
    ) as ZodLike | undefined;
    expect(
      confirm,
      "D7.1 :1467-1476 requires the recovery-handoff confirm schema in @exam/contracts",
    ).toBeDefined();

    expect(confirm!.parse({ verificationBasis: BASIS })).toEqual({
      verificationBasis: BASIS,
    });
    // The confirm body must not accept a session redirect (same rule as the
    // D2.7 approve body).
    expect(
      confirm!.safeParse({
        verificationBasis: BASIS,
        sessionId: HANDOFF_SESSION_ID,
      }).success,
    ).toBe(false);
    expect(confirm!.safeParse({}).success).toBe(false);
  });
});
