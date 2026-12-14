import type { Database } from "../types.js";
import type { TenantContext } from "../types.js";
import type { RequestContext } from "@exam/domain";
import { and, asc, eq, gt, isNull, sql } from "drizzle-orm";
import { admissionCredentials } from "../schema/pg.js";
import { resolveOrganizationId } from "./baseRepo.js";

type CredentialSelect = typeof admissionCredentials.$inferSelect;

/**
 * Derived admission mode of a credential row (SI6): the mode is read from
 * `roster_entry_id` and never stored as a second discriminator column.
 */
export type AdmissionCredentialKind = "roster" | "provisional";

/** Plain admission-credential row (framework-free). */
export interface AdmissionCredentialRow {
  id: string;
  organizationId: string;
  examId: string;
  rosterEntryId: string | null;
  kind: AdmissionCredentialKind;
  tokenDigest: string;
  issuedAt: Date;
  expiresAt: Date;
  consumedAt: Date | null;
  revokedAt: Date | null;
  issuedBy: string;
  operationId: string;
  createdAt: Date;
  updatedAt: Date;
}

function toRow(row: CredentialSelect): AdmissionCredentialRow {
  return {
    id: row.id,
    organizationId: row.organizationId,
    examId: row.examId,
    rosterEntryId: row.rosterEntryId,
    kind: row.rosterEntryId === null ? "provisional" : "roster",
    tokenDigest: row.tokenDigest,
    issuedAt: row.issuedAt,
    expiresAt: row.expiresAt,
    consumedAt: row.consumedAt,
    revokedAt: row.revokedAt,
    issuedBy: row.issuedBy,
    operationId: row.operationId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * Admission-credential persistence (ADR-030 D3, Q2-a / #645).
 *
 * The plaintext token NEVER enters this layer or the database: callers pass
 * the SHA-256 hex digest (`hashToken`, @exam/auth/tokens — high-entropy
 * token, fast hash lookup, no argon2 per #587's password-envelope split).
 * Consumption is a single-statement CAS over
 * `consumed_at IS NULL AND revoked_at IS NULL`, so concurrent redemptions of
 * the same credential converge on exactly one winner at the DB.
 *
 * Issue idempotency is owned by the `(organization_id, operation_id)` unique
 * index and resolves in ONE statement: a retried command identity returns the
 * existing credential (`newlyIssued: false`) from the same upsert's RETURNING
 * row instead of minting a second token. The caller is responsible for never
 * re-revealing the plaintext of an existing credential.
 */
export function createAdmissionCredentialRepo(db: Database) {
  const orgId = (ctx: TenantContext | RequestContext) =>
    resolveOrganizationId(ctx);

  return {
    /**
     * Issues one credential. `tokenDigest` is the SHA-256 hex of the raw
     * token the command generated; only the raw token's one-time delivery
     * channel ever sees the plaintext. Idempotent by operation identity.
     */
    async issue(
      ctx: TenantContext | RequestContext,
      input: {
        examId: string;
        /** NULL issues a provisional ticket (D2.2). */
        rosterEntryId: string | null;
        tokenDigest: string;
        issuedAt: Date;
        expiresAt: Date;
        issuedBy: string;
        operationId: string;
      },
    ): Promise<{ row: AdmissionCredentialRow; newlyIssued: boolean }> {
      // ONE statement owns idempotency: the pre-generated id distinguishes
      // THIS insert from the concurrent winner in the same RETURNING row.
      // A concurrent same-operation INSERT that commits after this
      // transaction's snapshot still raises 40001 (verified for BOTH
      // `DO NOTHING` and `DO UPDATE`); `executeInTransaction` retries it, and
      // the retried statement returns the winner row. This removes the old
      // follow-up SELECT, whose REPEATABLE READ snapshot could miss the
      // winner and surface a non-retryable internal error.
      const id = crypto.randomUUID();
      const rows = await db
        .insert(admissionCredentials)
        .values({
          id,
          organizationId: orgId(ctx),
          examId: input.examId,
          rosterEntryId: input.rosterEntryId,
          tokenDigest: input.tokenDigest,
          issuedAt: input.issuedAt,
          expiresAt: input.expiresAt,
          issuedBy: input.issuedBy,
          operationId: input.operationId,
          createdAt: input.issuedAt,
          updatedAt: input.issuedAt,
        })
        .onConflictDoUpdate({
          target: [
            admissionCredentials.organizationId,
            admissionCredentials.operationId,
          ],
          set: { updatedAt: sql`${admissionCredentials.updatedAt}` },
        })
        .returning();
      const row = rows[0]!;
      return { row: toRow(row), newlyIssued: row.id === id };
    },

    /**
     * Digest lookup for the redemption entry: the 256-bit token makes the
     * digest globally unique, so this needs no org predicate. The CALLER
     * anchors org/exam scope from the returned row (never client input).
     * Returns the row regardless of lifecycle state — the redemption route
     * judges revoked/consumed/expired uniformly for the same-shape
     * rejection.
     */
    /**
     * Exam-scoped read model for the admission console (ADR-030 D6). The
     * returned rows include `tokenDigest`; the ROUTE maps them to a wire DTO
     * that never exposes it. Ordered oldest-first so credential history reads
     * chronologically.
     */
    async listByExam(
      ctx: TenantContext | RequestContext,
      examId: string,
    ): Promise<AdmissionCredentialRow[]> {
      const rows = await db
        .select()
        .from(admissionCredentials)
        .where(
          and(
            eq(admissionCredentials.organizationId, orgId(ctx)),
            eq(admissionCredentials.examId, examId),
          ),
        )
        .orderBy(
          asc(admissionCredentials.issuedAt),
          asc(admissionCredentials.id),
        );
      return rows.map(toRow);
    },

    async findByTokenDigest(
      tokenDigest: string,
    ): Promise<AdmissionCredentialRow | null> {
      const rows = await db
        .select()
        .from(admissionCredentials)
        .where(eq(admissionCredentials.tokenDigest, tokenDigest))
        .limit(1);
      return rows[0] ? toRow(rows[0]) : null;
    },

    async findById(
      ctx: TenantContext | RequestContext,
      credentialId: string,
    ): Promise<AdmissionCredentialRow | null> {
      const rows = await db
        .select()
        .from(admissionCredentials)
        .where(
          and(
            eq(admissionCredentials.organizationId, orgId(ctx)),
            eq(admissionCredentials.id, credentialId),
          ),
        )
        .limit(1);
      return rows[0] ? toRow(rows[0]) : null;
    },

    /**
     * Single-statement CAS consumption (the redemption entry, F-08): the
     * UPDATE itself is the arbiter — `consumed_at IS NULL AND
     * revoked_at IS NULL AND expires_at > now` — so two concurrent
     * redemptions of the same digest yield exactly one winner, and an
     * EXPIRED credential is rejected by the same predicate (no
     * preview→CAS TOCTOU window: the expiry judgement and the consumption
     * commit in one statement). The digest is globally unique (256-bit
     * token), so no org predicate is needed for lookup; the caller enforces
     * org/exam scope from the returned row.
     */
    async consumeByTokenDigest(
      ctx: TenantContext | RequestContext,
      input: { tokenDigest: string; now: Date },
    ): Promise<AdmissionCredentialRow | null> {
      void ctx;
      const updated = await db
        .update(admissionCredentials)
        .set({ consumedAt: input.now, updatedAt: input.now })
        .where(
          and(
            eq(admissionCredentials.tokenDigest, input.tokenDigest),
            isNull(admissionCredentials.consumedAt),
            isNull(admissionCredentials.revokedAt),
            gt(admissionCredentials.expiresAt, input.now),
          ),
        )
        .returning();
      return updated[0] ? toRow(updated[0]) : null;
    },

    /**
     * Revokes a not-yet-consumed credential (CAS on `consumed_at IS NULL AND
     * revoked_at IS NULL`): revocation blocks NEW redemption only (C2
     * dichotomy — it never touches sessions or attempts). D2.2/D13 require
     * the `consumed_at IS NULL` premise so a consumed row is never stamped
     * revoked; the caller maps null to the same-shape 409. Revocation stays
     * available when the deployment ceiling has roster admission disabled
     * (R2 keeps the shutdown path).
     */
    async revokeById(
      ctx: TenantContext | RequestContext,
      credentialId: string,
      now: Date,
    ): Promise<AdmissionCredentialRow | null> {
      const updated = await db
        .update(admissionCredentials)
        .set({ revokedAt: now, updatedAt: now })
        .where(
          and(
            eq(admissionCredentials.organizationId, orgId(ctx)),
            eq(admissionCredentials.id, credentialId),
            isNull(admissionCredentials.consumedAt),
            isNull(admissionCredentials.revokedAt),
          ),
        )
        .returning();
      return updated[0] ? toRow(updated[0]) : null;
    },

    /**
     * True when the exam still has a redeemable provisional ticket (D2.5
     * enable-clearance): unrostered, unconsumed, unrevoked and unexpired.
     */
    async hasRedeemableUnrosteredByExam(
      ctx: TenantContext | RequestContext,
      examId: string,
      now: Date,
    ): Promise<boolean> {
      const rows = await db
        .select({ id: admissionCredentials.id })
        .from(admissionCredentials)
        .where(
          and(
            eq(admissionCredentials.organizationId, orgId(ctx)),
            eq(admissionCredentials.examId, examId),
            isNull(admissionCredentials.rosterEntryId),
            isNull(admissionCredentials.consumedAt),
            isNull(admissionCredentials.revokedAt),
            gt(admissionCredentials.expiresAt, now),
          ),
        )
        .limit(1);
      return rows.length > 0;
    },
  };
}

export type AdmissionCredentialRepo = ReturnType<
  typeof createAdmissionCredentialRepo
>;
