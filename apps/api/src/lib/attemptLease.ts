import type { FastifyReply, FastifyRequest } from "fastify";
import type { Exam } from "@exam/domain";
import {
  LeaseRevokedError,
  NotFoundError,
  requiresSingleDeviceAnswering,
} from "@exam/domain";
import { generateToken, hashToken } from "@exam/auth/tokens";
import { createAttemptLeaseRepo } from "@exam/db/repository/attemptLeaseRepo";
import type { Database } from "@exam/db/types";
import type { RestoreHolderGeneration } from "@exam/exam-engine";
import { getRuntimeConfig } from "../config/runtimeConfig.js";
import type { CandidateActor } from "../types/candidateActor.js";

/**
 * Answer-lease delivery, issuance and per-entry holder proof (ADR-030 D8,
 * #645).
 *
 * PROTOCOL: the raw lease token is delivered ONLY via HttpOnly +
 * SameSite=Strict cookie (browser) or an explicit header (restricted kiosk).
 * It never appears in a response body, URL/query, or log. `Secure` follows
 * the SAME canonical-origin transport policy as the auth/admission cookies.
 */
export const ATTEMPT_LEASE_COOKIE = "attempt-lease";
export const ATTEMPT_LEASE_HEADER = "x-attempt-lease";

/** Exact cookie options for the lease token (HttpOnly + SameSite=Strict). */
export function attemptLeaseCookieOptions() {
  return {
    httpOnly: true,
    sameSite: "strict" as const,
    secure: getRuntimeConfig().publicWebOrigin.isSecure,
    path: "/",
  };
}

/**
 * The delivery name for ONE attempt. A browser-wide name let starting exam B
 * replace an in-progress exam A's holder proof; the attemptId in the name
 * keeps their cookies independent.
 */
export function attemptLeaseCookieName(attemptId: string): string {
  return `${ATTEMPT_LEASE_COOKIE}.${attemptId}`;
}

/** Writes the lease token under THIS attempt's delivery name. */
export function applyAttemptLeaseCookie(
  reply: FastifyReply,
  attemptId: string,
  leaseToken: string | null,
): void {
  if (leaseToken === null) return;
  reply.setCookie(
    attemptLeaseCookieName(attemptId),
    leaseToken,
    attemptLeaseCookieOptions(),
  );
}

/**
 * Clears THIS attempt's delivery cookie. A terminal attempt has no further
 * protected writes, so retaining the proof only accumulates one HttpOnly
 * cookie per completed attempt in the browser session.
 */
export function clearAttemptLeaseCookie(
  reply: FastifyReply,
  attemptId: string,
): void {
  reply.clearCookie(
    attemptLeaseCookieName(attemptId),
    attemptLeaseCookieOptions(),
  );
}

/** Reads THIS attempt's presented token (cookie first, then kiosk header). */
export function readPresentedAttemptLease(
  request: FastifyRequest,
  attemptId: string,
): string | null {
  const cookie = request.cookies?.[attemptLeaseCookieName(attemptId)];
  if (typeof cookie === "string" && cookie.length > 0) return cookie;
  // Cookie from before per-attempt delivery: still the only proof a legacy
  // browser presents for that attempt, and it can never shadow a scoped
  // cookie (the scoped lookup above wins). Cleared by login/logout like any
  // other attempt-lease cookie.
  //
  // RETIREMENT: current code never writes this bare name. It exists only for
  // attempts started before per-attempt delivery; remove the fallback once no
  // deployment can still hold such an in-progress attempt (bounded by the
  // exam window plus the late-entry buffer).
  const legacy = request.cookies?.[ATTEMPT_LEASE_COOKIE];
  if (typeof legacy === "string" && legacy.length > 0) return legacy;
  const header = request.headers[ATTEMPT_LEASE_HEADER];
  if (typeof header === "string" && header.length > 0) return header;
  return null;
}

/**
 * Attempt-lease cookies the request actually presents. HttpOnly only blocks
 * script access; every matching cookie still travels in the Cookie header, so
 * the clear-only login/logout paths can enumerate them without a lease read.
 * The legacy bare name is included for pre-scoping browsers.
 */
export function presentedAttemptLeaseCookieNames(
  request: FastifyRequest,
): string[] {
  const cookies = request.cookies ?? {};
  return Object.keys(cookies).filter(
    (name) =>
      name === ATTEMPT_LEASE_COOKIE ||
      name.startsWith(`${ATTEMPT_LEASE_COOKIE}.`),
  );
}

/** Wide storage-hygiene bound for an active lease (never a short TTL). */
const LEASE_HYGIENE_SLACK_MS = 24 * 60 * 60 * 1_000;
const LEASE_UNTIMED_HYGIENE_MS = 365 * 24 * 60 * 60 * 1_000;

/**
 * Active leases live with the attempt; `expires_at` is only a wide hygiene
 * bound. For windowed exams it sits a day past `closeAt`; untimed exams get a
 * year. It must never be a short TTL that could evict an answering candidate.
 */
export function attemptLeaseExpiry(
  exam: Pick<Exam, "closeAt">,
  now: Date,
): Date {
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

/**
 * The holder identity carried by the authenticated principal. The entrance
 * difference is already collapsed into `sessionRef` at the authentication
 * boundary (ADR-030 D9.2); the lease guard never inspects a principal kind.
 */
function holderOf(actor: CandidateActor): {
  kind: "account_session" | "admission_session";
  sessionId: string;
} {
  return { kind: actor.sessionRef.kind, sessionId: actor.sessionRef.id };
}

export interface AttemptLeaseGuard {
  /** The raw token minted in THIS transaction attempt, or null. */
  takeToken(): string | null;
  /**
   * Holder proof at a protected write/resume entry (ADR-030 D8). Mints the
   * first lease when no active lease exists (pre-lease in-flight attempt —
   * M-01), accepts a matching presented token, and throws
   * `LeaseRevokedError` for an active lease held by another proof.
   *
   * Returns the current generation + a reader so `restoreInterruptedAttempt`
   * can re-check the explicit expected generation at its own validation point,
   * or `undefined` when the exam does not require single-device answering:
   * no generation authority participates, so the caller must not re-read one.
   */
  assertHolder(attemptId: string): Promise<RestoreHolderGeneration | undefined>;
  /**
   * Read-only holder decision for status-derivation surfaces. Never mints:
   * a pre-lease attempt (no active lease) is visible, and an active lease is
   * evaluated by token / generation-0 bootstrap only.
   */
  isHolder(attemptId: string): Promise<boolean>;
  /**
   * First-protected-request issuance when no active lease exists; a no-op
   * otherwise (used by entries that do not themselves need a holder proof,
   * e.g. the initial take read before reconciliation).
   */
  issueIfAbsent(attemptId: string): Promise<void>;
}

/**
 * The guard of an exam outside the answer-lease regime. No lease can exist
 * for such an exam, so nothing is consulted, minted or proven — it must cost
 * neither a lease statement nor a transaction.
 */
const LEASE_POLICY_OFF_GUARD: AttemptLeaseGuard = {
  takeToken: () => null,
  isHolder: async () => true,
  assertHolder: async () => undefined,
  issueIfAbsent: async () => {},
};

interface LeaseDecision {
  generation: number;
  /** True when no proof is required or the presented proof is current. */
  holder: boolean;
  /** True when there is no live active lease and a mint is permitted. */
  needsMint: boolean;
}

/**
 * Builds the holder guard for ONE transaction/read scope. The raw token is
 * captured in closure state and must be read via {@link AttemptLeaseGuard.takeToken}
 * inside the same transaction callback — a retried transaction builds a new
 * guard, so a rolled-back token can never leak into the response.
 *
 * The lease regime is a per-exam frozen policy (ADR-030 D8): an exam that
 * does not require single-device answering gets {@link LEASE_POLICY_OFF_GUARD},
 * and its holder identity is never demanded — only an exam that can issue a
 * lease needs a session to issue it to.
 */
export function createAttemptLeaseGuard(input: {
  db: Database;
  actor: CandidateActor;
  exam: Pick<Exam, "controlFlags" | "closeAt">;
  now: Date;
  /** Holder proof for the attempt being decided (cookie scoped to it). */
  presentedTokenFor: (attemptId: string) => string | null;
}): AttemptLeaseGuard {
  const { db, actor, exam, now, presentedTokenFor } = input;
  // Repositories only need the org anchor (the actor's audit projection is
  // irrelevant to lease rows).
  const ctx = actor;
  if (!requiresSingleDeviceAnswering(exam.controlFlags)) {
    return LEASE_POLICY_OFF_GUARD;
  }
  const repo = createAttemptLeaseRepo(db);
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
    // Serialize concurrent first-request mints: the attempt row touch makes a
    // REPEATABLE READ contender that snapshotted before this commit fail its
    // later A-lock read with 40001; the transaction retry then sees this
    // lease (gen-0 bootstrap/token proof) instead of racing the unique index.
    await repo.touchAttemptRow(ctx, attemptId, now);
    issuedToken = rawToken;
  }

  async function decide(attemptId: string): Promise<LeaseDecision> {
    const generation = await repo.readGeneration(ctx, attemptId);
    if (generation === null) {
      throw new NotFoundError("Attempt not found");
    }
    const presentedToken = presentedTokenFor(attemptId);
    const presentedDigest =
      presentedToken === null ? null : hashToken(presentedToken);
    const active = await repo.findActiveByAttempt(ctx, attemptId);
    const live = active !== null && active.expiresAt.getTime() > now.getTime();
    if (!live) {
      // First-protected-request issuance is a GENERATION-0 bootstrap rule
      // only. After a revoke/takeover advanced the generation, an attempt with
      // no active lease must be re-authorized through the takeover flow — a
      // no-token request must never mint itself back in (C2/A-11c).
      if (generation === 0) {
        return { generation, holder: true, needsMint: true };
      }
      return { generation, holder: false, needsMint: false };
    }
    if (presentedDigest !== null && presentedDigest === active.tokenDigest) {
      return { generation, holder: true, needsMint: false };
    }
    // Generation-0 bootstrap window: no takeover/revoke has ever advanced the
    // generation, so the same server-derived session that created the first
    // lease is accepted before its Set-Cookie can have reached it (concurrent
    // first requests from one browser / the first response in flight). At
    // generation >= 1 the lease token is the ONLY proof — a superseded or
    // cleared holder cannot ride session identity back in.
    if (
      active.generation === 0 &&
      active.holderSessionId === holder.sessionId &&
      active.holderKind === holder.kind
    ) {
      return { generation, holder: true, needsMint: false };
    }
    return { generation, holder: false, needsMint: false };
  }

  return {
    takeToken: () => issuedToken,
    async assertHolder(attemptId: string): Promise<RestoreHolderGeneration> {
      const decision = await decide(attemptId);
      if (decision.needsMint) {
        await mint(attemptId);
      } else if (!decision.holder) {
        throw new LeaseRevokedError();
      }
      return {
        generation: decision.generation,
        readCurrentGeneration: async () => {
          const value = await repo.readGeneration(ctx, attemptId);
          if (value === null) {
            throw new NotFoundError("Attempt not found");
          }
          return value;
        },
      };
    },
    async isHolder(attemptId: string): Promise<boolean> {
      const decision = await decide(attemptId);
      return decision.holder || decision.needsMint;
    },
    async issueIfAbsent(attemptId: string): Promise<void> {
      const decision = await decide(attemptId);
      if (decision.needsMint) {
        await mint(attemptId);
      }
    },
  };
}
