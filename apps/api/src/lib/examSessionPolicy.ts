import type { Exam, ExamAttempt } from "@exam/domain";
import { isTerminalAttemptStatus } from "@exam/domain";

/**
 * Single authority for admission-session continuity (ADR-030 D3, 2026-12-10
 * revision).
 *
 * The session row's `expiresAt` is a REDEMPTION / NEW-ENTRY window, not a
 * hard authentication deadline. Two windows must be distinguished:
 *
 *   - no bound attempt, or a terminal bound attempt: `expiresAt` bounds the
 *     session; once it passes the session is ended;
 *   - bound to a non-terminal attempt (`in_progress` / `disrupted`): the
 *     ATTEMPT's frozen deadline is the continuity authority. A session issued
 *     before an operator extends `closeAt` must not 401 the candidate out at
 *     the old `closeAt + 30min`.
 *
 * Explicit revocation always wins (`revokedAt` set → ended). The policy is
 * pure; callers supply the session row and (when bound) the attempt row.
 */
export interface AdmissionSessionContinuityInput {
  readonly revokedAt: Date | null;
  readonly expiresAt: Date;
  readonly boundAttempt: {
    readonly status: ExamAttempt["status"];
    readonly deadlineAt?: Date | null;
  } | null;
}

/** Late-entry buffer added after the exam's closeAt (natural-expiry only). */
const LATE_ENTRY_BUFFER_MS = 30 * 60 * 1_000;

/**
 * Session lifetime default used at redemption and reissue: the exam window
 * plus the late-entry buffer. No per-exam carrier exists in the frozen exam
 * policy (recorded gap), so this is the one derivation both paths use.
 *
 * Once the late-entry window itself is past, the 60s issuance floor must not
 * resurrect a new entry window: a closed exam with no live attempt gets an
 * already-ended session (`now`), not `now + 60s`. `now` (rather than the past
 * `closeAt + buffer`) also satisfies `expires_at >= issued_at`.
 */
export function admissionSessionExpiry(exam: Exam, now: Date): Date {
  const closeAt = exam.closeAt ? exam.closeAt.getTime() : null;
  const base = closeAt ?? now.getTime() + 24 * 60 * 60 * 1_000;
  const lateEntryExpiry = base + LATE_ENTRY_BUFFER_MS;
  return new Date(
    lateEntryExpiry <= now.getTime()
      ? now.getTime()
      : Math.max(lateEntryExpiry, now.getTime() + 60_000),
  );
}

/**
 * True when the session must no longer authenticate any protected request.
 * Explicit revocation is immediate; natural expiry only ends sessions that
 * are not carrying a live attempt.
 */
export function isAdmissionSessionEnded(
  input: AdmissionSessionContinuityInput,
  now: Date,
): boolean {
  if (input.revokedAt !== null) return true;
  const bound = input.boundAttempt;
  if (bound !== null && !isTerminalAttemptStatus(bound.status)) {
    // In-flight continuity: the attempt deadline is the authority. An
    // untimed attempt has no deadline and remains live while non-terminal.
    return (
      bound.deadlineAt != null && bound.deadlineAt.getTime() <= now.getTime()
    );
  }
  return input.expiresAt.getTime() <= now.getTime();
}
