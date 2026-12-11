import type { Database } from "../types.js";
import type { TenantContext } from "../types.js";
import {
  ConflictError,
  NotFoundError,
  type RequestContext,
} from "@exam/domain";
import { and, asc, desc, eq, isNull } from "drizzle-orm";
import { admissionSessions } from "../schema/pg.js";
import { resolveOrganizationId } from "./baseRepo.js";

type SessionSelect = typeof admissionSessions.$inferSelect;

/** Plain admission-session row (framework-free). */
export interface AdmissionSessionRow {
  id: string;
  organizationId: string;
  examId: string;
  rosterEntryId: string;
  candidateProfileId: string;
  tokenDigest: string;
  issuedAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
  boundAttemptId: string | null;
  createdByCredentialId: string;
  createdAt: Date;
  updatedAt: Date;
}

function toRow(row: SessionSelect): AdmissionSessionRow {
  return {
    id: row.id,
    organizationId: row.organizationId,
    examId: row.examId,
    rosterEntryId: row.rosterEntryId,
    candidateProfileId: row.candidateProfileId,
    tokenDigest: row.tokenDigest,
    issuedAt: row.issuedAt,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
    boundAttemptId: row.boundAttemptId,
    createdByCredentialId: row.createdByCredentialId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * Admission-session persistence (ADR-030 D3 / #645).
 *
 * OWNERSHIP: a session row is created ONLY by the credential-redemption
 * transaction (CAS-consume the credential, insert the session, same
 * transaction — the redemption route lands with the candidate-facing
 * slice). `expiresAt` covers the exam window plus the late-admission
 * buffer; natural expiry only gates NEW redemption — it never removes an
 * already-admitted candidate. The session token is delivered as an
 * HttpOnly + SameSite=Strict cookie; only its SHA-256 digest is stored
 * here.
 *
 * Revocation is the explicit `admission.session.revoke` command (C2:
 * revoking the current answering authorization blocks protected access but
 * is NOT a submission — the attempt keeps in_progress with its confirmed
 * answers and original deadline).
 */
export function createAdmissionSessionRepo(db: Database) {
  const orgId = (ctx: TenantContext | RequestContext) =>
    resolveOrganizationId(ctx);

  return {
    /**
     * Creates one session row inside the redemption transaction. The caller
     * owns the CAS consumption of `createdByCredentialId` in the SAME
     * transaction; `candidateProfileId` is the S4-c materialized profile.
     */
    async create(
      ctx: TenantContext | RequestContext,
      input: {
        examId: string;
        rosterEntryId: string;
        candidateProfileId: string;
        tokenDigest: string;
        issuedAt: Date;
        expiresAt: Date;
        createdByCredentialId: string;
        /** Reissue path: the attempt this session resumes (null for pre-attempt). */
        boundAttemptId?: string | null;
      },
    ): Promise<AdmissionSessionRow> {
      const inserted = await db
        .insert(admissionSessions)
        .values({
          id: crypto.randomUUID(),
          organizationId: orgId(ctx),
          examId: input.examId,
          rosterEntryId: input.rosterEntryId,
          candidateProfileId: input.candidateProfileId,
          tokenDigest: input.tokenDigest,
          issuedAt: input.issuedAt,
          expiresAt: input.expiresAt,
          createdByCredentialId: input.createdByCredentialId,
          boundAttemptId: input.boundAttemptId ?? null,
          createdAt: input.issuedAt,
          updatedAt: input.issuedAt,
        })
        .returning();
      return toRow(inserted[0]!);
    },

    async findById(
      ctx: TenantContext | RequestContext,
      sessionId: string,
    ): Promise<AdmissionSessionRow | null> {
      const rows = await db
        .select()
        .from(admissionSessions)
        .where(
          and(
            eq(admissionSessions.organizationId, orgId(ctx)),
            eq(admissionSessions.id, sessionId),
          ),
        )
        .limit(1);
      return rows[0] ? toRow(rows[0]) : null;
    },

    /**
     * Digest lookup for request authentication: the 256-bit token makes the
     * digest globally unique. Returns the row regardless of lifecycle state
     * — the auth boundary judges revoked/expired uniformly (same 401, no
     * existence oracle).
     */
    async findByIdByTokenDigest(
      tokenDigest: string,
    ): Promise<AdmissionSessionRow | null> {
      const rows = await db
        .select()
        .from(admissionSessions)
        .where(eq(admissionSessions.tokenDigest, tokenDigest))
        .limit(1);
      return rows[0] ? toRow(rows[0]) : null;
    },

    /**
     * Exam-scoped read model for the admission console (ADR-030 D6). The
     * returned rows include `tokenDigest`; the ROUTE maps them to a wire DTO
     * that never exposes it.
     */
    async listByExam(
      ctx: TenantContext | RequestContext,
      examId: string,
    ): Promise<AdmissionSessionRow[]> {
      const rows = await db
        .select()
        .from(admissionSessions)
        .where(
          and(
            eq(admissionSessions.organizationId, orgId(ctx)),
            eq(admissionSessions.examId, examId),
          ),
        )
        .orderBy(asc(admissionSessions.createdAt), asc(admissionSessions.id));
      return rows.map(toRow);
    },

    /**
     * Latest session for one candidate/exam, ACTIVE OR REVOKED (ordered by
     * creation). The reissue flow uses it as the recovery request's
     * `previous_session_id`: a lost/cleared device or an explicit C2 revoke
     * both need the same anchor.
     */
    async findLatestByCandidateExam(
      ctx: TenantContext | RequestContext,
      examId: string,
      candidateProfileId: string,
    ): Promise<AdmissionSessionRow | null> {
      const rows = await db
        .select()
        .from(admissionSessions)
        .where(
          and(
            eq(admissionSessions.organizationId, orgId(ctx)),
            eq(admissionSessions.examId, examId),
            eq(admissionSessions.candidateProfileId, candidateProfileId),
          ),
        )
        .orderBy(desc(admissionSessions.createdAt), desc(admissionSessions.id))
        .limit(1);
      return rows[0] ? toRow(rows[0]) : null;
    },

    /**
     * Revokes every ACTIVE session for one candidate/exam (reissue approval:
     * the old device must lose access before the new session is delivered).
     * Returns the affected rows so the caller can audit the old pointer.
     */
    async revokeActiveForCandidateExam(
      ctx: TenantContext | RequestContext,
      examId: string,
      candidateProfileId: string,
      now: Date,
    ): Promise<AdmissionSessionRow[]> {
      const rows = await db
        .update(admissionSessions)
        .set({ revokedAt: now, updatedAt: now })
        .where(
          and(
            eq(admissionSessions.organizationId, orgId(ctx)),
            eq(admissionSessions.examId, examId),
            eq(admissionSessions.candidateProfileId, candidateProfileId),
            isNull(admissionSessions.revokedAt),
          ),
        )
        .returning();
      return rows.map(toRow);
    },

    /**
     * Revokes a session (CAS on `revoked_at IS NULL`): concurrent revokes
     * converge on one winner and a revoked session is never un-revoked.
     * Revocation is not a submission and never rewrites attempt truth.
     */
    async revokeById(
      ctx: TenantContext | RequestContext,
      sessionId: string,
      now: Date,
    ): Promise<AdmissionSessionRow | null> {
      const updated = await db
        .update(admissionSessions)
        .set({ revokedAt: now, updatedAt: now })
        .where(
          and(
            eq(admissionSessions.organizationId, orgId(ctx)),
            eq(admissionSessions.id, sessionId),
            isNull(admissionSessions.revokedAt),
          ),
        )
        .returning();
      return updated[0] ? toRow(updated[0]) : null;
    },

    /**
     * First-binding CAS (ADR-030 D3/D9.2, #645): binds the session to the
     * attempt a successful start actually returned, in the SAME transaction
     * as the attempt create and the lease mint.
     *
     * Fail-closed semantics: a zero-row update means the session is already
     * bound. The re-read accepts ONLY the same attempt (idempotent replay,
     * e.g. resume); binding to another attempt — including a legal retake
     * that returned a different paper — throws so the caller's transaction
     * rolls back. A concurrent first binding is resolved the same way: the
     * loser re-reads and either converges on the same attempt or conflicts.
     */
    async bindAttemptIfAbsent(
      ctx: TenantContext | RequestContext,
      sessionId: string,
      attemptId: string,
      now: Date,
    ): Promise<void> {
      const updated = await db
        .update(admissionSessions)
        .set({ boundAttemptId: attemptId, updatedAt: now })
        .where(
          and(
            eq(admissionSessions.organizationId, orgId(ctx)),
            eq(admissionSessions.id, sessionId),
            isNull(admissionSessions.boundAttemptId),
          ),
        )
        .returning({ boundAttemptId: admissionSessions.boundAttemptId });
      if (updated.length > 0) return;

      const rows = await db
        .select({ boundAttemptId: admissionSessions.boundAttemptId })
        .from(admissionSessions)
        .where(
          and(
            eq(admissionSessions.organizationId, orgId(ctx)),
            eq(admissionSessions.id, sessionId),
          ),
        )
        .limit(1);
      const current = rows[0];
      if (!current) {
        throw new NotFoundError("Admission session not found");
      }
      if (current.boundAttemptId === attemptId) return;
      throw new ConflictError(
        "Admission session is already bound to another attempt",
      );
    },
  };
}

export type AdmissionSessionRepo = ReturnType<
  typeof createAdmissionSessionRepo
>;
