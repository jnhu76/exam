import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, lte, sql } from "drizzle-orm";
import { externalResultOutbox } from "../schema/pg.js";
import type { ExternalResultOutboxStatus } from "../schema/pg.js";
import { executeInTransaction } from "../types.js";
import type { Database, TenantContext, TransactionDatabase } from "../types.js";
import { now, resolveOrganizationId } from "./baseRepo.js";

/**
 * Repository for the `external_result_outbox` delivery queue
 * (ADR-031 D8.3/D8.4, #645).
 *
 * INVARIANT (D8.3): the six ownership columns themselves
 * (organization_id, issuer_id, external_exam_key, external_subject,
 * attempt_no, result_version) are the delivery identity AND the
 * idempotency key — the repository never consults or adds a separate
 * hash/idempotency key. A row's `id` is the deliveryId (the Webhook JWS
 * jti) and its `payload` is the immutable projection snapshot; neither is
 * ever rewritten after insert. The repository writes no audit rows: D12
 * composes them in the caller's transaction, which is why the terminal
 * and cancelled dispositions below take the caller's branded transaction.
 *
 * PROTOCOL (D8.4): `claimDue` is one FOR UPDATE SKIP LOCKED statement that
 * charges `attempt_count` at claim time and re-checks the due conditions —
 * issuer enabled, exam binding active, identity binding active, webhook
 * endpoint set. The deployment ceiling (`integration.external_result`) and
 * the per-issuer in-flight cap are claim-side filters: with the ceiling off
 * the repository performs no delivery action at all (nothing claimed, no
 * sweep mutation), and rows of an issuer beyond its cap (in-flight rows
 * plus this statement's own allocation) stay pending uncharged and without
 * backoff — never a per-issuer lock outside the row.
 * `sent`/`retry_wait`/`dead`/`cancelled`/release transitions are fenced on
 * `status = 'processing' AND locked_by = workerInstanceId` and return null
 * with zero side effects when the fence is lost; a lock-timed-out
 * `processing` row is recovered back to `pending` keeping its charge.
 */
export type ExternalResultOutboxRow = typeof externalResultOutbox.$inferSelect;

/**
 * The controlled diagnostic projection (D8.4 :1643-1644, #645 C5.8): a
 * delivery row WITHOUT its payload snapshot. The immutable projection is the
 * delivery wire's property (Webhook JWS / Pull); the operator console gets
 * the state and evidence columns only, so the read face cannot leak the
 * payload at all.
 */
export type ExternalResultDeliveryDiagnosticRow = Omit<
  ExternalResultOutboxRow,
  "payload"
>;

/** Closed set of cancel reasons (the table's CHECK constraint). */
export type ExternalResultCancelReason =
  | "exam_binding_revoked"
  | "identity_binding_unbound";

/** The frozen projection snapshot (D8.2) a delivery row carries. */
export type ExternalResultProjectionPayload = Record<string, unknown>;

/** One `(attempt, issuer)` delivery identity to enqueue. */
export interface EnqueueExternalResultDueInput {
  issuerId: string;
  externalSubject: string;
  externalExamKey: string;
  attemptNo: number;
  resultVersion: number;
  /**
   * The deployment's bounded-retry ceiling (D8.4 :1641, `EXTERNAL_RESULT_
   * MAX_ATTEMPTS`), frozen onto the row at enqueue time — the loop's
   * dead-letter boundary reads the row, so the operator's configured value
   * must land here (the same threading as emailOutboxRepo.enqueue's
   * `input.maxAttempts`).
   */
  maxAttempts: number;
  payload: ExternalResultProjectionPayload;
}

/** Input for one claim round. */
export interface ClaimExternalResultDueInput {
  now: Date;
  workerInstanceId: string;
  batchSize: number;
  externalResultsEnabled: boolean;
  maxProcessingPerIssuer: number;
}

/** Delivery evidence recorded by a successful send. */
export interface ExternalResultSentEvidence {
  sentAt: Date;
  lastStatusCode: number | null;
}

/** Delivery evidence recorded by a schedulable failure. */
export interface ExternalResultRetryEvidence {
  lastError: string;
  nextAttemptAt: Date;
  lastStatusCode: number | null;
}

/** Delivery evidence recorded when a row dead-letters. */
export interface ExternalResultDeadEvidence {
  lastError: string;
  lastStatusCode: number | null;
}

/** A cancelled disposition reported back to the caller for its audit row. */
export interface ExternalResultCancelledDisposition {
  deliveryId: string;
  issuerId: string;
  cancelReason: ExternalResultCancelReason;
}

/**
 * Maps a raw snake_case database row (from raw SQL) to the outbox row
 * shape. Validates nullable fields according to the state model — does not
 * silently substitute defaults for malformed data.
 */
function mapRow(raw: Record<string, unknown>): ExternalResultOutboxRow {
  return {
    id: raw.id as string,
    organizationId: raw.organization_id as string,
    issuerId: raw.issuer_id as string,
    payload: raw.payload as ExternalResultProjectionPayload,
    externalSubject: raw.external_subject as string,
    externalExamKey: raw.external_exam_key as string,
    attemptNo: Number(raw.attempt_no),
    resultVersion: Number(raw.result_version),
    status: raw.status as ExternalResultOutboxStatus,
    attemptCount: Number(raw.attempt_count),
    maxAttempts: Number(raw.max_attempts),
    lockedAt: raw.locked_at ? new Date(raw.locked_at as string) : null,
    lockedBy: (raw.locked_by as string | null) ?? null,
    nextAttemptAt: raw.next_attempt_at
      ? new Date(raw.next_attempt_at as string)
      : null,
    sentAt: raw.sent_at ? new Date(raw.sent_at as string) : null,
    lastStatusCode:
      raw.last_status_code === null || raw.last_status_code === undefined
        ? null
        : Number(raw.last_status_code),
    lastError: (raw.last_error as string | null) ?? null,
    cancelReason: (raw.cancel_reason as string | null) ?? null,
    createdAt: new Date(raw.created_at as string),
    updatedAt: new Date(raw.updated_at as string),
  };
}

/** The active exam binding that maps the row's externalExamKey to an exam. */
function activeExamBindingExists() {
  return sql`EXISTS (
    SELECT 1 FROM external_exam_bindings AS exam_binding
    WHERE exam_binding.organization_id = delivery.organization_id
      AND exam_binding.issuer_id = delivery.issuer_id
      AND exam_binding.external_exam_key = delivery.external_exam_key
      AND exam_binding.status = 'active'
  )`;
}

/** The active identity binding that maps the row's externalSubject. */
function activeIdentityBindingExists() {
  return sql`EXISTS (
    SELECT 1 FROM external_identity_bindings AS identity_binding
    WHERE identity_binding.organization_id = delivery.organization_id
      AND identity_binding.issuer_id = delivery.issuer_id
      AND identity_binding.external_subject = delivery.external_subject
      AND identity_binding.status = 'active'
  )`;
}

/**
 * Creates a repository for the `external_result_outbox` table.
 *
 * Accepts `TenantContext` — the delivery loop projects a system/issuer
 * identity into `{ organizationId, auditActorId }` upstream and this
 * repository only scopes rows by `organizationId`.
 *
 * @param db - Drizzle database connection.
 */
export function createExternalResultOutboxRepo(db: Database) {
  /**
   * Enqueues one `(attempt, issuer)` delivery on the six-column identity
   * (D8.3). A fresh identity inserts a pending row with a fresh deliveryId
   * and the frozen payload; a live conflicting row (pending / processing /
   * retry_wait / sent / dead) is left completely untouched; a cancelled row
   * is re-armed to pending on the SAME deliveryId and payload — the caller
   * may supply a corrected snapshot but the frozen one stands (a result
   * correction is a NEW row at a new resultVersion, EXSEM-009).
   */
  async function enqueueDue(
    ctx: TenantContext,
    input: EnqueueExternalResultDueInput,
  ): Promise<void> {
    const orgId = resolveOrganizationId(ctx);
    const id = randomUUID();
    const tsParam = sql`${now().toISOString()}::timestamptz`;

    await db.execute(sql`
      INSERT INTO external_result_outbox (
        id, organization_id, issuer_id, payload, external_subject, external_exam_key,
        attempt_no, result_version, status, attempt_count, max_attempts, locked_at, locked_by,
        next_attempt_at, sent_at, last_status_code, last_error, cancel_reason, created_at, updated_at
      ) VALUES (
        ${id}, ${orgId}, ${input.issuerId}, ${JSON.stringify(input.payload)}::jsonb,
        ${input.externalSubject}, ${input.externalExamKey}, ${input.attemptNo}, ${input.resultVersion},
        'pending', 0, ${input.maxAttempts}, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
        ${tsParam}, ${tsParam}
      )
      ON CONFLICT (organization_id, issuer_id, external_exam_key, external_subject, attempt_no, result_version)
      DO UPDATE SET
        status = 'pending',
        cancel_reason = NULL,
        locked_at = NULL,
        locked_by = NULL,
        next_attempt_at = NULL,
        updated_at = ${tsParam}
      WHERE external_result_outbox.status = 'cancelled'
    `);
  }

  /**
   * Atomically claims up to `batchSize` due rows: one statement with
   * FOR UPDATE SKIP LOCKED (Acceptance 10), charging `attempt_count` at
   * claim time. The claim-time re-check mirrors the enqueue conditions
   * (D8.3/D8.4): issuer enabled with a webhook endpoint, exam binding
   * active, identity binding active. The deployment ceiling and the
   * per-issuer in-flight cap are claim-side filters — filtered rows are
   * never locked, never charged and never pushed into backoff.
   *
   * INVARIANT (D8.4 :1658-1666): the per-issuer cap bounds BOTH the
   * snapshot's in-flight `processing` rows AND this statement's own
   * allocation — each issuer contributes at most
   * `maxProcessingPerIssuer − in_flight` candidates per claim (its
   * oldest rows first). Counting only the snapshot would never bind a
   * sequential worker that fully drains every batch before claiming
   * again: one statement could hand the whole batch to a single stalled
   * upstream, monopolizing the loop's quota. Overshoot remains transient
   * (concurrent claims converge over subsequent rounds, no per-issuer
   * lock outside the row).
   *
   * Executes in READ COMMITTED isolation (like the email outbox claim):
   * short claim transactions, concurrent committed state visible, and
   * SKIP LOCKED supplies row-level work distribution.
   */
  async function claimDue(
    ctx: TenantContext,
    input: ClaimExternalResultDueInput,
  ): Promise<ExternalResultOutboxRow[]> {
    if (!input.externalResultsEnabled) {
      return [];
    }
    const orgId = resolveOrganizationId(ctx);
    const tsParam = sql`${input.now.toISOString()}::timestamptz`;

    const result = await executeInTransaction(
      db,
      async (tx) => {
        return await tx.execute<Record<string, unknown>>(sql`
          WITH ranked AS (
            SELECT
              delivery.id,
              delivery.created_at,
              (
                SELECT count(*) FROM external_result_outbox AS in_flight
                WHERE in_flight.organization_id = delivery.organization_id
                  AND in_flight.issuer_id = delivery.issuer_id
                  AND in_flight.status = 'processing'
              ) AS in_flight_count,
              ROW_NUMBER() OVER (
                PARTITION BY delivery.issuer_id
                ORDER BY delivery.created_at ASC, delivery.id ASC
              ) AS issuer_rank
            FROM external_result_outbox AS delivery
            WHERE delivery.organization_id = ${orgId}
              AND (
                delivery.status = 'pending'
                OR (
                  delivery.status = 'retry_wait'
                  AND delivery.next_attempt_at <= ${tsParam}
                )
              )
              AND EXISTS (
                SELECT 1 FROM external_issuers AS issuer
                WHERE issuer.id = delivery.issuer_id
                  AND issuer.status = 'enabled'
                  AND issuer.webhook_endpoint_url IS NOT NULL
              )
              AND ${activeExamBindingExists()}
              AND ${activeIdentityBindingExists()}
          ),
          candidates AS (
            SELECT delivery.id
            FROM external_result_outbox AS delivery
            JOIN ranked ON ranked.id = delivery.id
            WHERE ranked.in_flight_count < ${input.maxProcessingPerIssuer}
              AND ranked.issuer_rank
                <= ${input.maxProcessingPerIssuer} - ranked.in_flight_count
            ORDER BY delivery.created_at ASC, delivery.id ASC
            LIMIT ${input.batchSize}
            FOR UPDATE OF delivery SKIP LOCKED
          )
          UPDATE external_result_outbox AS delivery
          SET
            status = 'processing',
            locked_at = ${tsParam},
            locked_by = ${input.workerInstanceId},
            attempt_count = delivery.attempt_count + 1,
            updated_at = ${tsParam}
          FROM candidates
          WHERE delivery.id = candidates.id
          RETURNING delivery.*;
        `);
      },
      { isolationLevel: "read committed" },
    );

    return result.map(mapRow);
  }

  /**
   * Recovers abandoned `processing` rows: rows locked longer than
   * `lockTimeoutMs` ago return to `pending` with the lock cleared, keeping
   * the attempt charge taken by the lost claim (at-least-once). Fresh locks
   * and other statuses are untouched. Returns the recovered row count.
   */
  async function recoverAbandoned(
    ctx: TenantContext,
    nowDate: Date,
    lockTimeoutMs: number,
  ): Promise<number> {
    const orgId = resolveOrganizationId(ctx);
    const cutoff = new Date(nowDate.getTime() - lockTimeoutMs);

    const result = await db
      .update(externalResultOutbox)
      .set({
        status: "pending",
        lockedAt: null,
        lockedBy: null,
        updatedAt: nowDate,
      })
      .where(
        and(
          eq(externalResultOutbox.organizationId, orgId),
          eq(externalResultOutbox.status, "processing"),
          lte(externalResultOutbox.lockedAt, cutoff),
        ),
      );
    return result.count ?? 0;
  }

  /**
   * Marks a held row as `sent` with the send evidence and clears the lock.
   *
   * Ownership-fenced: only succeeds while the row is `processing` and
   * locked by `workerInstanceId`; returns null with zero side effects when
   * the fence is lost.
   */
  async function markSent(
    ctx: TenantContext,
    deliveryId: string,
    evidence: ExternalResultSentEvidence,
    workerInstanceId: string,
  ): Promise<ExternalResultOutboxRow | null> {
    const [updated] = await db
      .update(externalResultOutbox)
      .set({
        status: "sent",
        sentAt: evidence.sentAt,
        lastStatusCode: evidence.lastStatusCode,
        nextAttemptAt: null,
        lockedAt: null,
        lockedBy: null,
        updatedAt: now(),
      })
      .where(
        and(
          eq(externalResultOutbox.organizationId, resolveOrganizationId(ctx)),
          eq(externalResultOutbox.id, deliveryId),
          eq(externalResultOutbox.status, "processing"),
          eq(externalResultOutbox.lockedBy, workerInstanceId),
        ),
      )
      .returning();
    return updated ?? null;
  }

  /**
   * Marks a held row as `retry_wait` with the sanitized failure evidence
   * and the caller-computed retry time. The claim-time charge stands; this
   * fenced move does not re-charge.
   *
   * Ownership-fenced like {@link markSent}.
   */
  async function markRetryWait(
    ctx: TenantContext,
    deliveryId: string,
    evidence: ExternalResultRetryEvidence,
    workerInstanceId: string,
  ): Promise<ExternalResultOutboxRow | null> {
    const [updated] = await db
      .update(externalResultOutbox)
      .set({
        status: "retry_wait",
        lastError: evidence.lastError,
        nextAttemptAt: evidence.nextAttemptAt,
        lastStatusCode: evidence.lastStatusCode,
        lockedAt: null,
        lockedBy: null,
        updatedAt: now(),
      })
      .where(
        and(
          eq(externalResultOutbox.organizationId, resolveOrganizationId(ctx)),
          eq(externalResultOutbox.id, deliveryId),
          eq(externalResultOutbox.status, "processing"),
          eq(externalResultOutbox.lockedBy, workerInstanceId),
        ),
      )
      .returning();
    return updated ?? null;
  }

  /**
   * Marks a held row as terminal `dead` with the sanitized failure
   * evidence. Runs on the CALLER's transaction so the D12 dead-letter audit
   * row composes and rolls back atomically with the status transition.
   *
   * Ownership-fenced like {@link markSent}.
   */
  async function markDead(
    tx: TransactionDatabase,
    ctx: TenantContext,
    deliveryId: string,
    evidence: ExternalResultDeadEvidence,
    workerInstanceId: string,
  ): Promise<ExternalResultOutboxRow | null> {
    const [updated] = await tx
      .update(externalResultOutbox)
      .set({
        status: "dead",
        lastError: evidence.lastError,
        lastStatusCode: evidence.lastStatusCode,
        nextAttemptAt: null,
        lockedAt: null,
        lockedBy: null,
        updatedAt: now(),
      })
      .where(
        and(
          eq(externalResultOutbox.organizationId, resolveOrganizationId(ctx)),
          eq(externalResultOutbox.id, deliveryId),
          eq(externalResultOutbox.status, "processing"),
          eq(externalResultOutbox.lockedBy, workerInstanceId),
        ),
      )
      .returning();
    return updated ?? null;
  }

  /**
   * Cancels a held row with the closed-set reason and clears the lock in
   * the same statement (cancelled rows never hold a lock). Used when the
   * send-precheck finds the authorization basis gone. The claim-time
   * charge stands. Runs on the CALLER's transaction (D12 audit composes
   * with the cancel).
   *
   * Ownership-fenced like {@link markSent}.
   */
  async function markCancelledFenced(
    tx: TransactionDatabase,
    ctx: TenantContext,
    deliveryId: string,
    reason: { cancelReason: ExternalResultCancelReason },
    workerInstanceId: string,
  ): Promise<ExternalResultOutboxRow | null> {
    const [updated] = await tx
      .update(externalResultOutbox)
      .set({
        status: "cancelled",
        cancelReason: reason.cancelReason,
        lockedAt: null,
        lockedBy: null,
        updatedAt: now(),
      })
      .where(
        and(
          eq(externalResultOutbox.organizationId, resolveOrganizationId(ctx)),
          eq(externalResultOutbox.id, deliveryId),
          eq(externalResultOutbox.status, "processing"),
          eq(externalResultOutbox.lockedBy, workerInstanceId),
        ),
      )
      .returning();
    return updated ?? null;
  }

  /**
   * Releases a held row without a terminal outcome: a row carrying a
   * scheduled retry returns to `retry_wait` at its own `next_attempt_at`
   * (no backoff bypass), otherwise to `pending`. The claim charge stands.
   *
   * Ownership-fenced like {@link markSent}.
   */
  async function releaseFenced(
    ctx: TenantContext,
    deliveryId: string,
    workerInstanceId: string,
  ): Promise<ExternalResultOutboxRow | null> {
    const [updated] = await db
      .update(externalResultOutbox)
      .set({
        status: sql`CASE WHEN ${externalResultOutbox.nextAttemptAt} IS NOT NULL THEN 'retry_wait' ELSE 'pending' END`,
        lockedAt: null,
        lockedBy: null,
        updatedAt: now(),
      })
      .where(
        and(
          eq(externalResultOutbox.organizationId, resolveOrganizationId(ctx)),
          eq(externalResultOutbox.id, deliveryId),
          eq(externalResultOutbox.status, "processing"),
          eq(externalResultOutbox.lockedBy, workerInstanceId),
        ),
      )
      .returning();
    return updated ?? null;
  }

  /**
   * Pre-claim sweep over UNCLAIMED rows (pending / retry_wait) whose
   * authorization basis is gone: a revoked exam binding cancels with
   * 'exam_binding_revoked', an unbound identity cancels with
   * 'identity_binding_unbound' (Acceptance 17 — binding revocation cancels;
   * a disabled issuer, a cleared webhook or a withdrawn ceiling only pause,
   * which falls out as: rows with active bindings are simply left in their
   * state). Held and terminal rows are never touched. Returns the cancelled
   * dispositions in one batch so the caller audits them in the same
   * transaction (D8.4/D12); everything here rolls back with that
   * transaction. With the deployment ceiling off the sweep is a no-op —
   * a paused deployment keeps every row in its state.
   */
  async function classifyAndDispose(
    tx: TransactionDatabase,
    ctx: TenantContext,
    options: { externalResultsEnabled: boolean },
  ): Promise<ExternalResultCancelledDisposition[]> {
    if (!options.externalResultsEnabled) {
      return [];
    }
    const orgId = resolveOrganizationId(ctx);
    const tsParam = sql`${now().toISOString()}::timestamptz`;

    const rows = await tx.execute<Record<string, unknown>>(sql`
      WITH doomed AS (
        SELECT delivery.id, delivery.issuer_id,
          CASE
            WHEN NOT ${activeExamBindingExists()} THEN 'exam_binding_revoked'
            WHEN NOT ${activeIdentityBindingExists()} THEN 'identity_binding_unbound'
            ELSE NULL
          END AS cancel_reason
        FROM external_result_outbox AS delivery
        WHERE delivery.organization_id = ${orgId}
          AND delivery.status IN ('pending', 'retry_wait')
      )
      UPDATE external_result_outbox AS delivery
      SET
        status = 'cancelled',
        cancel_reason = doomed.cancel_reason,
        locked_at = NULL,
        locked_by = NULL,
        updated_at = ${tsParam}
      FROM doomed
      WHERE delivery.id = doomed.id AND doomed.cancel_reason IS NOT NULL
      RETURNING delivery.id AS delivery_id, delivery.issuer_id, delivery.cancel_reason
    `);

    return rows.map((raw) => ({
      deliveryId: raw.delivery_id as string,
      issuerId: raw.issuer_id as string,
      cancelReason: raw.cancel_reason as ExternalResultCancelReason,
    }));
  }

  /**
   * Controlled diagnostic read face (D8.4 :1643-1644, #645 C5.8): the
   * operator console lists a tenant's delivery rows — filterable by issuer
   * and/or status, newest first within a bounded window (default and hard
   * cap 100) — so dead letters are visible for triage and requeue. Returns
   * the {@link ExternalResultDeliveryDiagnosticRow} projection: the payload
   * snapshot is structurally absent, so no caller of this face can echo it.
   */
  async function listDeliveries(
    ctx: TenantContext,
    options: {
      issuerId?: string;
      status?: ExternalResultOutboxStatus;
      limit?: number;
    } = {},
  ): Promise<ExternalResultDeliveryDiagnosticRow[]> {
    const orgId = resolveOrganizationId(ctx);
    const conditions = [eq(externalResultOutbox.organizationId, orgId)];
    if (options.issuerId !== undefined) {
      conditions.push(eq(externalResultOutbox.issuerId, options.issuerId));
    }
    if (options.status !== undefined) {
      conditions.push(eq(externalResultOutbox.status, options.status));
    }
    // Bounded read (the auditLogRepo.listFiltered discipline): the delivery
    // table grows linearly with graded attempts × issuers, so the console
    // window defaults to — and can never exceed — 100 newest rows.
    const limit = Math.max(1, Math.min(options.limit ?? 100, 100));
    return await db
      .select({
        id: externalResultOutbox.id,
        organizationId: externalResultOutbox.organizationId,
        issuerId: externalResultOutbox.issuerId,
        externalSubject: externalResultOutbox.externalSubject,
        externalExamKey: externalResultOutbox.externalExamKey,
        attemptNo: externalResultOutbox.attemptNo,
        resultVersion: externalResultOutbox.resultVersion,
        status: externalResultOutbox.status,
        attemptCount: externalResultOutbox.attemptCount,
        maxAttempts: externalResultOutbox.maxAttempts,
        lockedAt: externalResultOutbox.lockedAt,
        lockedBy: externalResultOutbox.lockedBy,
        nextAttemptAt: externalResultOutbox.nextAttemptAt,
        sentAt: externalResultOutbox.sentAt,
        lastStatusCode: externalResultOutbox.lastStatusCode,
        lastError: externalResultOutbox.lastError,
        cancelReason: externalResultOutbox.cancelReason,
        createdAt: externalResultOutbox.createdAt,
        updatedAt: externalResultOutbox.updatedAt,
      })
      .from(externalResultOutbox)
      .where(and(...conditions))
      .orderBy(
        desc(externalResultOutbox.createdAt),
        asc(externalResultOutbox.id),
      )
      .limit(limit);
  }

  /**
   * The dead-letter requeue write face (D8.4 :1645-1646, #645 C5.8): resets
   * a `dead` row to `pending` — lock evidence and any scheduled retry
   * cleared so the next claim round picks it up — while keeping the claim
   * charge (the bounded-retry budget is not reset). Runs on the CALLER's
   * transaction so the D12 requeue audit composes and rolls back with the
   * transition. The row is taken FOR UPDATE first, so concurrent requeues
   * serialize: the loser observes the already-pending state as a conflict.
   * Cross-organization ids read as missing.
   */
  async function requeueDead(
    tx: TransactionDatabase,
    ctx: TenantContext,
    deliveryId: string,
  ): Promise<
    | { outcome: "missing" }
    | { outcome: "conflict"; status: ExternalResultOutboxStatus }
    | { outcome: "requeued"; row: ExternalResultOutboxRow }
  > {
    const orgId = resolveOrganizationId(ctx);
    const [locked] = await tx
      .select()
      .from(externalResultOutbox)
      .for("update")
      .where(
        and(
          eq(externalResultOutbox.organizationId, orgId),
          eq(externalResultOutbox.id, deliveryId),
        ),
      );
    if (!locked) {
      return { outcome: "missing" };
    }
    if (locked.status !== "dead") {
      return { outcome: "conflict", status: locked.status };
    }
    const [updated] = await tx
      .update(externalResultOutbox)
      .set({
        status: "pending",
        lockedAt: null,
        lockedBy: null,
        nextAttemptAt: null,
        updatedAt: now(),
      })
      .where(
        and(
          eq(externalResultOutbox.organizationId, orgId),
          eq(externalResultOutbox.id, deliveryId),
          eq(externalResultOutbox.status, "dead"),
        ),
      )
      .returning();
    return updated
      ? { outcome: "requeued", row: updated }
      : { outcome: "missing" };
  }

  return {
    enqueueDue,
    claimDue,
    recoverAbandoned,
    markSent,
    markRetryWait,
    markDead,
    markCancelledFenced,
    releaseFenced,
    classifyAndDispose,
    listDeliveries,
    requeueDead,
  };
}

export type ExternalResultOutboxRepo = ReturnType<
  typeof createExternalResultOutboxRepo
>;
