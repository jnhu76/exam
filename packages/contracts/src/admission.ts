import { z } from "zod";

/**
 * Roster admission & candidate binding wire contracts (ADR-030 D3 / D2,
 * #645, first slice: the STAFF command surface; per-exam enablement and the
 * candidate-facing redemption flow arrive with the S4-c/W3 slices).
 *
 * SECURITY INVARIANTS ON THIS SURFACE:
 * - The registration key is a LOCATOR (admission selector), never a secret
 *   and never a proof; it is safe to echo in responses and audit rows.
 * - The admission credential's RAW token appears exactly once, in the issue
 *   response of the operation that minted it (`token` null on an idempotent
 *   replay, which re-reveals nothing). Only its SHA-256 digest is stored.
 * - The binding basis (依据) is the operator's authorization statement and is
 *   part of the audit ledger; it is required on every binding command.
 */

// ── Roster entries (exam-scoped) ──────────────────────────────

/** Normalized by `normalizeRosterRegistrationKey` (@exam/domain) on write. */
export const RosterRegistrationKeySchema = z.string().min(1).max(100);

/**
 * Q10-a frozen enrollment snapshot: the minimal roster fields explaining
 * THIS admission, write-once at registration. Bounded by
 * `validateRosterSnapshot` (@exam/domain); the wire schema mirrors the
 * shape bound (field count and serialized size are judged at the command
 * boundary through the domain authority, not duplicated here).
 */
export const RosterSnapshotSchema = z.record(z.string(), z.unknown());

export const RosterEntryStatusEnum = z.enum([
  "registered",
  "claimed",
  "revoked",
]);

export const RosterEntrySchema = z.object({
  id: z.string().uuid(),
  examId: z.string().uuid(),
  registrationKey: RosterRegistrationKeySchema,
  snapshot: RosterSnapshotSchema,
  /**
   * The materialized candidate profile (S4-c owns the single materialization
   * entry); null while the entry is registered-but-not-materialized.
   */
  candidateProfileId: z.string().uuid().nullable(),
  status: RosterEntryStatusEnum,
  revokedAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
});

export const RegisterRosterEntryRequestSchema = z.object({
  registrationKey: RosterRegistrationKeySchema,
  snapshot: RosterSnapshotSchema,
});

export const UpdateRosterEntryRequestSchema = z.object({
  registrationKey: RosterRegistrationKeySchema,
});

// ── Admission credentials (exam-scoped) ──────────────────────────────

/**
 * Command identity for idempotent issue (ADR-013 discipline): the same
 * operationId returns the SAME credential instead of minting a second
 * token; the raw token is re-revealed only when newlyIssued.
 */
export const AdmissionCredentialOperationIdSchema = z.string().min(8).max(128);

/**
 * Credential TTL in seconds, server-time authoritative. The per-exam frozen
 * policy carrier is the S4-c slice's decision (per-exam enablement);
 * until then the operator bounds each credential explicitly.
 */
export const AdmissionCredentialTtlSecondsSchema = z
  .number()
  .int()
  .min(60)
  .max(86_400);

/**
 * Issue command has two provenance branches on the SAME exam-scoped endpoint
 * (ADR-031 D2.3): the roster branch keeps its original three-field wire
 * shape; the provisional branch is discriminated by `kind = 'provisional'`.
 * `kind` selects the validation branch only and is never a database column
 * (ADR-031 D2.2/SI6).
 */
export const RosterAdmissionCredentialIssueSchema = z
  .object({
    rosterEntryId: z.string().uuid(),
    operationId: AdmissionCredentialOperationIdSchema,
    ttlSeconds: AdmissionCredentialTtlSecondsSchema,
  })
  .strict();

export const ProvisionalAdmissionCredentialIssueSchema = z
  .object({
    kind: z.literal("provisional"),
    operationId: AdmissionCredentialOperationIdSchema,
    ttlSeconds: AdmissionCredentialTtlSecondsSchema,
  })
  .strict();

export const IssueAdmissionCredentialRequestSchema = z.union([
  RosterAdmissionCredentialIssueSchema,
  ProvisionalAdmissionCredentialIssueSchema,
]);

export type IssueAdmissionCredentialRequest = z.infer<
  typeof IssueAdmissionCredentialRequestSchema
>;

export const IssuedAdmissionCredentialSchema = z.object({
  credentialId: z.string().uuid(),
  examId: z.string().uuid(),
  /** Null for a provisional (unrostered) ticket (ADR-031 D13). */
  rosterEntryId: z.string().uuid().nullable(),
  expiresAt: z.string().datetime(),
  /**
   * The raw high-entropy token, returned EXACTLY ONCE by the operation that
   * minted it. Null on an idempotent replay: a retried command never
   * re-reveals an already-delivered credential.
   */
  token: z.string().nullable(),
  newlyIssued: z.boolean(),
});

export type IssuedAdmissionCredential = z.infer<
  typeof IssuedAdmissionCredentialSchema
>;

// ── Admission sessions (exam-scoped) ──────────────────────────────

/**
 * Session revocation is identified by id; the session token itself NEVER
 * appears on this surface (it lives only in the candidate browser's
 * HttpOnly cookie).
 */
export const AdmissionSessionIdParamsSchema = z.object({
  sessionId: z.string().uuid(),
});

// ── Candidate binding (candidate-scoped) ──────────────────────────────

/** The operator's authorization statement (依据) — part of the audit ledger. */
export const CandidateBindingBasisSchema = z.string().min(1).max(1_000);

export const CandidateBindingTargetSchema = z.object({
  userId: z.string().uuid(),
  basis: CandidateBindingBasisSchema,
  /**
   * ADR-031 D2.6: the holder's CONSUMED admission ticket (plaintext, body
   * only) proves that an anonymous provisional profile belongs to the person
   * being bound. Roster bind and claim do not use it; the command verifies
   * the digest, the consumed timestamp, and the session→profile link.
   */
  token: z.string().min(16).max(512).optional(),
});

export const CandidateBindingUnbindSchema = z.object({
  basis: CandidateBindingBasisSchema,
});

/**
 * Privileged correction (BOUND(A) → BOUND(B)): the reviewer must be a
 * DIFFERENT staff member from the operator (enforced at the command
 * boundary; both identities land in the audit row).
 */
export const CandidateBindingRebindSchema = z.object({
  userId: z.string().uuid(),
  basis: CandidateBindingBasisSchema,
  reviewerId: z.string().uuid(),
});

export const CandidateBindingResponseSchema = z.object({
  candidateProfileId: z.string().uuid(),
  /** The live binding after the command (null after unbind). */
  userId: z.string().uuid().nullable(),
  /** The profile's provenance (ADR-031 D13): the enum stays closed. */
  source: z.enum(["account", "roster", "provisional", "federated"]),
});

// ── Admission session recovery (request / approve / claim, ADR-030 D3) ──

/**
 * Unauthenticated recovery selector (ADR-031 D2.7): the roster branch keeps
 * the registration key (a LOCATOR, never a secret); the provisional branch
 * uses the ticket that created the session (`{ examId, token }`, body only).
 * The response shape is IDENTICAL for known, unknown, and already-consumed
 * selectors — no existence oracle. The request id is a non-bearer locator for
 * the operator; the proof of delivery is the HttpOnly `recovery-device`
 * cookie set on this browser.
 */
export const AdmissionRosterRecoveryRequestSchema = z
  .object({
    examId: z.string().uuid(),
    registrationKey: RosterRegistrationKeySchema,
  })
  .strict();

export const ProvisionalRecoveryRequestSchema = z
  .object({
    examId: z.string().uuid(),
    token: z.string().min(16).max(512),
  })
  .strict();

/**
 * The one-time federated handoff code (ADR-031 D7.1 :1463-1466): 16
 * Crockford-base32 characters (digits + letters minus I/L/O/U, ~80 bit).
 * It is a CREDENTIAL: body only, stored server-side as its SHA-256 hex
 * digest, remove-redacted from logs (D12).
 */
export const FederatedHandoffCodeSchema = z
  .string()
  .length(16)
  .regex(/^[0-9ABCDEFGHJKMNPQRSTVWXYZ]+$/, "Not a Crockford base32 code");

export const FederatedHandoffRecoveryRequestSchema = z
  .object({
    examId: z.string().uuid(),
    handoffCode: FederatedHandoffCodeSchema,
  })
  .strict();

export const AdmissionRecoveryRequestSchema = z.union([
  AdmissionRosterRecoveryRequestSchema,
  ProvisionalRecoveryRequestSchema,
  FederatedHandoffRecoveryRequestSchema,
]);

export type AdmissionRecoveryRequest = z.infer<
  typeof AdmissionRecoveryRequestSchema
>;

/**
 * Staff approval body (ADR-031 D2.7 step 2): the operator states the
 * verification basis and nothing else. The session is taken from the request
 * row, so `sessionId` is deliberately unrepresentable (a strict-object 400).
 *
 * `.max(1_000)` counts UTF-16 code units, which bounds a passing value at
 * 3_000 UTF-8 bytes (three bytes per BMP unit) — inside the audit writer's
 * 4_096-byte metadata envelope even with the opaque ids, so no extra byte
 * check is needed.
 */
export const AdmissionRecoveryApproveRequestSchema = z
  .object({
    verificationBasis: z.string().trim().min(1).max(1_000),
  })
  .strict();

export type AdmissionRecoveryApproveRequest = z.infer<
  typeof AdmissionRecoveryApproveRequestSchema
>;

/**
 * Federated offline recovery handoff (ADR-031 D7.1 :1456-1494, D13
 * :2041-2045). The PROPOSAL body pins the console-selected federated session
 * and its candidate; the RESPONSE carries the plaintext handoff code exactly
 * ONCE (the server persists only its digest). The CONFIRM body is the
 * reviewer's statement alone — the reviewer is resolved from the
 * authenticated context (never a request field, D3.2 :901-903), so
 * `sessionId` and any reviewer id are deliberately unrepresentable.
 */
export const AdmissionRecoveryHandoffProposeRequestSchema = z
  .object({
    candidateProfileId: z.string().uuid(),
    sessionId: z.string().uuid(),
    verificationBasis: z.string().trim().min(1).max(1_000),
  })
  .strict();

export type AdmissionRecoveryHandoffProposeRequest = z.infer<
  typeof AdmissionRecoveryHandoffProposeRequestSchema
>;

export const AdmissionRecoveryHandoffProposeResponseSchema = z
  .object({
    requestId: z.string().uuid(),
    expiresAt: z.string().datetime(),
    handoffCode: FederatedHandoffCodeSchema,
  })
  .strict();

export type AdmissionRecoveryHandoffProposeResponse = z.infer<
  typeof AdmissionRecoveryHandoffProposeResponseSchema
>;

export const AdmissionRecoveryHandoffConfirmRequestSchema = z
  .object({
    verificationBasis: z.string().trim().min(1).max(1_000),
  })
  .strict();

export type AdmissionRecoveryHandoffConfirmRequest = z.infer<
  typeof AdmissionRecoveryHandoffConfirmRequestSchema
>;

export const AdmissionRecoveryRequestResponseSchema = z
  .object({
    requestId: z.string().uuid(),
    expiresAt: z.string().datetime(),
  })
  .strict();

/** Staff approval response: acknowledged, never a token. */
export const AdmissionRecoveryApproveResponseSchema = z
  .object({
    approved: z.literal(true),
    requestId: z.string().uuid(),
  })
  .strict();

/**
 * Claim request: the request id the new device received. The HttpOnly
 * `recovery-device` cookie is the matching proof; the request id alone cannot
 * redeem anything.
 */
export const AdmissionRecoveryClaimRequestSchema = z
  .object({
    requestId: z.string().uuid(),
  })
  .strict();

/**
 * Claim response: the NEW admission session token is delivered ONLY by the
 * `admission-session` HttpOnly cookie on this response; the body carries no
 * token.
 */
export const AdmissionRecoveryClaimResponseSchema = z
  .object({
    reissued: z.literal(true),
    examId: z.string().uuid(),
  })
  .strict();

// ── Candidate credential redemption (ADR-030 D3, #645) ─────────────────

/**
 * Unauthenticated redemption of a one-time admission credential. The raw
 * high-entropy token is the admission proof; the registration key is never
 * accepted here. The session token is delivered ONLY by the HttpOnly
 * `admission-session` cookie on this response — never in the body or URL.
 */
export const RedeemAdmissionCredentialRequestSchema = z.object({
  token: z.string().min(16).max(512),
});

export const RedeemAdmissionCredentialResponseSchema = z.object({
  redeemed: z.literal(true),
  examId: z.string().uuid(),
});

export type RedeemAdmissionCredentialRequest = z.infer<
  typeof RedeemAdmissionCredentialRequestSchema
>;
export type RedeemAdmissionCredentialResponse = z.infer<
  typeof RedeemAdmissionCredentialResponseSchema
>;

// ── Admission console read model (ADR-030 D6, #645) ──────────────────
//
// The operator-facing, exam-scoped READ surface. It is the ONLY discovery
// entry for rosterEntryId / sessionId / lease_generation: E2E and operations
// must not depend on ids remembered from earlier command responses.
//
// SECURITY INVARIANTS: no credential/session/lease raw token or digest is
// ever present in these shapes. The only token-shaped value on the whole
// admission surface remains the one-time `IssuedAdmissionCredential.token`.

export const AdmissionCredentialStatusEnum = z.enum([
  "issued",
  "consumed",
  "revoked",
  "expired",
]);

export const AdmissionConsoleCredentialKindEnum = z.enum([
  "roster",
  "provisional",
  "federated",
]);

export const AdmissionConsoleCredentialSchema = z.object({
  credentialId: z.string().uuid(),
  /** Null for a provisional (unrostered) ticket (ADR-031 D13). */
  rosterEntryId: z.string().uuid().nullable(),
  /** Derived from `roster_entry_id` at read time (ADR-031 SI6). */
  source: AdmissionConsoleCredentialKindEnum,
  /** Derived at read time: revoked > consumed > expired > issued. */
  status: AdmissionCredentialStatusEnum,
  issuedAt: z.string().datetime(),
  expiresAt: z.string().datetime(),
  consumedAt: z.string().datetime().nullable(),
  revokedAt: z.string().datetime().nullable(),
});

export const AdmissionConsoleCredentialListSchema = z.array(
  AdmissionConsoleCredentialSchema,
);

export const AdmissionSessionStatusEnum = z.enum([
  "active",
  "revoked",
  "expired",
  "ended",
]);

export const AdmissionConsoleSessionSchema = z.object({
  sessionId: z.string().uuid(),
  /** Null for a provisional (unrostered) session (ADR-031 D13). */
  rosterEntryId: z.string().uuid().nullable(),
  candidateProfileId: z.string().uuid(),
  /** Derived from `roster_entry_id` at read time (ADR-031 SI6). */
  source: AdmissionConsoleCredentialKindEnum,
  /** The granting credential: roster/provisional sessions point at theirs. */
  credentialId: z.string().uuid().nullable(),
  /** Display-only short code (ADR-031 D2.5); never an admission selector. */
  candidateShortCode: z.string(),
  boundAttemptId: z.string().uuid().nullable(),
  /** Derived with ExamSessionPolicy: in-flight continuity beats expiresAt. */
  status: AdmissionSessionStatusEnum,
  issuedAt: z.string().datetime(),
  expiresAt: z.string().datetime(),
  revokedAt: z.string().datetime().nullable(),
});

export const AdmissionConsoleSessionListSchema = z.array(
  AdmissionConsoleSessionSchema,
);

export const AttemptLeaseHolderKindEnum = z.enum([
  "account_session",
  "admission_session",
]);

export const AdmissionConsoleLeaseSchema = z.object({
  attemptId: z.string().uuid(),
  /** The attempt's CURRENT generation — the authoritative expectedGeneration. */
  leaseGeneration: z.number().int().nonnegative(),
  holderKind: AttemptLeaseHolderKindEnum,
  holderSessionId: z.string(),
  issuedAt: z.string().datetime(),
  expiresAt: z.string().datetime(),
  revokedAt: z.string().datetime().nullable(),
  supersededAt: z.string().datetime().nullable(),
  /** Liveness at the server's read instant. */
  active: z.boolean(),
});

export const AdmissionConsoleLeaseListSchema = z.array(
  AdmissionConsoleLeaseSchema,
);

export const AdmissionConsoleCredentialSummarySchema = z.object({
  total: z.number().int().nonnegative(),
  issued: z.number().int().nonnegative(),
  consumed: z.number().int().nonnegative(),
  revoked: z.number().int().nonnegative(),
  expired: z.number().int().nonnegative(),
});

export const AdmissionConsoleSessionSummarySchema = z.object({
  total: z.number().int().nonnegative(),
  active: z.number().int().nonnegative(),
  revoked: z.number().int().nonnegative(),
  expired: z.number().int().nonnegative(),
  ended: z.number().int().nonnegative(),
});

export const AdmissionConsoleRosterEntrySchema = RosterEntrySchema.extend({
  credentialSummary: AdmissionConsoleCredentialSummarySchema,
  sessionSummary: AdmissionConsoleSessionSummarySchema,
});

export const AdmissionConsoleRosterListSchema = z.array(
  AdmissionConsoleRosterEntrySchema,
);

export type AdmissionConsoleCredential = z.infer<
  typeof AdmissionConsoleCredentialSchema
>;
export type AdmissionConsoleSession = z.infer<
  typeof AdmissionConsoleSessionSchema
>;
export type AdmissionConsoleLease = z.infer<typeof AdmissionConsoleLeaseSchema>;
export type AdmissionConsoleRosterEntry = z.infer<
  typeof AdmissionConsoleRosterEntrySchema
>;
