import { ConflictError, type RequestContext } from "@exam/domain";
import type { Database, TenantContext } from "@exam/db/types";
import { createAdmissionCredentialRepo } from "@exam/db/repository/admissionCredentialRepo";
import { createAdmissionSessionRepo } from "@exam/db/repository/admissionSessionRepo";
import { createAdmissionRecoveryRepo } from "@exam/db/repository/admissionRecoveryRepo";
import { createExternalExamBindingRepo } from "@exam/db/repository/externalExamBindingRepo";

/**
 * ADR-031 D2.5 clearance: enabling roster admission on a paper is permitted
 * only when no provisional/federated admission state can survive the flag.
 * This is the ONE authority for the five checks, shared by the two flag
 * writers:
 *
 *   - `POST /exams/:examId/roster-admission/enable` (published/open/draft);
 *   - the ordinary draft `PATCH /exams/:id` controlFlags merge, which is how
 *     a published exam reaches the flag after `unpublish` (draft PATCH is the
 *     only other writer; without this call the unpublish -> PATCH -> publish
 *     sequence would bypass the published-enable command's clearance).
 *
 * The caller MUST hold the exam row lock (`findByIdForUpdate`) in this
 * transaction; the checks are READ COMMITTED statements so a redemption /
 * approval / claim that commits while the caller waited on that lock is
 * visible. The five predicates intentionally stay independent (D2.5 lists
 * them separately; a revoked session may still carry a live attempt).
 */
export async function assertProvisionalAdmissionCleared(
  db: Database,
  ctx: TenantContext | RequestContext,
  examId: string,
  now: Date,
): Promise<void> {
  const hasRedeemableTicket = await createAdmissionCredentialRepo(
    db,
  ).hasRedeemableUnrosteredByExam(ctx, examId, now);
  if (hasRedeemableTicket) throw clearanceConflict();

  const hasActiveSession = await createAdmissionSessionRepo(
    db,
  ).hasActiveUnrosteredByExam(ctx, examId, now);
  if (hasActiveSession) throw clearanceConflict();

  const hasActiveAttempt = await createAdmissionSessionRepo(
    db,
  ).hasActiveNonAccountAttemptByExam(ctx, examId);
  if (hasActiveAttempt) throw clearanceConflict();

  const hasPendingRecovery = await createAdmissionRecoveryRepo(
    db,
  ).hasPendingUnrosteredByExam(ctx, examId, now);
  if (hasPendingRecovery) throw clearanceConflict();

  // D2.5 :646-647: a live issuer mapping would keep admitting federated
  // candidates after the flip (D3.3/D5.2 admit only through an active
  // binding), so the exam must carry no ACTIVE external exam binding; a
  // revoked one admits nobody and does not block.
  const activeExamBindings = await createExternalExamBindingRepo(
    db,
  ).listActiveByExamId(ctx, examId);
  if (activeExamBindings.length > 0) throw clearanceConflict();
}

function clearanceConflict(): ConflictError {
  return new ConflictError(
    "roster admission cannot be enabled while provisional admission is outstanding",
  );
}
