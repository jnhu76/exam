import type { RequestContext } from "@exam/domain";
import { and, desc, eq, gt, isNotNull, isNull, sql } from "drizzle-orm";
import {
  admissionSessionRecoveryRequests,
  launchGrants,
} from "../schema/pg.js";
import type { Database, TenantContext } from "../types.js";
import { resolveOrganizationId } from "./baseRepo.js";

type RecoverySelect = typeof admissionSessionRecoveryRequests.$inferSelect;

/** Plain admission-session recovery request row (framework-free). */
export interface AdmissionRecoveryRequestRow {
  id: string;
  organizationId: string;
  examId: string;
  rosterEntryId: string | null;
  candidateProfileId: string | null;
  previousSessionId: string | null;
  // Nullable (ADR-031 D7.1/D13-4): empty for a federated handoff proposal,
  // written back when the candidate's new device initiates.
  deviceTokenDigest: string | null;
  // Nullable (ADR-031 D7.1): the staff proposer of a federated handoff;
  // NULL for device-initiated roster/provisional requests.
  requestedBy: string | null;
  // Nullable (ADR-031 D7.1): SHA-256 hex of the one-time handoff code only
  // (UNIQUE); NULL outside the federated handoff shape.
  handoffCodeDigest: string | null;
  expiresAt: Date;
  approvedAt: Date | null;
  approvedBy: string | null;
  consumedAt: Date | null;
  newSessionId: string | null;
  verificationBasis: string | null;
  createdAt: Date;
  updatedAt: Date;
}

function toRow(row: RecoverySelect): AdmissionRecoveryRequestRow {
  return {
    id: row.id,
    organizationId: row.organizationId,
    examId: row.examId,
    rosterEntryId: row.rosterEntryId,
    candidateProfileId: row.candidateProfileId,
    previousSessionId: row.previousSessionId,
    deviceTokenDigest: row.deviceTokenDigest,
    requestedBy: row.requestedBy,
    handoffCodeDigest: row.handoffCodeDigest,
    expiresAt: row.expiresAt,
    approvedAt: row.approvedAt,
    approvedBy: row.approvedBy,
    consumedAt: row.consumedAt,
    newSessionId: row.newSessionId,
    verificationBasis: row.verificationBasis,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * Persistence for the admission-session reissue delivery (ADR-030 D3, #645).
 *
 * OWNERSHIP:
 *   - `create` is called only by the unauthenticated recovery-request route,
 *     after it resolved a real roster entry + materialized candidate profile +
 *     the previous admission session. Every other selector returns the same
 *     response shape without a row (no existence oracle).
 *   - `approve` is the staff `admission.session.reissue` CAS; the caller
 *     revokes the previous session in the SAME transaction.
 *   - `consumeByRequestId` is the new device's one-time claim CAS: the
 *     `recovery-device` cookie digest + request id + approval + TTL are the
 *     proof. The raw device token is never stored.
 *
 * The claim path is intentionally UNANCHORED (the device is not authenticated
 * yet); it returns the row so the caller anchors every subsequent repository
 * call on `row.organizationId` — exactly like credential redemption's digest
 * lookup.
 */
export function createAdmissionRecoveryRepo(db: Database) {
  const orgId = (ctx: TenantContext | RequestContext) =>
    resolveOrganizationId(ctx);

  return {
    async create(
      ctx: TenantContext | RequestContext,
      input: {
        id: string;
        examId: string;
        /** NULL for a provisional/federated request (D13-4 null pattern). */
        rosterEntryId: string | null;
        candidateProfileId: string | null;
        previousSessionId: string | null;
        /** Nullable (D7.1): empty until the candidate's new device initiates. */
        deviceTokenDigest: string | null;
        /** D7.1: the staff proposer of a federated handoff; NULL otherwise. */
        requestedBy?: string | null;
        /** D7.1: digest of the one-time handoff code; NULL otherwise. */
        handoffCodeDigest?: string | null;
        now: Date;
        expiresAt: Date;
      },
    ): Promise<AdmissionRecoveryRequestRow> {
      const rows = await db
        .insert(admissionSessionRecoveryRequests)
        .values({
          id: input.id,
          organizationId: orgId(ctx),
          examId: input.examId,
          rosterEntryId: input.rosterEntryId,
          candidateProfileId: input.candidateProfileId,
          previousSessionId: input.previousSessionId,
          deviceTokenDigest: input.deviceTokenDigest,
          requestedBy: input.requestedBy ?? null,
          handoffCodeDigest: input.handoffCodeDigest ?? null,
          expiresAt: input.expiresAt,
          createdAt: input.now,
          updatedAt: input.now,
        })
        .returning();
      return toRow(rows[0]!);
    },

    /**
     * Unanchored preview by request id, for the PUBLIC claim path. The request
     * id is a UUID supplied by the device; the device-token digest is the
     * proof and is compared by the caller. The returned org anchors every
     * subsequent repository call.
     */
    async findByIdUnanchored(
      requestId: string,
    ): Promise<AdmissionRecoveryRequestRow | null> {
      const rows = await db
        .select()
        .from(admissionSessionRecoveryRequests)
        .where(eq(admissionSessionRecoveryRequests.id, requestId))
        .limit(1);
      return rows[0] ? toRow(rows[0]) : null;
    },

    async findByIdForUpdate(
      ctx: TenantContext | RequestContext,
      examId: string,
      requestId: string,
    ): Promise<AdmissionRecoveryRequestRow | null> {
      const rows = await db
        .select()
        .from(admissionSessionRecoveryRequests)
        .for("update")
        .where(
          and(
            eq(admissionSessionRecoveryRequests.organizationId, orgId(ctx)),
            eq(admissionSessionRecoveryRequests.examId, examId),
            eq(admissionSessionRecoveryRequests.id, requestId),
          ),
        );
      return rows[0] ? toRow(rows[0]) : null;
    },

    /**
     * Latest unexpired, unconsumed recovery request for one recovered device
     * (exam + candidate + previous session + `recovery-device` digest). Used
     * to make `recovery-request` idempotent per device: a retried request
     * returns the SAME non-bearer locator instead of rotating the device
     * cookie and orphaning the prior row.
     */
    async findPendingByDeviceDigest(
      ctx: TenantContext | RequestContext,
      input: {
        examId: string;
        candidateProfileId: string;
        previousSessionId: string;
        deviceTokenDigest: string;
        now: Date;
      },
    ): Promise<AdmissionRecoveryRequestRow | null> {
      const rows = await db
        .select()
        .from(admissionSessionRecoveryRequests)
        .where(
          and(
            eq(admissionSessionRecoveryRequests.organizationId, orgId(ctx)),
            eq(admissionSessionRecoveryRequests.examId, input.examId),
            eq(
              admissionSessionRecoveryRequests.candidateProfileId,
              input.candidateProfileId,
            ),
            eq(
              admissionSessionRecoveryRequests.previousSessionId,
              input.previousSessionId,
            ),
            eq(
              admissionSessionRecoveryRequests.deviceTokenDigest,
              input.deviceTokenDigest,
            ),
            isNull(admissionSessionRecoveryRequests.consumedAt),
            sql`${admissionSessionRecoveryRequests.expiresAt} > ${input.now.toISOString()}::timestamptz`,
          ),
        )
        .orderBy(
          desc(admissionSessionRecoveryRequests.createdAt),
          desc(admissionSessionRecoveryRequests.id),
        )
        .limit(1);
      return rows[0] ? toRow(rows[0]) : null;
    },

    /**
     * Federated handoff initiation lookup (D7.1 step 2): the candidate's new
     * device posts the one-time handoff code, whose digest addresses the
     * request row. UNANCHORED — the digest is the SHA-256 of a high-entropy
     * code and UNIQUE across the deployment; the returned org anchors the
     * caller's subsequent writes (same pattern as the claim path). Only an
     * unexpired, unapproved, unconsumed proposal matches; everything else
     * returns null (no oracle).
     */
    async findPendingByHandoffCodeDigest(input: {
      handoffCodeDigest: string;
      now: Date;
    }): Promise<AdmissionRecoveryRequestRow | null> {
      const rows = await db
        .select()
        .from(admissionSessionRecoveryRequests)
        .where(
          and(
            eq(
              admissionSessionRecoveryRequests.handoffCodeDigest,
              input.handoffCodeDigest,
            ),
            isNull(admissionSessionRecoveryRequests.approvedAt),
            isNull(admissionSessionRecoveryRequests.consumedAt),
            gt(admissionSessionRecoveryRequests.expiresAt, input.now),
          ),
        )
        .orderBy(
          desc(admissionSessionRecoveryRequests.createdAt),
          desc(admissionSessionRecoveryRequests.id),
        )
        .limit(1);
      return rows[0] ? toRow(rows[0]) : null;
    },

    /**
     * Staff approval CAS: only an unexpired, unapproved, unconsumed request
     * can be approved. Returns the row or null (the caller maps null to a
     * semantic conflict).
     */
    async approve(
      ctx: TenantContext | RequestContext,
      input: {
        examId: string;
        requestId: string;
        approvedBy: string;
        now: Date;
        /** D2.7 approval evidence; nullable for rows that predate the column. */
        verificationBasis?: string | null;
      },
    ): Promise<AdmissionRecoveryRequestRow | null> {
      const rows = await db
        .update(admissionSessionRecoveryRequests)
        .set({
          approvedAt: input.now,
          approvedBy: input.approvedBy,
          verificationBasis: input.verificationBasis ?? null,
          updatedAt: input.now,
        })
        .where(
          and(
            eq(admissionSessionRecoveryRequests.organizationId, orgId(ctx)),
            eq(admissionSessionRecoveryRequests.examId, input.examId),
            eq(admissionSessionRecoveryRequests.id, input.requestId),
            isNull(admissionSessionRecoveryRequests.approvedAt),
            isNull(admissionSessionRecoveryRequests.consumedAt),
            sql`${admissionSessionRecoveryRequests.expiresAt} > ${input.now.toISOString()}::timestamptz`,
          ),
        )
        .returning();
      return rows[0] ? toRow(rows[0]) : null;
    },

    /**
     * True when the exam has an APPROVED, unclaimed, unexpired provisional
     * recovery request (D2.5 enable-clearance). Roster-shaped requests belong
     * to the roster path and never block the provisional clearance.
     */
    async hasPendingUnrosteredByExam(
      ctx: TenantContext | RequestContext,
      examId: string,
      now: Date,
    ): Promise<boolean> {
      const rows = await db
        .select({ id: admissionSessionRecoveryRequests.id })
        .from(admissionSessionRecoveryRequests)
        .where(
          and(
            eq(admissionSessionRecoveryRequests.organizationId, orgId(ctx)),
            eq(admissionSessionRecoveryRequests.examId, examId),
            isNull(admissionSessionRecoveryRequests.rosterEntryId),
            isNotNull(admissionSessionRecoveryRequests.approvedAt),
            isNull(admissionSessionRecoveryRequests.consumedAt),
            gt(admissionSessionRecoveryRequests.expiresAt, now),
          ),
        )
        .limit(1);
      return rows.length > 0;
    },

    /**
     * D7.1 step 2 CAS: binds the initiating device to a pending handoff
     * proposal. Matches the row's own code digest + approval/TTL state, and
     * accepts only an EMPTY device digest or the SAME digest — the first
     * initiating device owns the code, a different device or an already
     * approved/consumed/expired proposal yields null (the caller answers
     * with the same-shape no-row response, no oracle).
     */
    async attachDeviceDigest(input: {
      requestId: string;
      handoffCodeDigest: string;
      deviceTokenDigest: string;
      now: Date;
    }): Promise<AdmissionRecoveryRequestRow | null> {
      const rows = await db
        .update(admissionSessionRecoveryRequests)
        .set({
          deviceTokenDigest: input.deviceTokenDigest,
          updatedAt: input.now,
        })
        .where(
          and(
            eq(admissionSessionRecoveryRequests.id, input.requestId),
            eq(
              admissionSessionRecoveryRequests.handoffCodeDigest,
              input.handoffCodeDigest,
            ),
            isNull(admissionSessionRecoveryRequests.approvedAt),
            isNull(admissionSessionRecoveryRequests.consumedAt),
            sql`${admissionSessionRecoveryRequests.expiresAt} > ${input.now.toISOString()}::timestamptz`,
            sql`(${admissionSessionRecoveryRequests.deviceTokenDigest} IS NULL OR ${admissionSessionRecoveryRequests.deviceTokenDigest} = ${input.deviceTokenDigest})`,
          ),
        )
        .returning();
      return rows[0] ? toRow(rows[0]) : null;
    },

    /**
     * Federated recovery origin lookup (D7.1 confirm/claim): the issuer
     * chain of a federated session is keyed by its launch grant, and grant
     * rows are immutable evidence — a plain tenant-scoped read resolves the
     * identifiers the caller then locks IN THE D7 ORDER (issuer → exam
     * binding → identity binding → profile → session). This lives beside the
     * recovery row accessors because the recovery re-checks are the only
     * consumer (launchGrantRepo stays the grant table's owner).
     */
    async findLaunchGrantOrigin(
      ctx: TenantContext | RequestContext,
      grantId: string,
    ): Promise<{ issuerId: string; externalExamKey: string } | null> {
      const rows = await db
        .select({
          issuerId: launchGrants.issuerId,
          externalExamKey: launchGrants.externalExamKey,
        })
        .from(launchGrants)
        .where(
          and(
            eq(launchGrants.organizationId, orgId(ctx)),
            eq(launchGrants.id, grantId),
          ),
        )
        .limit(1);
      return rows[0] ?? null;
    },

    /**
     * One-time claim CAS. Matches the request id + the device digest + the
     * approval + the TTL, stamps `consumed_at` and the NEW session id in one
     * statement. Unknown/mismatched/expired/consumed all yield null — the
     * caller returns one generic rejection (no oracle).
     */
    async consumeByRequestId(input: {
      requestId: string;
      deviceTokenDigest: string;
      newSessionId: string;
      now: Date;
    }): Promise<AdmissionRecoveryRequestRow | null> {
      const rows = await db
        .update(admissionSessionRecoveryRequests)
        .set({
          consumedAt: input.now,
          newSessionId: input.newSessionId,
          updatedAt: input.now,
        })
        .where(
          and(
            eq(admissionSessionRecoveryRequests.id, input.requestId),
            eq(
              admissionSessionRecoveryRequests.deviceTokenDigest,
              input.deviceTokenDigest,
            ),
            sql`${admissionSessionRecoveryRequests.approvedAt} IS NOT NULL`,
            isNull(admissionSessionRecoveryRequests.consumedAt),
            sql`${admissionSessionRecoveryRequests.expiresAt} > ${input.now.toISOString()}::timestamptz`,
          ),
        )
        .returning();
      return rows[0] ? toRow(rows[0]) : null;
    },
  };
}

export type AdmissionRecoveryRepo = ReturnType<
  typeof createAdmissionRecoveryRepo
>;
