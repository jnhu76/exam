import type { MeResponse } from "@exam/contracts";
import { routes } from "@/lib/routes";

type SessionPrincipal = MeResponse["principal"];

/**
 * In-memory session facts for the current page lifetime (ADR-030 D3
 * 2026-12-10 revision).
 *
 * NO `sessionStorage` marker: a new tab must NOT guess the principal kind.
 * The server selects the 401 code by the PRESENTED COOKIE
 * (`ADMISSION_SESSION_ENDED` vs `AUTH_REQUIRED`), so the landing decision is
 * derived from the response code. The in-memory principal remains for two
 * same-page decisions that have no response code: suppressing client-events
 * for a roster session (Q11-c) and the logout navigation race described
 * below.
 *
 * OWNERSHIP: AuthProvider publishes each KNOWN session; the api client
 * records the last 401 code; the landing helper is the single reader.
 */
let sessionPrincipal: SessionPrincipal | null = null;
let lastUnauthenticatedCode: string | null = null;

/** Publishes the current session's principal kind (memory only). */
export function setSessionPrincipal(principal: SessionPrincipal | null): void {
  sessionPrincipal = principal;
  // A newly known session supersedes an older failure code; keeping it
  // would let a stale ADMISSION_SESSION_ENDED steer a later account logout.
  if (principal !== null) lastUnauthenticatedCode = null;
}

/** The principal kind last published for this page lifetime. */
export function getSessionPrincipal(): SessionPrincipal | null {
  return sessionPrincipal;
}

/**
 * Records the server error code that ended/denied the last authenticated
 * request. Reset on every 401 so a later account 401 cannot inherit an
 * earlier roster code.
 */
export function recordUnauthenticatedCode(code: string | null): void {
  lastUnauthenticatedCode = code;
}

/**
 * Where a tab with no session goes.
 *
 * Priority:
 *   1. an explicit response code — `ADMISSION_SESSION_ENDED` is the
 *      server-authoritative roster landing (survives a reload with no
 *      client-side memory);
 *   2. the same-page known principal — logout clears the user synchronously
 *      and the exam shell's guard renders before the router leaves, so the
 *      shell and AuthProvider must name the same page without a 401;
 *   3. the account login.
 */
export function unauthenticatedLanding(code?: string | null): string {
  // No explicit code means "use the last 401 the interceptor recorded".
  // The exam shell's guard renders in the same tick as the interceptor's
  // navigation; without this fallback a reloaded roster session would be
  // pulled to /login by the guard after the interceptor chose /admission/ended.
  const effectiveCode = code === undefined ? lastUnauthenticatedCode : code;
  if (effectiveCode === "ADMISSION_SESSION_ENDED") {
    return routes.admissionSessionEnded;
  }
  if (effectiveCode == null && sessionPrincipal === "candidate_session") {
    return routes.admissionSessionEnded;
  }
  return routes.login;
}
