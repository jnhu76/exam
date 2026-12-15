import type { Database } from "../types.js";
import type { TenantContext } from "../types.js";
import {
  ConflictError,
  NotFoundError,
  TERMINAL_ATTEMPT_STATUSES,
  type RequestContext,
} from "@exam/domain";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  ne,
  notInArray,
  or,
} from "drizzle-orm";
import {
  admissionSessions,
  candidateProfiles,
  examAttempts,
} from "../schema/pg.js";
import { resolveOrganizationId } from "./baseRepo.js";

type SessionSelect = typeof admissionSessions.$inferSelect;

/**
 * Derived admission mode of a session row (SI6): read from the grant-origin
 * columns, never stored as a second discriminator column. The federated
 * value is consumed only by the admission module's own read faces and the
 * proctoring console — it must never reach CandidateActor or
 * candidate-runtime.
 */
export type AdmissionSessionKind = "roster" | "provisional" | "federated";

/** Plain admission-session row (framework-free). */
export interface AdmissionSessionRow {
  id: string;
  organizationId: string;
  examId: string;
  rosterEntryId: string | null;
  kind: AdmissionSessionKind;
  candidateProfileId: string;
  tokenDigest: string;
  issuedAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
  boundAttemptId: string | null;
  // Nullable (ADR-031 D1): a federated session carries launch_grant_id
  // instead of a granting credential; every credential-origin writer in this
  // slice still sets it.
  createdByCredentialId: string | null;
  // Nullable (ADR-031 D1): the federated origin — exactly one of the three
  // grant origins is set (admission_sessions_grant_origin).
  launchGrantId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

function toRow(row: SessionSelect): AdmissionSessionRow {
  return {
    id: row.id,
    organizationId: row.organizationId,
    examId: row.examId,
    rosterEntryId: row.rosterEntryId,
    kind:
      row.rosterEntryId !== null
        ? "roster"
        : row.launchGrantId !== null
          ? "federated"
          : "provisional",
    candidateProfileId: row.candidateProfileId,
    tokenDigest: row.tokenDigest,
    issuedAt: row.issuedAt,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
    boundAttemptId: row.boundAttemptId,
    createdByCredentialId: row.createdByCredentialId,
    launchGrantId: row.launchGrantId,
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
     * Creates one session row inside the redemption/launch transaction. The
     * caller owns the grant origin (ADR-031 D1): a credential origin
     * consumes `createdByCredentialId` in the SAME transaction, a federated
     * origin passes `launchGrantId` alone — exactly one of the three
     * `admission_sessions_grant_origin` branches is satisfiable, the rest
     * are CHECK rejections. `candidateProfileId` is the materialized
     * profile (roster/provisional materialization or the JIT creation).
     */
    async create(
      ctx: TenantContext | RequestContext,
      input: {
        examId: string;
        /** NULL for a provisional/federated session (D1 null pattern). */
        rosterEntryId: string | null;
        candidateProfileId: string;
        tokenDigest: string;
        issuedAt: Date;
        expiresAt: Date;
        /** Credential origin; NULL for the federated origin. */
        createdByCredentialId?: string | null;
        /** Federated origin (D7): the consumed launch grant. */
        launchGrantId?: string | null;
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
          createdByCredentialId: input.createdByCredentialId ?? null,
          launchGrantId: input.launchGrantId ?? null,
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
     * Tenant-scoped row lock used by the D2.7 approval/claim lock order
     * (exam row → profile → session). Returns null for a foreign-org id.
     */
    async findByIdForUpdate(
      ctx: TenantContext | RequestContext,
      sessionId: string,
    ): Promise<AdmissionSessionRow | null> {
      const rows = await db
        .select()
        .from(admissionSessions)
        .for("update")
        .where(
          and(
            eq(admissionSessions.organizationId, orgId(ctx)),
            eq(admissionSessions.id, sessionId),
          ),
        );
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
     * Latest session created by one credential (D2.7 step 1): a provisional
     * recovery request anchors on the ticket's most recent session, including
     * sessions produced by earlier reissues.
     */
    async findLatestByCredentialId(
      ctx: TenantContext | RequestContext,
      credentialId: string,
    ): Promise<AdmissionSessionRow | null> {
      const rows = await db
        .select()
        .from(admissionSessions)
        .where(
          and(
            eq(admissionSessions.organizationId, orgId(ctx)),
            eq(admissionSessions.createdByCredentialId, credentialId),
          ),
        )
        .orderBy(desc(admissionSessions.issuedAt), desc(admissionSessions.id))
        .limit(1);
      return rows[0] ? toRow(rows[0]) : null;
    },

    /**
     * True when an unrostered (provisional/federated) session for the exam is
     * still ACTIVE per SI7: unrevoked and either inside its entry window or
     * carrying a live bound attempt (SI3 continuity).
     */
    async hasActiveUnrosteredByExam(
      ctx: TenantContext | RequestContext,
      examId: string,
      now: Date,
    ): Promise<boolean> {
      const rows = await db
        .select({ id: admissionSessions.id })
        .from(admissionSessions)
        .leftJoin(
          examAttempts,
          and(
            eq(examAttempts.organizationId, admissionSessions.organizationId),
            eq(examAttempts.id, admissionSessions.boundAttemptId),
          ),
        )
        .where(
          and(
            eq(admissionSessions.organizationId, orgId(ctx)),
            eq(admissionSessions.examId, examId),
            isNull(admissionSessions.rosterEntryId),
            isNull(admissionSessions.revokedAt),
            or(
              // SI3/SI7: every NON-terminal bound attempt is the continuity
              // authority (`!isTerminalAttemptStatus`), not only the two
              // in-flight statuses; an untimed attempt remains live.
              and(
                notInArray(examAttempts.status, [...TERMINAL_ATTEMPT_STATUSES]),
                or(
                  isNull(examAttempts.deadlineAt),
                  gt(examAttempts.deadlineAt, now),
                ),
              ),
              // Only a session WITHOUT a live bound attempt falls back to its
              // entry window: unbound, or bound to a terminal attempt. A bound
              // attempt whose deadline passed is already naturally ended, even
              // while expiresAt is still in the future.
              and(
                or(
                  isNull(admissionSessions.boundAttemptId),
                  inArray(examAttempts.status, [...TERMINAL_ATTEMPT_STATUSES]),
                ),
                gt(admissionSessions.expiresAt, now),
              ),
            ),
          ),
        )
        .limit(1);
      return rows.length > 0;
    },

    /**
     * True when the exam has an in_progress/disrupted attempt owned by a
     * non-account profile (provisional/federated). Reads profile.source +
     * attempt.status only — no session join (D2.5).
     */
    async hasActiveNonAccountAttemptByExam(
      ctx: TenantContext | RequestContext,
      examId: string,
    ): Promise<boolean> {
      const rows = await db
        .select({ id: examAttempts.id })
        .from(examAttempts)
        .innerJoin(
          candidateProfiles,
          and(
            eq(candidateProfiles.organizationId, examAttempts.organizationId),
            eq(candidateProfiles.id, examAttempts.candidateId),
          ),
        )
        .where(
          and(
            eq(examAttempts.organizationId, orgId(ctx)),
            eq(examAttempts.examId, examId),
            inArray(candidateProfiles.source, ["provisional", "federated"]),
            inArray(examAttempts.status, ["in_progress", "disrupted"]),
          ),
        )
        .limit(1);
      return rows.length > 0;
    },

    /**
     * True when the candidate/exam has another session that is not revoked.
     * D2.7 step 3 deliberately uses ONLY `revoked_at IS NULL`: a naturally
     * ended but unrevoked session still blocks, matching the approval
     * "revoke all, then approve" invariant.
     */
    async hasOtherNonRevokedByCandidateExam(
      ctx: TenantContext | RequestContext,
      examId: string,
      candidateProfileId: string,
      excludeSessionId: string,
    ): Promise<boolean> {
      const rows = await db
        .select({ id: admissionSessions.id })
        .from(admissionSessions)
        .where(
          and(
            eq(admissionSessions.organizationId, orgId(ctx)),
            eq(admissionSessions.examId, examId),
            eq(admissionSessions.candidateProfileId, candidateProfileId),
            isNull(admissionSessions.revokedAt),
            ne(admissionSessions.id, excludeSessionId),
          ),
        )
        .limit(1);
      return rows.length > 0;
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
     * Batch revocation of EXACT session ids — the D3.3 issuer disable's
     * write face: every still-unrevoked session the issuer granted is
     * revoked in the SAME transaction as the issuer flip, and the affected
     * count is the audit's revoked-session number. CAS on
     * `revoked_at IS NULL` keeps a session revoked once revoked.
     */
    async revokeByIds(
      ctx: TenantContext | RequestContext,
      sessionIds: string[],
      now: Date,
    ): Promise<number> {
      if (sessionIds.length === 0) return 0;
      const updated = await db
        .update(admissionSessions)
        .set({ revokedAt: now, updatedAt: now })
        .where(
          and(
            eq(admissionSessions.organizationId, orgId(ctx)),
            inArray(admissionSessions.id, sessionIds),
            isNull(admissionSessions.revokedAt),
          ),
        )
        .returning({ id: admissionSessions.id });
      return updated.length;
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
