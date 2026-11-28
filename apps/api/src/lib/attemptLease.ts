import type { Exam, RequestContext } from "@exam/domain";
import { NotFoundError, requiresSingleDeviceAnswering } from "@exam/domain";
import { generateToken, hashToken } from "@exam/auth/tokens";
import { createAttemptLeaseRepo } from "@exam/db/repository/attemptLeaseRepo";
import type { TransactionDatabase } from "@exam/db/types";
import { getRuntimeConfig } from "../config/runtimeConfig.js";

/**
 * Answer-lease delivery + issuance (ADR-030 D8, #645).
 *
 * PROTOCOL: the raw lease token is delivered ONLY via HttpOnly +
 * SameSite=Strict cookie (browser) or an explicit header (restricted kiosk).
 * It never appears in a response body, URL/query, or log. `Secure` follows
 * the SAME canonical-origin transport policy as the auth/admission cookies.
 */
export const ATTEMPT_LEASE_COOKIE = "attempt-lease";

/** Exact cookie options for the lease token (HttpOnly + SameSite=Strict). */
export function attemptLeaseCookieOptions() {
  return {
    httpOnly: true,
    sameSite: "strict" as const,
    secure: getRuntimeConfig().publicWebOrigin.isSecure,
    path: "/",
  };
}

/** Wide storage-hygiene bound for an active lease (never a short TTL). */
const LEASE_HYGIENE_SLACK_MS = 24 * 60 * 60 * 1_000;
const LEASE_UNTIMED_HYGIENE_MS = 365 * 24 * 60 * 60 * 1_000;

/**
 * Active leases live with the attempt; `expires_at` is only a wide hygiene
 * bound. For windowed exams it sits a day past `closeAt`; untimed exams get a
 * year. It must never be a short TTL that could evict an answering candidate.
 */
export function attemptLeaseExpiry(exam: Exam, now: Date): Date {
  if (exam.closeAt) {
    return new Date(
      Math.max(
        exam.closeAt.getTime() + LEASE_HYGIENE_SLACK_MS,
        now.getTime() + LEASE_HYGIENE_SLACK_MS,
      ),
    );
  }
  return new Date(now.getTime() + LEASE_UNTIMED_HYGIENE_MS);
}

/** The holder identity carried by the current authenticated principal. */
function holderOf(ctx: RequestContext): {
  kind: "account_session" | "admission_session";
  sessionId: string;
} {
  if (ctx.sessionId.length === 0) {
    // A candidate runtime request always has a server-derived session id;
    // an empty one means a broken composition, not a client condition.
    throw new Error("Attempt lease issuance requires a non-empty session id");
  }
  if ("kind" in ctx && ctx.kind === "candidate_session") {
    return { kind: "admission_session", sessionId: ctx.sessionId };
  }
  return { kind: "account_session", sessionId: ctx.sessionId };
}

export interface AttemptLeaseIssuance {
  /** The raw token minted in THIS transaction attempt, or null. */
  takeToken(): string | null;
  /**
   * First-protected-request issuance for an in-flight attempt: mint only when
   * no active lease exists (the request IS the first holder — M-01). When one
   * exists this is a no-op; validating a presented token is the per-entry
   * enforcement slice's own concern (W3-b).
   */
  issueIfAbsent(attemptId: string): Promise<void>;
}

/**
 * Builds the issuance service for ONE transaction attempt. The raw token is
 * captured in closure state and must be read via {@link takeToken} inside the
 * same transaction callback — a retried transaction builds a new service, so
 * a rolled-back token can never leak into the response.
 */
export function createAttemptLeaseIssuance(input: {
  tx: TransactionDatabase;
  ctx: RequestContext;
  exam: Exam;
  now: Date;
}): AttemptLeaseIssuance {
  const { tx, ctx, exam, now } = input;
  const repo = createAttemptLeaseRepo(tx);
  const enforced = requiresSingleDeviceAnswering(exam.controlFlags);
  const holder = holderOf(ctx);
  let issuedToken: string | null = null;

  async function mint(attemptId: string): Promise<void> {
    const generation = await repo.readGeneration(ctx, attemptId);
    if (generation === null) {
      throw new NotFoundError("Attempt not found");
    }
    // An expired row still occupies the partial unique active slot; clear it
    // before inserting the replacement.
    await repo.revokeExpiredActive(ctx, attemptId, now);
    const rawToken = generateToken();
    await repo.insertLease(ctx, {
      attemptId,
      generation,
      holderKind: holder.kind,
      holderSessionId: holder.sessionId,
      tokenDigest: hashToken(rawToken),
      now,
      expiresAt: attemptLeaseExpiry(exam, now),
    });
    issuedToken = rawToken;
  }

  return {
    takeToken: () => issuedToken,
    async issueIfAbsent(attemptId: string): Promise<void> {
      if (!enforced) return;
      const active = await repo.findActiveByAttempt(ctx, attemptId);
      if (active && active.expiresAt.getTime() > now.getTime()) return;
      await mint(attemptId);
    },
  };
}
