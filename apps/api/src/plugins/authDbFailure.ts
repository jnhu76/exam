/**
 * Auth-boundary DB failure mapping (#1109) — the single authoritative
 * mapping from a caught error at an authentication touchpoint to the
 * boundary failure surface.
 *
 * The recognizer (which error shapes are DB operational failures) is owned
 * by @exam/db — the driver boundary. This module owns only the auth-surface
 * mapping so every touchpoint (user lookup, admission session, continuity,
 * candidate profile, login credential resolution, logout revocation) emits
 * the SAME dependency-unavailable shape:
 *
 *   DB operational failure → 503 AUTHZ_UNAVAILABLE (fail closed)
 *   anything else          → null (caller keeps its 500 INTERNAL_ERROR
 *                             internal-defect surface)
 *
 * INVARIANT: a DB failure can never surface as 401/403 — domain rejections
 * are produced by explicit code paths, never by this mapping — and never as
 * 500 unless it is genuinely not a DB operational failure (ADR-010 §3.9:
 * operators must be able to distinguish "not allowed" from "broken").
 */
import { isDatabaseOperationalFailure } from "@exam/db/postgresBudget";
import type { ErrorCode } from "@exam/contracts";

/** The failure descriptor shape shared by all auth boundaries. */
export interface AuthDbFailure {
  statusCode: 503;
  code: Extract<ErrorCode, "AUTHZ_UNAVAILABLE">;
}

const DB_OPERATIONAL_FAILURE: AuthDbFailure = {
  statusCode: 503,
  code: "AUTHZ_UNAVAILABLE",
};

/**
 * Maps a caught error at an authentication-boundary DB touchpoint to its
 * failure surface: 503 `AUTHZ_UNAVAILABLE` for DB operational failures,
 * `null` otherwise (the caller keeps its existing non-DB handling — the 500
 * internal-defect surface or a rethrow to the global handler).
 */
export function authDbFailureOrNull(err: unknown): AuthDbFailure | null {
  return isDatabaseOperationalFailure(err) ? DB_OPERATIONAL_FAILURE : null;
}
