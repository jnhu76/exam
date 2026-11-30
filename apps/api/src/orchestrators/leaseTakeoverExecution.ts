import { randomUUID } from "node:crypto";
import type { FastifyRequest } from "fastify";
import type {
  AttemptLeaseTakeoverMode,
  ExamAttempt,
  LeaseTakeoverResultPayload,
  RequestContext,
} from "@exam/domain";
import {
  DEFAULT_LEASE_HANDOFF_TTL_SECONDS,
  IdempotencyConflictError,
  InvalidStateTransitionError,
  LeaseConflictError,
  NotFoundError,
  canonicalizeAttemptCommandRequest,
  isTerminalAttemptStatus,
} from "@exam/domain";
import type { AttemptCommandReceiptRecord } from "@exam/contracts";
import type { AttemptCommandDisposition } from "@exam/contracts";
import { executeInTransaction } from "@exam/db/types";
import type { TransactionDatabase } from "@exam/db/types";
import { createAttemptRepo } from "@exam/db/repository/attemptRepo";
import { createExamRepo } from "@exam/db/repository/examRepo";
import { createEnrollmentRepo } from "@exam/db/repository/enrollmentRepo";
import { createAttemptGradingEntryRepo } from "@exam/db/repository/attemptGradingEntryRepo";
import { createAttemptInterruptionRepo } from "@exam/db/repository/attemptInterruptionRepo";
import { createAttemptInterruptionEventRepo } from "@exam/db/repository/attemptInterruptionEventRepo";
import { createAttemptTimeAdjustmentRepo } from "@exam/db/repository/attemptTimeAdjustmentRepo";
import { createAttemptCommandReceiptRepo } from "@exam/db/repository/attemptCommandReceiptRepo";
import { createAttemptLeaseRepo } from "@exam/db/repository/attemptLeaseRepo";
import {
  ensureAttemptDeadlineReconciled,
  lockEnrollmentAndAttempt,
  restoreInterruptedAttempt,
} from "@exam/exam-engine";
import type { SubmitInterruptionResolution } from "@exam/exam-engine";
import type { AttemptCommandReceiptRow } from "@exam/db/repository/attemptCommandReceiptRepo";
import {
  createExamEngineRepos,
  createGradingWorksetRepoAdapter,
  createInterruptionEpisodeRepoAdapter,
  createInterruptionEventRepoAdapter,
  createTimeAdjustmentRepoAdapter,
} from "../adapters/repoAdapters.js";
import { recordAtomicHttpAudit } from "../audit/auditWriter.js";
import {
  matchAttemptCommandReceiptOperationUniqueViolation,
  parseAndClassifyStoredReceipt,
  receiptRowToRecord,
} from "./attemptCommandReceiptExecution.js";

/**
 * Authorized device-takeover execution (ADR-030 D8, #645).
 *
 * The ONE production implementation of the staff takeover command, shared by
 * the HTTP route and the deterministic concurrency tests.
 *
 * Transaction order (frozen by ADR-030 D8):
 *   pre-read receipt (non-locking) → replay/conflict fast path
 *   → BEGIN (REPEATABLE READ; executeInTransaction retries 40001)
 *   → re-read receipt under the first lock (same-operationId race replay)
 *   → Enrollment → Attempt → Exam FOR UPDATE (canonical lock order)
 *   → ensureAttemptDeadlineReconciled (the reconciliation write is the
 *     deadline authority; an expired attempt freezes terminal HERE)
 *   → terminal → durable `no_change` receipt with terminal=true, no
 *     generation advance, no handoff
 *   → status must be in_progress|disrupted, else INVALID_STATE_TRANSITION
 *   → current generation must equal expectedGeneration, else 409
 *     LEASE_CONFLICT (no receipt, no handoff — the at-most-one-winner branch)
 *   → disrupted: restoreInterruptedAttempt({compensation:"none",
 *     expectedGeneration}) in the SAME transaction (zero compensation; the
 *     restore's own reconciliation may still freeze terminal → terminal
 *     receipt, no advance)
 *   → insert the `lease_takeover` receipt (receipt-first, immutable planned
 *     fact)
 *   → advanceGeneration CAS (DB backstop; under the A lock the row is ours)
 *   → handoff: supersede active lease + insert one-time handoff
 *     revoke: revoke active lease, no handoff
 *   → lastActivityAt = greatest(lastActivityAt, now)
 *   → atomic audit attempt.lease.takeover / attempt.lease.revoke
 *   → COMMIT
 *   on the exact 23505 of the receipt operation unique (different attempts,
 *   same operationId): fresh read + classify → replay/conflict.
 *
 * `operationId` is the durable idempotency identity: a replay returns the
 * STORED immutable fact, never a re-derived live projection.
 */
export interface LeaseTakeoverOperationInput {
  attemptId: string;
  operationId: string;
  mode: AttemptLeaseTakeoverMode;
  expectedGeneration: number;
  requestId: string | null;
  basis: string;
  /** One authoritative server timestamp for receipt + mutation + audit. */
  now: Date;
}

export interface LeaseTakeoverExecutionOptions {
  /** Records the atomic takeover/revoke audit inside the transaction. */
  audit: { request: FastifyRequest };
}

export interface LeaseTakeoverExecutionResult {
  receipt: AttemptCommandReceiptRecord;
  disposition: AttemptCommandDisposition;
}

/**
 * Builds the deadline-reconciliation interruption resolution from the
 * pre-reconciliation attempt status. Mirrors the save/take routes: a
 * disrupted attempt terminalizes its active episode; others have none.
 */
function buildReconciliationResolution(
  tx: TransactionDatabase,
  ctx: RequestContext,
  attempt: ExamAttempt,
): SubmitInterruptionResolution {
  const episodeRepo = createInterruptionEpisodeRepoAdapter(
    createAttemptInterruptionRepo(tx),
    ctx,
  );
  const eventRepo = createInterruptionEventRepoAdapter(
    createAttemptInterruptionEventRepo(tx),
    ctx,
  );
  if (attempt.status === "disrupted") {
    return {
      mode: "active_interruption",
      episodeRepo,
      eventRepo,
      hint: {
        policy: attempt.interruptionTimingPolicySnapshot?.policy ?? "strict",
        eligibleSeconds: null,
        adjustmentId: null,
        reasonCode: "deadline_terminalization",
      },
    };
  }
  return { mode: "none", episodeRepo, eventRepo };
}

function toResult(record: AttemptCommandReceiptRecord) {
  return {
    receipt: record,
    disposition:
      record.outcome === "applied"
        ? ("applied" as const)
        : ("no_change" as const),
  };
}

/** Classifies a stored receipt against the incoming canonical command. */
function classifyStored(
  row: AttemptCommandReceiptRow,
  input: LeaseTakeoverOperationInput,
  canonicalRequest: unknown,
): LeaseTakeoverExecutionResult {
  const { receipt, decision } = parseAndClassifyStoredReceipt({
    row,
    requestedCommandType: "lease_takeover",
    requestedAttemptId: input.attemptId,
    requestedCanonicalPayload: canonicalRequest,
  });
  if (decision.kind === "conflict") {
    throw new IdempotencyConflictError(
      "operationId was already used for a different command or payload",
    );
  }
  return { receipt, disposition: "idempotent_replay" };
}

export async function takeoverAttemptLease(
  db: Parameters<typeof executeInTransaction>[0],
  ctx: RequestContext,
  input: LeaseTakeoverOperationInput,
  options: LeaseTakeoverExecutionOptions,
): Promise<LeaseTakeoverExecutionResult> {
  const canonicalRequest = canonicalizeAttemptCommandRequest("lease_takeover", {
    attemptId: input.attemptId,
    mode: input.mode,
    expectedGeneration: input.expectedGeneration,
    requestId: input.requestId,
    basis: input.basis,
  });

  const receiptRepo = createAttemptCommandReceiptRepo(db);
  const preRead = await receiptRepo.findByOperationId(ctx, input.operationId);
  if (preRead) {
    return classifyStored(preRead, input, canonicalRequest);
  }

  let result: LeaseTakeoverExecutionResult;
  try {
    result = await executeInTransaction(db, async (tx) => {
      const { exams, enrollments, attempts } = createExamEngineRepos(
        {
          examRepo: createExamRepo(tx),
          attemptRepo: createAttemptRepo(tx),
          enrollmentRepo: createEnrollmentRepo(tx),
        },
        ctx,
      );
      const leaseRepo = createAttemptLeaseRepo(tx);
      const txReceiptRepo = createAttemptCommandReceiptRepo(tx);

      // Same-operationId race: a concurrent instruction may have committed
      // while this transaction waited for the A lock. Re-read under the lock
      // and replay instead of reporting a generation conflict.
      const raced = await txReceiptRepo.findByOperationId(
        ctx,
        input.operationId,
      );
      if (raced) {
        return classifyStored(raced, input, canonicalRequest);
      }

      const cap = await lockEnrollmentAndAttempt(
        enrollments,
        attempts,
        input.attemptId,
      );
      const cleanAttempt = await attempts.findByIdForUpdate(input.attemptId);
      if (!cleanAttempt) throw new NotFoundError("Attempt not found");
      const exam = await exams.findByIdForUpdate(cleanAttempt.examId);
      if (!exam) throw new NotFoundError("Exam not found");

      // Deadline reconciliation FIRST (D8). It owns the Exam decision lock;
      // we already hold the Exam write lock in this transaction (same-tx
      // shared re-read, no upgrade).
      const resolution = buildReconciliationResolution(tx, ctx, cleanAttempt);
      const reconciled = await ensureAttemptDeadlineReconciled(
        exams,
        enrollments,
        attempts,
        createGradingWorksetRepoAdapter(createAttemptGradingEntryRepo(tx), ctx),
        cap,
        input.now,
        resolution,
      );

      const currentGeneration = await leaseRepo.readGeneration(
        ctx,
        input.attemptId,
      );
      if (currentGeneration === null) {
        throw new NotFoundError("Attempt not found");
      }

      if (isTerminalAttemptStatus(reconciled.status)) {
        const terminalPayload: LeaseTakeoverResultPayload = {
          commandType: "lease_takeover",
          attemptId: input.attemptId,
          mode: input.mode,
          previousGeneration: currentGeneration,
          generation: currentGeneration,
          handoffId: null,
          handoffExpiresAt: null,
          terminal: true,
          conflict: null,
          appliedAt: input.now.toISOString(),
        };
        const row = await txReceiptRepo.insertReceipt(ctx, {
          attemptId: input.attemptId,
          operationId: input.operationId,
          commandType: "lease_takeover",
          requestPayload: canonicalRequest,
          resultPayload: terminalPayload,
          outcome: "no_change",
          actorId: ctx.actorId,
          createdAt: input.now,
        });
        return toResult(receiptRowToRecord(row));
      }

      if (
        reconciled.status !== "in_progress" &&
        reconciled.status !== "disrupted"
      ) {
        throw new InvalidStateTransitionError(
          `Cannot take over a lease for an attempt in ${reconciled.status} state`,
        );
      }

      if (currentGeneration !== input.expectedGeneration) {
        // At-most-one-winner branch. No receipt, no handoff, no audit — the
        // operator sees a semantic 409 and may re-issue with the observed
        // generation (ADR-030 D8; A-06 allows omitting the conflict receipt).
        throw new LeaseConflictError(
          `expected lease generation ${input.expectedGeneration} but current is ${currentGeneration}`,
        );
      }

      // Disrupted: zero-compensation lifecycle restore in THIS transaction.
      // The restore's own deadline reconciliation may still freeze terminal.
      if (reconciled.status === "disrupted") {
        const restored = await restoreInterruptedAttempt(
          exams,
          attempts,
          enrollments,
          createInterruptionEpisodeRepoAdapter(
            createAttemptInterruptionRepo(tx),
            ctx,
          ),
          createInterruptionEventRepoAdapter(
            createAttemptInterruptionEventRepo(tx),
            ctx,
          ),
          createTimeAdjustmentRepoAdapter(
            createAttemptTimeAdjustmentRepo(tx),
            ctx,
          ),
          createGradingWorksetRepoAdapter(
            createAttemptGradingEntryRepo(tx),
            ctx,
          ),
          cap,
          input.now,
          {
            compensation: "none",
            expectedGeneration: input.expectedGeneration,
            // ADR-030 D8 generation guard, WITHOUT a second DB read: the
            // engine validates the expected generation after its own Attempt
            // lock and before any state change — and `currentGeneration` was
            // read in THIS transaction AFTER the same Enrollment→Attempt lock
            // (and checked against `expectedGeneration` above), so a fresh
            // read cannot observe a different value; any concurrent advance
            // is blocked on the lock we hold, and the advanceGeneration CAS
            // below remains the DB backstop either way.
            readCurrentGeneration: async () => currentGeneration,
          },
        );
        if (isTerminalAttemptStatus(restored.attempt.status)) {
          const generationAfter =
            (await leaseRepo.readGeneration(ctx, input.attemptId)) ?? 0;
          const terminalPayload: LeaseTakeoverResultPayload = {
            commandType: "lease_takeover",
            attemptId: input.attemptId,
            mode: input.mode,
            previousGeneration: generationAfter,
            generation: generationAfter,
            handoffId: null,
            handoffExpiresAt: null,
            terminal: true,
            conflict: null,
            appliedAt: input.now.toISOString(),
          };
          const row = await txReceiptRepo.insertReceipt(ctx, {
            attemptId: input.attemptId,
            operationId: input.operationId,
            commandType: "lease_takeover",
            requestPayload: canonicalRequest,
            resultPayload: terminalPayload,
            outcome: "no_change",
            actorId: ctx.actorId,
            createdAt: input.now,
          });
          return toResult(receiptRowToRecord(row));
        }
      }

      // Validate the operator-facing request BEFORE any mutation. The request
      // id alone grants nothing: it must exist for THIS attempt, be unexpired,
      // and its target session becomes the handoff binding.
      let targetSessionId: string | null = null;
      if (input.mode === "handoff") {
        if (!input.requestId) {
          throw new LeaseConflictError("takeover handoff requires a request");
        }
        const request = await leaseRepo.findTakeoverRequest(
          ctx,
          input.attemptId,
          input.requestId,
        );
        if (!request || request.expiresAt.getTime() <= input.now.getTime()) {
          throw new LeaseConflictError(
            "takeover request is unknown or expired for this attempt",
          );
        }
        targetSessionId = request.targetSessionId;
      }

      const newGeneration = currentGeneration + 1;
      const handoffId = input.mode === "handoff" ? randomUUID() : null;
      const handoffExpiresAt =
        input.mode === "handoff"
          ? new Date(
              input.now.getTime() + DEFAULT_LEASE_HANDOFF_TTL_SECONDS * 1_000,
            )
          : null;

      const planned: LeaseTakeoverResultPayload = {
        commandType: "lease_takeover",
        attemptId: input.attemptId,
        mode: input.mode,
        previousGeneration: currentGeneration,
        generation: newGeneration,
        handoffId,
        handoffExpiresAt: handoffExpiresAt?.toISOString() ?? null,
        terminal: false,
        conflict: null,
        appliedAt: input.now.toISOString(),
      };

      // Receipt-first: the immutable fact is committed with the mutation.
      const receiptRow = await txReceiptRepo.insertReceipt(ctx, {
        attemptId: input.attemptId,
        operationId: input.operationId,
        commandType: "lease_takeover",
        requestPayload: canonicalRequest,
        resultPayload: planned,
        outcome: "applied",
        actorId: ctx.actorId,
        createdAt: input.now,
      });

      const advanced = await leaseRepo.advanceGeneration(
        ctx,
        input.attemptId,
        input.expectedGeneration,
        input.now,
      );
      if (advanced === null) {
        // The DB backstop fired (generation moved). Roll the whole receipt
        // back: a committed receipt without the advance would lie.
        throw new LeaseConflictError(
          "lease generation advanced concurrently; re-read and retry",
        );
      }

      if (input.mode === "handoff") {
        await leaseRepo.supersedeActive(ctx, input.attemptId, input.now);
        await leaseRepo.createHandoff(ctx, {
          id: handoffId!,
          attemptId: input.attemptId,
          requestId: input.requestId!,
          generation: advanced,
          operationId: input.operationId,
          targetSessionId: targetSessionId!,
          now: input.now,
          expiresAt: handoffExpiresAt!,
        });
      } else {
        await leaseRepo.revokeActive(ctx, input.attemptId, input.now);
      }

      // ADR-030 D8: keep the handoff window from tripping the heartbeat
      // scanner. `greatest` is the repository's monotone high-water rule.
      const touched = await createAttemptRepo(
        tx,
      ).refreshLastActivityIfInProgress(ctx, input.attemptId, input.now);
      if (!touched) {
        throw new InvalidStateTransitionError(
          "Attempt left in_progress during takeover",
        );
      }

      await recordAtomicHttpAudit(tx, options.audit.request, ctx, {
        action:
          input.mode === "handoff"
            ? "attempt.lease.takeover"
            : "attempt.lease.revoke",
        targetType: "attempt",
        targetId: input.attemptId,
        metadata: {
          operationId: input.operationId,
          candidateId: cleanAttempt.candidateId,
          basis: canonicalRequest.basis,
          previousGeneration: currentGeneration,
          generation: advanced,
          ...(input.mode === "handoff"
            ? { takeoverRequestId: input.requestId!, handoffId: handoffId! }
            : {}),
        },
      });

      return toResult(receiptRowToRecord(receiptRow));
    });
  } catch (err) {
    const matched = matchAttemptCommandReceiptOperationUniqueViolation(err);
    if (!matched) throw err;
    // Different attempt / no shared A lock: classify the winner in a fresh
    // transaction (the primary transaction has already rolled back).
    return executeInTransaction(db, async (tx) => {
      const row = await createAttemptCommandReceiptRepo(tx).findByOperationId(
        ctx,
        input.operationId,
      );
      if (!row) throw err;
      return classifyStored(row, input, canonicalRequest);
    });
  }

  return result;
}
