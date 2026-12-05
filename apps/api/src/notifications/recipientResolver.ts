import type { Exam, ExamAttempt } from "@exam/domain";
import type { Database, TenantContext } from "@exam/db/types";
import { createEnrollmentRepo } from "@exam/db/repository/enrollmentRepo";
import { createAttemptRepo } from "@exam/db/repository/attemptRepo";
import { createCandidateRepo } from "@exam/db/repository/candidateRepo";
import { createUserRepo } from "@exam/db/repository/userRepo";
import { resolveCandidateResultVisibility } from "@exam/exam-engine";

// Recipient composition for result_published fan-out.
//
// For a manual publish of exam E, a recipient is every Candidate enrolled in E
// whose score-strategy-selected authoritative attempt (enrollment.finalAttemptId)
// is "result-ready" (resolveCandidateResultVisibility(exam, attempt, "own").visible).
// This composes existing primitives only — no new scoring authority is invented.
// resolveCandidateResultVisibility is the same function the result page uses, so the
// notification never links to a hidden result.

/** A resolved result_published recipient. */
export interface ResultPublishedRecipient {
  /** The user that will receive the Inbox notification (and Email if email set). */
  userId: string;
  /** Normalized recipient email from users.email, or null (Inbox-only). */
  email: string | null;
  /** The candidateProfile id backing this enrollment (for audit linkage). */
  candidateId: string;
  /**
   * The score-strategy-selected authoritative attempt id. The notification's
   * actionPath navigates here (/exam/:attemptId/result).
   */
  attemptId: string;
}

/**
 * The recipient resolution result.
 *
 * `skippedUnboundCandidateIds` lists result-visible candidates whose profile
 * has no bound user account. The Inbox is account-addressed, so there is no
 * recipient and no notification is fabricated; the caller records the skip
 * (ADR-030 D6 / Q8-C4: account-less candidates are delivered offline by
 * authorized staff after the publish gate). `userId` above therefore stays
 * non-null: the type never lies about a recipient.
 */
export interface ResultPublishedRecipientResolution {
  recipients: ResultPublishedRecipient[];
  skippedUnboundCandidateIds: string[];
}

/**
 * Resolves the result_published recipient set for a manual publish of `exam`.
 *
 * Composition (§10.3):
 *   1. enrollmentRepo.listByExam(ctx, exam.id) — one query, all enrollments
 *   2. for each enrollment: skip if finalAttemptId is null
 *   3. batch-load the authoritative attempts (avoid N+1)
 *   4. compose with resolveCandidateResultVisibility(exam, attempt, "own"); skip if hidden
 *   5. resolve recipientUserId via candidateProfile.userId, email via users.email;
 *      a profile with no bound user is reported as skipped, never fabricated
 *
 * The caller passes the SAME transaction-scoped db handle that the publication
 * mutation runs in, so the recipient set is read on the same snapshot as the
 * resultsPublishedAt flip — no cross-snapshot race.
 *
 * Returns at most one recipient per enrollment (the score-strategy-selected
 * authoritative attempt). Order is stable by enrollment query order.
 */
export async function resolveResultPublishedRecipients(
  db: Database,
  ctx: TenantContext,
  exam: Exam,
): Promise<ResultPublishedRecipientResolution> {
  const enrollmentRepo = createEnrollmentRepo(db);
  const attemptRepo = createAttemptRepo(db);
  const candidateRepo = createCandidateRepo(db);
  const userRepo = createUserRepo(db);

  const enrollments = await enrollmentRepo.listByExam(ctx, exam.id);

  // Step 1: filter to enrollments with an authoritative attempt id.
  const withAttempt = enrollments.filter((e) => e.finalAttemptId != null);
  if (withAttempt.length === 0) {
    return { recipients: [], skippedUnboundCandidateIds: [] };
  }

  // Step 2: batch-load the authoritative attempts in ONE query (avoid N+1).
  const attemptIds = withAttempt.map((e) => e.finalAttemptId!);
  const attempts = await attemptRepo.findByIds(ctx, attemptIds);
  const attemptById = new Map<string, ExamAttempt>();
  for (const a of attempts) {
    attemptById.set(a.id, a as unknown as ExamAttempt);
  }

  // Step 3: compose with resolveCandidateResultVisibility; keep only visible results.
  const surviving: { candidateId: string; attempt: ExamAttempt }[] = [];
  for (const e of withAttempt) {
    const attempt = attemptById.get(e.finalAttemptId!);
    if (!attempt) continue; // race: attempt gone since enrollment wrote it
    const visibility = resolveCandidateResultVisibility(exam, attempt, "own");
    if (!visibility.visible) continue;
    surviving.push({ candidateId: e.candidateId, attempt });
  }
  if (surviving.length === 0) {
    return { recipients: [], skippedUnboundCandidateIds: [] };
  }

  // Step 4: resolve candidateProfile -> user (batched) then user -> email.
  const candidateIds = surviving.map((s) => s.candidateId);
  const profiles = await candidateRepo.findByIds(ctx, candidateIds);
  const profileByCandidate = new Map<string, { userId: string | null }>();
  for (const p of profiles) {
    profileByCandidate.set(p.id, { userId: p.userId });
  }
  const userIds = [
    ...new Set(
      [...profileByCandidate.values()]
        .map((p) => p.userId)
        .filter((id): id is string => id !== null),
    ),
  ];
  const users = await userRepo.findByIds(ctx, userIds);
  const emailByUser = new Map<string, string | null>();
  for (const u of users) {
    emailByUser.set(u.id, u.email ?? null);
  }

  // Step 5: assemble recipients in stable enrollment order. A profile with no
  // bound account has no Inbox recipient (notifications.recipient_user_id is
  // NOT NULL by design); report it as skipped instead of inventing a row.
  const recipients: ResultPublishedRecipient[] = [];
  const skippedUnboundCandidateIds: string[] = [];
  for (const s of surviving) {
    const profile = profileByCandidate.get(s.candidateId);
    if (!profile) continue; // race: profile gone
    if (profile.userId === null) {
      skippedUnboundCandidateIds.push(s.candidateId);
      continue;
    }
    recipients.push({
      userId: profile.userId,
      email: emailByUser.get(profile.userId) ?? null,
      candidateId: s.candidateId,
      attemptId: s.attempt.id,
    });
  }
  return { recipients, skippedUnboundCandidateIds };
}
