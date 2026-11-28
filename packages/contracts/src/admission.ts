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

export const IssueAdmissionCredentialRequestSchema = z.object({
  rosterEntryId: z.string().uuid(),
  operationId: AdmissionCredentialOperationIdSchema,
  ttlSeconds: AdmissionCredentialTtlSecondsSchema,
});

export const IssuedAdmissionCredentialSchema = z.object({
  credentialId: z.string().uuid(),
  examId: z.string().uuid(),
  rosterEntryId: z.string().uuid(),
  expiresAt: z.string().datetime(),
  /**
   * The raw high-entropy token, returned EXACTLY ONCE by the operation that
   * minted it. Null on an idempotent replay: a retried command never
   * re-reveals an already-delivered credential.
   */
  token: z.string().nullable(),
  newlyIssued: z.boolean(),
});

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
  source: z.enum(["account", "roster"]),
});

// ── Admission session recovery (request / approve / claim, ADR-030 D3) ──

/**
 * Unauthenticated recovery selector: the candidate knows the exam and the
 * roster registration key (a LOCATOR, never a secret). The response shape is
 * IDENTICAL for known, unknown, and already-consumed selectors — no existence
 * oracle. The request id is a non-bearer locator for the operator; the proof
 * of delivery is the HttpOnly `recovery-device` cookie set on this browser.
 */
export const AdmissionRecoveryRequestSchema = z
  .object({
    examId: z.string().uuid(),
    registrationKey: RosterRegistrationKeySchema,
  })
  .strict();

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
