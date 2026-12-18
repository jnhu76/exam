import { resolveCandidateResultVisibility } from "@exam/exam-engine";
import { createExternalResultOutboxRepo } from "@exam/db/repository/externalResultOutboxRepo";
import { createExternalResultQueryRepo } from "@exam/db/repository/externalResultQueryRepo";
import type { Database, TenantContext } from "@exam/db/types";
import type { Exam, ExamAttempt } from "@exam/domain";
import { buildExternalResultProjection } from "./externalResultProjection.js";

/**
 * The convergence scan — the enqueue authority for external result
 * deliveries (ADR-031 D8.3 :1559-1597, #645).
 *
 * PROTOCOL (D8.3 :1577-1586): enqueueing is a convergence scan over
 * persisted facts, never a write inside a grading/publishing/binding
 * transaction — the scan's only write is the outbox repository's
 * enqueueDue, whose six-column delivery identity conflict clause makes the
 * enqueue idempotent ("due pairs without an effective delivery row get a
 * row") and re-arms cancelled rows on the SAME deliveryId and payload when
 * due turns true again. Everything else converges on a later round: late
 * bindings, late webhook configuration, manual-mode publication.
 *
 * DUE is the four-condition pure function of D8.3, split by where each
 * condition is evaluated:
 *   1. visibility — per candidate, ONLY via
 *      resolveCandidateResultVisibility(exam, attempt, "own").visible, the
 *      same authority the candidate's own result view uses; the SQL never
 *      recomputes visibility and the all-view is never consulted (D8.3
 *      :1573-1575). EXSEM-018: one visibility authority, no bypass.
 *   2./3. active exam + identity bindings of the SAME issuer — enforced by
 *      the query repository's binding-driven SQL, which also pre-filters
 *      4's issuer half.
 *   4. issuer enabled + webhook endpoint (SQL pre-filter) + the deployment
 *      `integration.external_result` ceiling — the ceiling gates the whole
 *      scan: with it off the scan is a no-op (rows keep their state; the
 *      claim-side re-check in the outbox repository independently pauses
 *      any row that slipped in).
 *
 * OWNERSHIP: runs per organization (the C5.7 delivery loop walks
 * organizations and calls this per org with its system context). One row
 * per (attempt, issuer): each enqueued row is frozen with the binding
 * triple hit at enqueue time and is delivered only to that issuer
 * (D8.3 :1590-1592).
 */

/** One scan round's dependencies (the C5.7 loop owns the ceiling flag). */
export interface ExternalResultConvergenceScanDeps {
  db: Database;
  /** Deployment ceiling for `integration.external_result` (due item 4). */
  externalResultsEnabled: boolean;
  /**
   * The deployment's bounded-retry ceiling (D8.4 :1641,
   * EXTERNAL_RESULT_MAX_ATTEMPTS), frozen onto every newly enqueued row —
   * the row is what the delivery loop's dead-letter boundary reads.
   */
  maxAttempts: number;
}

/** What one scan round did (observability only — no caller branches on it). */
export interface ExternalResultConvergenceScanOutcome {
  scannedIssuers: number;
  enqueued: number;
}

/**
 * Runs one convergence round for the organization scoped by `ctx`. Returns
 * after at most one pass over the organization's delivery lanes; anything
 * not yet due (or not yet bound) converges on a later round.
 */
export async function runExternalResultConvergenceScan(
  ctx: TenantContext,
  deps: ExternalResultConvergenceScanDeps,
): Promise<ExternalResultConvergenceScanOutcome> {
  if (!deps.externalResultsEnabled) {
    return { scannedIssuers: 0, enqueued: 0 };
  }

  const queryRepo = createExternalResultQueryRepo(deps.db);
  const outboxRepo = createExternalResultOutboxRepo(deps.db);
  const issuers = await queryRepo.listDeliveryIssuers(ctx);

  let enqueued = 0;
  for (const issuer of issuers) {
    const candidates = await queryRepo.listConvergenceCandidates(ctx, {
      issuerId: issuer.id,
    });
    for (const candidate of candidates) {
      // The repository rows are the same persisted shape the score routes
      // feed the visibility authority (scores.ts casts them identically at
      // this boundary).
      const exam = candidate.exam as Exam;
      const attempt = candidate.attempt as ExamAttempt;
      // Due item 1 — the shared visibility authority (own view only).
      if (!resolveCandidateResultVisibility(exam, attempt, "own").visible) {
        continue;
      }
      await outboxRepo.enqueueDue(ctx, {
        issuerId: issuer.id,
        externalSubject: candidate.identityBinding.externalSubject,
        externalExamKey: candidate.examBinding.externalExamKey,
        attemptNo: candidate.attempt.attemptNo,
        resultVersion: 1,
        maxAttempts: deps.maxAttempts,
        payload: buildExternalResultProjection({
          issuer,
          examBinding: candidate.examBinding,
          identityBinding: candidate.identityBinding,
          attempt: {
            attemptNo: candidate.attempt.attemptNo,
            // Visibility returned visible, which guarantees the four
            // graded fields are present (candidateResultVisibility.ts
            // :62-69); the runtime invariant holds.
            score: candidate.attempt.score as number,
            passed: candidate.attempt.passed as boolean,
            gradedAt: candidate.attempt.gradedAt as Date,
          },
        }),
      });
      enqueued += 1;
    }
  }

  return { scannedIssuers: issuers.length, enqueued };
}
