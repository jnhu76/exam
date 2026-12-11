import { getRuntimeConfig } from "../config/runtimeConfig.js";

/**
 * Admission-session cookie transport authority (ADR-030 D3, #645).
 *
 * Session lifetime and continuity live in `examSessionPolicy.ts` (the single
 * authority consulted by redemption, reissue and authentication). Tokens
 * NEVER travel in a response body, URL or log.
 */
export const ADMISSION_SESSION_COOKIE = "admission-session";
export const RECOVERY_DEVICE_COOKIE = "recovery-device";

/** Path scoped to the recovery endpoints; the session cookie is app-wide. */
export const RECOVERY_DEVICE_COOKIE_PATH = "/api/admission-sessions";

/**
 * Recovery-request / recovery-device lifetime. The ADR fixes no number; this
 * first-round value gives the operator time to verify the roster while keeping
 * the pending-delivery window short (the handoff TTL remains 300 s). Server
 * time is the sole authority.
 */
export const RECOVERY_REQUEST_TTL_MS = 15 * 60 * 1_000;

/** Transport options for the admission-session cookie. */
export function admissionSessionCookieOptions() {
  return {
    httpOnly: true,
    sameSite: "strict" as const,
    secure: getRuntimeConfig().publicWebOrigin.isSecure,
    path: "/",
  };
}

/** Transport options for the short-lived recovery-device cookie. */
export function recoveryDeviceCookieOptions() {
  return {
    httpOnly: true,
    sameSite: "strict" as const,
    secure: getRuntimeConfig().publicWebOrigin.isSecure,
    path: RECOVERY_DEVICE_COOKIE_PATH,
    maxAge: RECOVERY_REQUEST_TTL_MS / 1_000,
  };
}
