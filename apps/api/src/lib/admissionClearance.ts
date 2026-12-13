import { ConflictError, type RequestContext } from "@exam/domain";
import type { Database, TenantContext } from "@exam/db/types";
import { createAdmissionCredentialRepo } from "@exam/db/repository/admissionCredentialRepo";
import { createAdmissionSessionRepo } from "@exam/db/repository/admissionSessionRepo";
import { createAdmissionRecoveryRepo } from "@exam/db/repository/admissionRecoveryRepo";

/**
 * ADR-031 D2.5 clearance: enabling roster admission on a paper is permitted
 * only when no provisional admission state can survive the flag. This is the
 * ONE authority for the four checks, shared by the two flag writers:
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
 * visible. The four predicates intentionally stay independent (D2.5 lists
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
}

function clearanceConflict(): ConflictError {
  return new ConflictError(
    "roster admission cannot be enabled while provisional admission is outstanding",
  );
}
