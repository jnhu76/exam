import { randomUUID } from "node:crypto";
import type { AttemptLeaseHolderKind, RequestContext } from "@exam/domain";
import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import {
  attemptLeaseHandoffs,
  attemptLeases,
  attemptLeaseTakeoverRequests,
  examAttempts,
} from "../schema/pg.js";
import type { Database, TenantContext } from "../types.js";
import { resolveOrganizationId } from "./baseRepo.js";

export type AttemptLeaseRow = typeof attemptLeases.$inferSelect;
export type AttemptLeaseHandoffRow = typeof attemptLeaseHandoffs.$inferSelect;
export type AttemptLeaseTakeoverRequestRow =
  typeof attemptLeaseTakeoverRequests.$inferSelect;

/**
 * Tenant-scoped repository for the ADR-030 D8 answer-lease entities.
 *
 * EVERY read/write filters by `ctx.organizationId` (org anchor). The lease
 * token digest is only ever compared/inserted, never returned as a raw token:
 * callers hold the raw token and hash it before calling in.
 *
 * Concurrency contract:
 *   - `advanceGeneration` is the single CAS that advances
 *     `exam_attempts.lease_generation` for an expected generation. Two
 *     takeover instructions on the same old generation therefore cannot both
 *     win, even if the row lock protocol were bypassed.
 *   - `consumeHandoff` is the one-time claim CAS (`consumed_at IS NULL AND
 *     expires_at > now`).
 *   - Inserting a second ACTIVE lease for one attempt is rejected by the
 *     partial unique index `attempt_leases_org_attempt_active_unique`; the
 *     caller supersedes/revokes the old row in the same transaction.
 */
export function createAttemptLeaseRepo(db: Database) {
  /**
   * The active lease row for an attempt (revoked/superseded NULL). Expiry is
   * deliberately NOT part of this predicate: an expired row still occupies
   * the partial unique index and must be revoked before a replacement is
   * minted. Callers compare `expiresAt` against their authoritative `now`.
   */
  async function findActiveByAttempt(
    ctx: TenantContext | RequestContext,
    attemptId: string,
  ): Promise<AttemptLeaseRow | null> {
    const rows = await db
      .select()
      .from(attemptLeases)
      .where(
        and(
          eq(attemptLeases.organizationId, resolveOrganizationId(ctx)),
          eq(attemptLeases.attemptId, attemptId),
          isNull(attemptLeases.revokedAt),
          isNull(attemptLeases.supersededAt),
        ),
      );
    return (rows[0] as AttemptLeaseRow | undefined) ?? null;
  }

  /** Loads one lease row by id, org-scoped (audit/evidence reads). */
  async function findById(
    ctx: TenantContext | RequestContext,
    leaseId: string,
  ): Promise<AttemptLeaseRow | null> {
    const rows = await db
      .select()
      .from(attemptLeases)
      .where(
        and(
          eq(attemptLeases.organizationId, resolveOrganizationId(ctx)),
          eq(attemptLeases.id, leaseId),
        ),
      );
    return (rows[0] as AttemptLeaseRow | undefined) ?? null;
  }

  /**
   * Reads the CURRENT generation authority (`exam_attempts.lease_generation`).
   * Returns null when the attempt row does not exist in this organization.
   */
  async function readGeneration(
    ctx: TenantContext | RequestContext,
    attemptId: string,
  ): Promise<number | null> {
    const rows = await db
      .select({ generation: examAttempts.leaseGeneration })
      .from(examAttempts)
      .where(
        and(
          eq(examAttempts.organizationId, resolveOrganizationId(ctx)),
          eq(examAttempts.id, attemptId),
        ),
      );
    return rows[0]?.generation ?? null;
  }

  /**
   * The generation CAS. Sets `lease_generation = lease_generation + 1` iff the
   * current value equals `expectedGeneration`; returns the new value or null
   * when the predicate matched zero rows (generation already advanced, or the
   * attempt is not in this organization). Callers run this under the Attempt
   * row lock; the predicate is the DB backstop, not the sole arbiter.
   */
  async function advanceGeneration(
    ctx: TenantContext | RequestContext,
    attemptId: string,
    expectedGeneration: number,
    now: Date,
  ): Promise<number | null> {
    const rows = await db
      .update(examAttempts)
      .set({
        leaseGeneration: sql`${examAttempts.leaseGeneration} + 1`,
        updatedAt: now,
      })
      .where(
        and(
          eq(examAttempts.organizationId, resolveOrganizationId(ctx)),
          eq(examAttempts.id, attemptId),
          eq(examAttempts.leaseGeneration, expectedGeneration),
        ),
      )
      .returning({ generation: examAttempts.leaseGeneration });
    return rows[0]?.generation ?? null;
  }

  /**
   * Locks the attempt row for the takeover-request idempotency check. Callers
   * combine this with READ COMMITTED so a concurrent same-session request
   * blocks, then observes the winner's committed request row instead of
   * inserting a second non-bearer locator. Returns false when the attempt is
   * not in this organization.
   */
  async function lockAttemptForTakeoverRequest(
    ctx: TenantContext | RequestContext,
    attemptId: string,
  ): Promise<boolean> {
    const rows = await db
      .select({ id: examAttempts.id })
      .from(examAttempts)
      .where(
        and(
          eq(examAttempts.organizationId, resolveOrganizationId(ctx)),
          eq(examAttempts.id, attemptId),
        ),
      )
      .for("update");
    return rows.length > 0;
  }

  /**
   * Clears an EXPIRED active lease so a replacement can be minted. The row is
   * DELETED, not merely revoked: `attempt_leases_org_attempt_generation_unique`
   * reserves the (attempt, generation) key for the row's lifetime, so a
   * revoked expired row would still block the legitimate same-generation
   * re-issue. The expired row is no longer an authority (no holder proof;
   * attempt/interruption records remain the evidence). Returns the number of
   * rows cleared.
   */
  async function revokeExpiredActive(
    ctx: TenantContext | RequestContext,
    attemptId: string,
    now: Date,
  ): Promise<number> {
    const rows = await db
      .delete(attemptLeases)
      .where(
        and(
          eq(attemptLeases.organizationId, resolveOrganizationId(ctx)),
          eq(attemptLeases.attemptId, attemptId),
          isNull(attemptLeases.revokedAt),
          isNull(attemptLeases.supersededAt),
          sql`${attemptLeases.expiresAt} <= ${now.toISOString()}::timestamptz`,
        ),
      )
      .returning({ id: attemptLeases.id });
    return rows.length;
  }

  /**
   * Row-version touch on the attempt, in the SAME transaction as a lease
   * mint. Under REPEATABLE READ, a concurrent protected transaction that
   * snapshotted before the mint but acquires the Attempt row lock afterwards
   * observes a concurrent update (40001) and the whole transaction retries
   * onto the new snapshot — where the winner's active lease is visible. This
   * is what converges concurrent generation-0 first requests (take×take /
   * take×save / take×submit) onto ONE lease instead of a unique violation.
   */
  async function touchAttemptRow(
    ctx: TenantContext | RequestContext,
    attemptId: string,
    now: Date,
  ): Promise<void> {
    await db
      .update(examAttempts)
      .set({ updatedAt: now })
      .where(
        and(
          eq(examAttempts.organizationId, resolveOrganizationId(ctx)),
          eq(examAttempts.id, attemptId),
        ),
      );
  }

  /** Inserts one lease row (the caller has already established generation). */
  async function insertLease(
    ctx: TenantContext | RequestContext,
    input: {
      attemptId: string;
      generation: number;
      holderKind: AttemptLeaseHolderKind;
      holderSessionId: string;
      tokenDigest: string;
      now: Date;
      expiresAt: Date;
    },
  ): Promise<AttemptLeaseRow> {
    const rows = await db
      .insert(attemptLeases)
      .values({
        id: randomUUID(),
        organizationId: resolveOrganizationId(ctx),
        attemptId: input.attemptId,
        generation: input.generation,
        holderKind: input.holderKind,
        holderSessionId: input.holderSessionId,
        tokenDigest: input.tokenDigest,
        issuedAt: input.now,
        expiresAt: input.expiresAt,
        createdAt: input.now,
        updatedAt: input.now,
      })
      .returning();
    return rows[0]!;
  }

  /**
   * Marks the current active lease superseded (handoff replacement). Returns
   * the affected row or null when no active lease existed.
   */
  async function supersedeActive(
    ctx: TenantContext | RequestContext,
    attemptId: string,
    now: Date,
  ): Promise<AttemptLeaseRow | null> {
    const rows = await db
      .update(attemptLeases)
      .set({ supersededAt: now, updatedAt: now })
      .where(
        and(
          eq(attemptLeases.organizationId, resolveOrganizationId(ctx)),
          eq(attemptLeases.attemptId, attemptId),
          isNull(attemptLeases.revokedAt),
          isNull(attemptLeases.supersededAt),
        ),
      )
      .returning();
    return (rows[0] as AttemptLeaseRow | undefined) ?? null;
  }

  /**
   * Marks the current active lease revoked (security revoke). Returns the
   * affected row or null when no active lease existed.
   */
  async function revokeActive(
    ctx: TenantContext | RequestContext,
    attemptId: string,
    now: Date,
  ): Promise<AttemptLeaseRow | null> {
    const rows = await db
      .update(attemptLeases)
      .set({ revokedAt: now, updatedAt: now })
      .where(
        and(
          eq(attemptLeases.organizationId, resolveOrganizationId(ctx)),
          eq(attemptLeases.attemptId, attemptId),
          isNull(attemptLeases.revokedAt),
          isNull(attemptLeases.supersededAt),
        ),
      )
      .returning();
    return (rows[0] as AttemptLeaseRow | undefined) ?? null;
  }

  /**
   * Exam-scoped read model for the admission console (ADR-030 D6): every
   * lease row whose attempt belongs to the exam, with the attempt's CURRENT
   * `lease_generation`. The route maps this to a DTO without token digests.
   */
  async function listByExam(
    ctx: TenantContext | RequestContext,
    examId: string,
  ): Promise<
    Array<
      AttemptLeaseRow & {
        attemptStatus: string;
        leaseGeneration: number;
      }
    >
  > {
    const rows = await db
      .select({
        lease: attemptLeases,
        attemptStatus: examAttempts.status,
        leaseGeneration: examAttempts.leaseGeneration,
      })
      .from(attemptLeases)
      .innerJoin(
        examAttempts,
        and(
          eq(attemptLeases.organizationId, examAttempts.organizationId),
          eq(attemptLeases.attemptId, examAttempts.id),
        ),
      )
      .where(
        and(
          eq(attemptLeases.organizationId, resolveOrganizationId(ctx)),
          eq(examAttempts.examId, examId),
        ),
      )
      .orderBy(asc(attemptLeases.issuedAt), asc(attemptLeases.id));
    return rows.map((row) => ({
      ...row.lease,
      attemptStatus: row.attemptStatus,
      leaseGeneration: row.leaseGeneration,
    }));
  }

  /** Creates the operator-facing (non-bearer) takeover request record. */
  async function createTakeoverRequest(
    ctx: TenantContext | RequestContext,
    input: {
      id: string;
      attemptId: string;
      targetSessionId: string;
      now: Date;
      expiresAt: Date;
    },
  ): Promise<AttemptLeaseTakeoverRequestRow> {
    const rows = await db
      .insert(attemptLeaseTakeoverRequests)
      .values({
        id: input.id,
        organizationId: resolveOrganizationId(ctx),
        attemptId: input.attemptId,
        targetSessionId: input.targetSessionId,
        expiresAt: input.expiresAt,
        createdAt: input.now,
      })
      .returning();
    return rows[0]!;
  }

  /**
   * Loads a takeover request by (attempt, requestId), org-scoped. Callers
   * validate `expiresAt`, the attempt binding, and the target-session binding
   * — a request id alone never authorizes anything.
   */
  async function findTakeoverRequest(
    ctx: TenantContext | RequestContext,
    attemptId: string,
    requestId: string,
  ): Promise<AttemptLeaseTakeoverRequestRow | null> {
    const rows = await db
      .select()
      .from(attemptLeaseTakeoverRequests)
      .where(
        and(
          eq(
            attemptLeaseTakeoverRequests.organizationId,
            resolveOrganizationId(ctx),
          ),
          eq(attemptLeaseTakeoverRequests.attemptId, attemptId),
          eq(attemptLeaseTakeoverRequests.id, requestId),
        ),
      );
    return (rows[0] as AttemptLeaseTakeoverRequestRow | undefined) ?? null;
  }

  /**
   * Latest UNEXPIRED takeover request for one (attempt, target session).
   * `takeover-request` is idempotent per device: a retried request returns the
   * same non-bearer id instead of accumulating pending rows. Expiry is the
   * repository's authoritative timestamp (`now`), not the database clock.
   */
  async function findPendingTakeoverRequest(
    ctx: TenantContext | RequestContext,
    input: {
      attemptId: string;
      targetSessionId: string;
      now: Date;
    },
  ): Promise<AttemptLeaseTakeoverRequestRow | null> {
    const rows = await db
      .select()
      .from(attemptLeaseTakeoverRequests)
      .where(
        and(
          eq(
            attemptLeaseTakeoverRequests.organizationId,
            resolveOrganizationId(ctx),
          ),
          eq(attemptLeaseTakeoverRequests.attemptId, input.attemptId),
          eq(
            attemptLeaseTakeoverRequests.targetSessionId,
            input.targetSessionId,
          ),
          sql`${attemptLeaseTakeoverRequests.expiresAt} > ${input.now.toISOString()}::timestamptz`,
        ),
      )
      .orderBy(
        desc(attemptLeaseTakeoverRequests.createdAt),
        desc(attemptLeaseTakeoverRequests.id),
      )
      .limit(1);
    return (rows[0] as AttemptLeaseTakeoverRequestRow | undefined) ?? null;
  }

  /** Creates one handoff (same transaction as the generation advance). */
  async function createHandoff(
    ctx: TenantContext | RequestContext,
    input: {
      id: string;
      attemptId: string;
      requestId: string;
      generation: number;
      operationId: string;
      targetSessionId: string;
      now: Date;
      expiresAt: Date;
    },
  ): Promise<AttemptLeaseHandoffRow> {
    const rows = await db
      .insert(attemptLeaseHandoffs)
      .values({
        id: input.id,
        organizationId: resolveOrganizationId(ctx),
        attemptId: input.attemptId,
        requestId: input.requestId,
        generation: input.generation,
        operationId: input.operationId,
        targetSessionId: input.targetSessionId,
        expiresAt: input.expiresAt,
        createdAt: input.now,
        updatedAt: input.now,
      })
      .returning();
    return rows[0]!;
  }

  /**
   * One-time claim CAS. Matches the handoff by attempt + request id + the
   * CLAIMING session and the CURRENT attempt generation, requires it
   * unconsumed and unexpired, and stamps `consumed_at` in the same statement.
   * A session mismatch, a consumed/expired handoff, or a generation that moved
   * on all yield zero rows — the same refusal shape (no oracle).
   */
  async function consumeHandoff(
    ctx: TenantContext | RequestContext,
    input: {
      attemptId: string;
      requestId: string;
      targetSessionId: string;
      generation: number;
      now: Date;
    },
  ): Promise<AttemptLeaseHandoffRow | null> {
    const rows = await db
      .update(attemptLeaseHandoffs)
      .set({ consumedAt: input.now, updatedAt: input.now })
      .where(
        and(
          eq(attemptLeaseHandoffs.organizationId, resolveOrganizationId(ctx)),
          eq(attemptLeaseHandoffs.attemptId, input.attemptId),
          eq(attemptLeaseHandoffs.requestId, input.requestId),
          eq(attemptLeaseHandoffs.targetSessionId, input.targetSessionId),
          eq(attemptLeaseHandoffs.generation, input.generation),
          isNull(attemptLeaseHandoffs.consumedAt),
          sql`${attemptLeaseHandoffs.expiresAt} > ${input.now.toISOString()}::timestamptz`,
        ),
      )
      .returning();
    return (rows[0] as AttemptLeaseHandoffRow | undefined) ?? null;
  }

  return {
    findActiveByAttempt,
    findById,
    listByExam,
    readGeneration,
    advanceGeneration,
    lockAttemptForTakeoverRequest,
    revokeExpiredActive,
    insertLease,
    touchAttemptRow,
    supersedeActive,
    revokeActive,
    createTakeoverRequest,
    findTakeoverRequest,
    findPendingTakeoverRequest,
    createHandoff,
    consumeHandoff,
  };
}
