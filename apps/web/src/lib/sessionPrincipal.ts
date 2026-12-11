import { PrincipalSchema, type MeResponse } from "@exam/contracts";
import { routes } from "@/lib/routes";

type SessionPrincipal = MeResponse["principal"];

/**
 * The principal kind of the session this tab last held (null = none).
 *
 * OWNERSHIP: AuthProvider is the single writer; the unauthenticated landing
 * ({@link unauthenticatedLanding}) is the single reader, and the api client's
 * 401 interceptor and the exam shell's unauthenticated guard both route
 * through it. A 401 response and a cleared user carry no identity (the
 * session is already gone), so they can only learn HERE which lifecycle just
 * ended: an account returns to the sign-in form; a credential session
 * (ADR-030 D3) has no account to sign into.
 *
 * It is its own module rather than part of `@/lib/api` on purpose: the api
 * client is replaced by hand-written factory mocks across the component
 * suites, and a registry those suites never read must not force every one
 * of them to republish it.
 *
 * PROTOCOL: the writer publishes each KNOWN session and the next known
 * session replaces it; nothing else forgets it. "No user" is also the state
 * of a tab whose session is merely not restored or was just ended
 * server-side, and it is exactly the state the shell guard reads while
 * logout is in flight — so neither mount, the anonymous restore probe nor
 * logout may erase it.
 *
 * A full page reload re-creates this module, and the first request after a
 * reload is the one that reports a session ended server-side (staff recovery
 * approval, expiry). So the ONE fact the default landing cannot express is
 * mirrored in the tab's session storage: "this tab held a credential
 * session". An account's landing is the default one and is never written —
 * that storage is keyed by name and other features own their key count.
 * Publishing any other session removes the marker. Tab scope on purpose:
 * nothing an unrelated tab may inherit. A UX routing hint only — the server
 * remains the sole session authority, and a stored marker outside the
 * vocabulary is discarded.
 */
const CREDENTIAL_MARKER_KEY = "exam.credentialSession";

/**
 * Runs one operation against the tab's session storage. Access AND the
 * operation itself can throw under restrictive contexts; any failure yields
 * `fallback`, which leaves the in-memory value as the only authority for
 * this page lifetime.
 */
function withStorage<T>(operate: (storage: Storage) => T, fallback: T): T {
  try {
    if (typeof window === "undefined" || !window.sessionStorage) {
      return fallback;
    }
    return operate(window.sessionStorage);
  } catch {
    return fallback;
  }
}

function readStoredCredentialMarker(): SessionPrincipal | null {
  const stored = withStorage(
    (storage) => storage.getItem(CREDENTIAL_MARKER_KEY),
    null,
  );
  if (stored === null) return null;
  const parsed = PrincipalSchema.safeParse(stored);
  // Only the credential marker is ever written; anything else is not ours.
  return parsed.success && parsed.data === "candidate_session"
    ? parsed.data
    : null;
}

let sessionPrincipal: SessionPrincipal | null = readStoredCredentialMarker();

/**
 * Publishes the current session's principal kind. `null` means "no session
 * known" and only resets the registry for an environment without a tab
 * (tests); a production writer publishes known sessions only.
 */
export function setSessionPrincipal(principal: SessionPrincipal | null): void {
  // Memory first: it stays the authority when the storage write is refused.
  sessionPrincipal = principal;
  withStorage((storage) => {
    if (principal === "candidate_session") {
      storage.setItem(CREDENTIAL_MARKER_KEY, principal);
    } else {
      storage.removeItem(CREDENTIAL_MARKER_KEY);
    }
  }, undefined);
}

/** The principal kind last published for this tab. */
export function getSessionPrincipal(): SessionPrincipal | null {
  return sessionPrincipal;
}

/**
 * Where a tab with no session goes: the sign-in form for an account, the
 * end state for a credential session (ADR-030 D3 — account-less, it cannot
 * sign in again).
 *
 * The ONE authority for that landing. Logout is two navigations racing for
 * one tab — AuthProvider's own, and the exam shell's unauthenticated guard,
 * which is still mounted for the render in which the user is already
 * cleared but the router has not left the exam tree yet. Both must name the
 * same page, or the sign-in form wins for the candidate who can never
 * leave it.
 */
export function unauthenticatedLanding(): string {
  return sessionPrincipal === "candidate_session"
    ? routes.admissionSessionEnded
    : routes.login;
}
