import type { Exam } from "@exam/domain";
import { getRuntimeConfig } from "../config/runtimeConfig.js";

/**
 * Admission-session cookie/expiry authority (ADR-030 D3, #645).
 *
 * ONE source for the cookie names, transport options and the session TTL
 * default, shared by credential redemption and the recovery-request/claim
 * delivery. Tokens NEVER travel in a response body, URL or log.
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

/** Late-entry buffer added after the exam's closeAt (natural-expiry only). */
const LATE_ENTRY_BUFFER_MS = 30 * 60 * 1_000;

/**
 * Session lifetime default: the exam window plus the late-entry buffer. The
 * per-exam `admissionSessionTtlSeconds` policy carrier does not exist in the
 * frozen exam policy (recorded gap); this default is reused by redemption and
 * reissue so both paths agree. Natural expiry only gates NEW redemption —
 * already-admitted candidates are never kicked out by it.
 */
export function admissionSessionExpiry(exam: Exam, now: Date): Date {
  const closeAt = exam.closeAt ? exam.closeAt.getTime() : null;
  const base = closeAt ?? now.getTime() + 24 * 60 * 60 * 1_000;
  return new Date(
    Math.max(base + LATE_ENTRY_BUFFER_MS, now.getTime() + 60_000),
  );
}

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
