import { toast } from "sonner";
import i18n from "@/i18n";
import { routes } from "@/lib/routes";
import { logger } from "@/lib/logger";
import { createTelemetryRateLimiter } from "@/lib/telemetryRateLimit";
import type { ErrorResponse } from "@exam/contracts";
import {
  recordUnauthenticatedCode,
  unauthenticatedLanding,
} from "@/lib/sessionPrincipal";

/** Base URL for API requests, derived from the VITE_API_BASE_URL env var. */
const baseUrl = import.meta.env.VITE_API_BASE_URL ?? "";

let navigateFn: ((path: string) => void) | null = null;

/**
 * Module-level limiter: dedup state must persist across requests so a polling
 * page hammering a dead gateway stays a bounded number of persisted rows
 * (one warn per endpoint category per window).
 */
const networkFailureLimiter = createTelemetryRateLimiter();

/** Test-only: clears the module-level limiter (all bounded-warn keys). */
export function __resetNetworkFailureLimiterForTest(): void {
  networkFailureLimiter.reset();
}

/**
 * Static route-segment vocabulary derived from every production `/api/` call
 * site under apps/web/src. WHY a closed vocabulary: a segment is persisted
 * in `api.network_failed` metadata only when it matches this codebase's own
 * static route vocabulary; any other segment (opaque identifier, slug,
 * token, encoded value) degrades to `:id`, so unknown content can never
 * reach persisted metadata. The set drifts safe: a missing entry only
 * coarsens the category, never leaks a raw segment. A vocabulary-sync test
 * in api.test.ts pins this — a new endpoint without a vocabulary entry
 * fails that test instead of silently persisting raw segments.
 */
export const API_STATIC_SEGMENTS = new Set([
  "accept",
  "actions",
  "admin",
  "admission-credentials",
  "admission-sessions",
  "answer-save-receipt-summary",
  "answers",
  "api",
  "approve",
  "archive",
  "assignable",
  "attempt-leases",
  "attempts",
  "audit-log",
  "audit-logs",
  "auth",
  "bootstrap",
  "branding",
  "cancel",
  "candidate",
  "candidate-fields",
  "candidates",
  "client-events",
  "close",
  "consume",
  "course-assignments",
  "courses",
  "csv",
  "dashboard",
  "detail",
  "diagnostics",
  "effective-authority",
  "enrollments",
  "exam-assignments",
  "exam-profiles",
  "exams",
  "export",
  "extend",
  "federation",
  "force-submit",
  "grade-question",
  "grading-details",
  "grading-queue",
  "health",
  "heartbeat",
  "import",
  "import-logs",
  "incidents",
  "invitations",
  "launch",
  "launchpad",
  "lease",
  "login",
  "logout",
  "me",
  "misconduct",
  "notifications",
  "password",
  "password-reset",
  "permission-registry",
  "proctor",
  "proctor-events",
  "proctors",
  "profile",
  "public-config",
  "publish",
  "publish-results",
  "questions",
  "queue",
  "read",
  "read-all",
  "recovery",
  "recovery-requests",
  "redeem",
  "request",
  "reset-password",
  "restore",
  "result",
  "revoke",
  "roles",
  "scores",
  "settings",
  "start",
  "status",
  "submit",
  "system",
  "tags",
  "take",
  "takeover",
  "template",
  "time-grants",
  "timeline",
  "unpublish",
  "unread-count",
  "users",
]);

/** Matches a segment that is exactly a UUID (case-insensitive). */
const UUID_SEGMENT =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Matches a segment that is entirely digits. */
const DIGIT_SEGMENT = /^\d+$/;

/**
 * Defensive upper bound: a categorized path is built from vocabulary
 * segments and `:id` markers, so it is naturally short; the cap only guards
 * against an absurd input path producing an oversized metadata value.
 */
const MAX_CATEGORY_LENGTH = 300;

/**
 * Reduces a request path to a stable endpoint category for telemetry: the
 * query string is dropped, and each segment collapses to `:id` unless it is
 * a UUID, all digits, or a member of {@link API_STATIC_SEGMENTS}. The
 * persisted value identifies the endpoint shape — never a raw entity id,
 * token, or query content.
 */
function toPathCategory(path: string): string {
  const categorized = path
    .split("?")[0]!
    .split("/")
    .map((segment) => {
      if (segment === "") return segment;
      if (UUID_SEGMENT.test(segment) || DIGIT_SEGMENT.test(segment)) {
        return ":id";
      }
      return API_STATIC_SEGMENTS.has(segment) ? segment : ":id";
    })
    .join("/");
  return categorized.slice(0, MAX_CATEGORY_LENGTH);
}

/**
 * Anonymous-legal surfaces: the session-restore probe (`/api/auth/me`) 401s
 * BY DESIGN for a visitor without a cookie (#297 added several such public
 * pages). Redirecting them would bounce the very page they opened;
 * protected-route entry is owned by the layout guards (the exam shell's
 * shares this interceptor's landing authority — an account-only tree has no
 * second lifecycle to tell apart).
 */
const ANONYMOUS_LEGAL_PATHS = new Set<string>([
  routes.login,
  routes.launchpad,
  routes.inviteAccept,
  routes.forgotPassword,
  routes.resetPassword,
  // The end state of a credential session is anonymous by construction.
  routes.admissionSessionEnded,
  // Credential redemption is anonymous too: the credential IS the proof.
  routes.admissionRedeem,
  // Federated launch is anonymous too (ADR-031 D7 :1252): the LaunchGrant IS
  // the proof, and its 401 LAUNCH_GRANT_INVALID is the designed main failure
  // whose single pinned copy the page renders (D4.2 :1026-1030) — a redirect
  // to /login would make that controlled state unreachable.
  routes.federatedLaunch,
]);

/**
 * Request paths whose 401 must NOT navigate. `/api/client-events` is
 * account-only (ADR-030 Q11-c): a roster session's advisory telemetry is
 * refused with the zero-oracle code, but that must never yank an in-exam
 * candidate to the ended page — the page itself recovers by suppressing
 * further batches.
 */
const NO_REDIRECT_ON_401_PATHS = new Set<string>(["/api/client-events"]);

/**
 * Read-only surfaces with an in-page zero-oracle story. The candidate result
 * page renders its ADR-030 Q8-a "no self-service" state from the 401 itself;
 * navigating away would erase the truthful post-submission view.
 */
const NO_REDIRECT_ON_401_PREFIXES = ["/api/scores/attempts/"];

/**
 * Registers a navigation callback so the API layer can redirect an
 * unauthenticated tab on 401 responses (see {@link unauthenticatedLanding}).
 */
export function setNavigate(fn: (path: string) => void) {
  navigateFn = fn;
}

/**
 * Typed error thrown by the API client on non-2xx responses or network failure.
 *
 * INVARIANT (message contract D0.5/D0.11 Zone A): this class carries machine
 * facts only. `serverMessage` is the raw wire compatibility text and is the
 * UNKNOWN-semantics fallback; it is never the presentation authority for
 * known codes — user-facing copy resolves through {@link getApiErrorMessage}
 * (Web i18n), never through `.message`.
 */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
    readonly details?: unknown,
    readonly requestId?: string,
    readonly serverMessage?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** Shape of the JSON body returned by the server on error responses. */
type ErrorBody = Partial<ErrorResponse> & {
  message?: string;
};

/**
 * Parses a non-2xx response into an {@link ApiError}, preserving the machine
 * facts (status / code / details / requestId) and the raw server
 * compatibility message. Shared by the JSON client and the blob download
 * helper so both surfaces obey the same fallback contract.
 *
 * `.message` keeps the best-effort diagnostic text (wire compat message when
 * present, otherwise a status string) for logs and developer tooling only.
 */
export async function responseToApiError(
  response: Response,
): Promise<ApiError> {
  let serverMessage: string | undefined;
  let code: string | undefined;
  let details: unknown;
  let requestId: string | undefined;
  try {
    const body = (await response.json()) as ErrorBody;
    serverMessage = body.error?.message ?? body.message;
    code = body.error?.code;
    details = body.error?.details;
    requestId = body.error?.requestId;
  } catch {
    // body parse failed; fall through to status-string message
  }
  // #924 Case D: the header is read on the ERROR path too so a mismatch
  // between the two correlation carriers is a recorded fact instead of a
  // silent pick. Header values survive body consumption — headers are
  // independent of the stream. The header value stays LOCAL to this
  // function: it is never promoted onto the ApiError (the envelope
  // `requestId` is the typed wire contract and the only correlation fact
  // consumers read).
  const headerRequestId = response.headers.get("x-request-id") ?? undefined;
  if (
    requestId !== undefined &&
    headerRequestId !== undefined &&
    requestId !== headerRequestId
  ) {
    // Neither value is promoted: the envelope stays the authoritative
    // `requestId` and the divergence is recorded as one bounded client-log
    // warn (#924; TASK-CONTRACT §3.3 Case D "correlation inconsistency").
    // Bounded via the module-level limiter so a mismatch storm stays a fixed
    // number of persisted rows — same fixed-key pattern as
    // `api.network_failed` below.
    //
    // PROVENANCE: this warn flows through the generic logger, whose
    // kind:"log" events carry NO attemptId dimension, so the proctor
    // timeline query (WHERE organizationId + attemptId) can never match it —
    // it exists only in the client log stream as a diagnostic trace. The
    // monitoring SAFE_METADATA_ALLOWLIST projecting unknown log names to {}
    // is a second, independent line of defense, not the reason it is
    // timeline-invisible.
    if (networkFailureLimiter.allow("api.request_id_correlation_mismatch")) {
      logger.warn("api.request_id_correlation_mismatch", {
        envelopeRequestId: requestId,
        headerRequestId,
      });
    }
  }
  const message = serverMessage || `${response.status} Request failed`;
  return new ApiError(
    response.status,
    message,
    code,
    details,
    requestId,
    serverMessage,
  );
}

/** Success-path response metadata surfaced by the `*WithMeta` helpers. */
export interface ApiResponseMeta {
  /**
   * Server-minted request id from the `x-request-id` response header (#865);
   * null when the header is absent (older server, or a hop that strips it).
   * Correlates with the same id in server logs and error envelopes — it is
   * never a credential or business identity. OPAQUE value: treat as a
   * correlation string, never parse or log it as trusted text (a misbehaving
   * intermediary could substitute it; the server-minted claim holds only for
   * direct responses).
   */
  requestId: string | null;
}

/** Result of the `*WithMeta` request helpers: parsed body plus metadata. */
export interface ApiResultWithMeta<T> {
  data: T;
  meta: ApiResponseMeta;
}

/**
 * Executes an HTTP request, handles error parsing, and returns the parsed 2xx
 * body plus response metadata. Single implementation core shared by
 * {@link request} and the `*WithMeta` helpers so every surface keeps
 * identical error, 401-redirect, and network-telemetry behavior.
 */
async function requestWithMeta<T>(
  path: string,
  init?: RequestInit,
): Promise<ApiResultWithMeta<T>> {
  try {
    const hasBody = init?.body !== undefined;
    const response = await fetch(`${baseUrl}${path}`, {
      ...init,
      credentials: "include",
      headers: {
        ...(hasBody ? { "Content-Type": "application/json" } : {}),
        ...init?.headers,
      },
    });

    if (!response.ok) {
      // Parse BEFORE navigating: the server's 401 code is the authority for
      // the landing (ADR-030 D3 zero-oracle split), never a client-side
      // storage guess.
      const error = await responseToApiError(response);
      if (response.status === 401) {
        recordUnauthenticatedCode(error.code ?? null);
        if (
          // A caller that aborted this request already superseded it; a late
          // 401 that still arrives (e.g. already in flight) must not navigate
          // on the superseded request's behalf (R-WD-1, #1054).
          !init?.signal?.aborted &&
          !ANONYMOUS_LEGAL_PATHS.has(window.location.pathname) &&
          !NO_REDIRECT_ON_401_PATHS.has(path.split("?")[0]!) &&
          !NO_REDIRECT_ON_401_PREFIXES.some((prefix) => path.startsWith(prefix))
        ) {
          navigateFn?.(unauthenticatedLanding(error.code));
        }
      }
      throw error;
    }

    const meta: ApiResponseMeta = {
      requestId: response.headers.get("x-request-id"),
    };
    if (response.status === 204) {
      return { data: undefined as T, meta };
    }

    return { data: (await response.json()) as T, meta };
  } catch (error) {
    if (error instanceof ApiError) {
      throw error;
    }
    // An aborted request (AbortSignal) is intentional — the caller is
    // superseding it. It is NOT a network failure: no toast, no ApiError, so
    // the caller's sequence check is the sole arbiter (no error state, no
    // failure-count bump, no backoff).
    if (error instanceof DOMException && error.name === "AbortError") {
      throw error;
    }
    toast.error(i18n.t("errors.network"));
    // Transport-level failures otherwise leave no server trace beyond the
    // transient toast — record one bounded warn per endpoint category
    // (#800). The persisted `pathPattern` is the vocabulary-based category:
    // any non-static segment has already collapsed to `:id`.
    const pathPattern = toPathCategory(path);
    if (networkFailureLimiter.allow(`api.network_failed|${pathPattern}`)) {
      logger.warn("api.network_failed", { pathPattern });
    }
    throw new ApiError(0, "Network request failed");
  }
}

/** Executes an HTTP request, handles error parsing, and throws ApiError. */
async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const { data } = await requestWithMeta<T>(path, init);
  return data;
}

/**
 * Optional request options. `signal` is forwarded to `fetch` so callers (e.g.
 * the Recovery projection hook) can abort a superseded in-flight request; an
 * aborted request throws an `AbortError` (DOMException), which the client
 * re-throws unchanged — never as a toast or a network ApiError.
 */
export interface ApiRequestOptions {
  signal?: AbortSignal;
}

/** HTTP client with get, post, patch, and delete helpers that use cookie-based auth. */
export const api = {
  baseURL: baseUrl,
  get<T>(path: string, opts?: ApiRequestOptions): Promise<T> {
    return request<T>(path, opts?.signal ? { signal: opts.signal } : undefined);
  },
  post<T, TBody = unknown>(path: string, body?: TBody): Promise<T> {
    return request<T>(path, {
      method: "POST",
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  },
  patch<T, TBody = unknown>(path: string, body?: TBody): Promise<T> {
    return request<T>(path, {
      method: "PATCH",
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  },
  put<T, TBody = unknown>(path: string, body?: TBody): Promise<T> {
    return request<T>(path, {
      method: "PUT",
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  },
  delete<T>(path: string): Promise<T> {
    return request<T>(path, { method: "DELETE" });
  },
  // #865: success-path variants that also surface the server's x-request-id
  // response header; callers that need correlation opt in — the plain
  // helpers above keep their signature and behavior unchanged. postWithMeta
  // is the production surface (TakeExamPage's save path, #924).
  //
  // getWithMeta below is a DOCUMENTED FORWARD SURFACE: it currently has no
  // production caller (its contract is pinned by api.test.ts only). It is
  // retained deliberately as the read-side counterpart of the same opt-in
  // seam — recorded in docs/contracts/observability.md (#865/#924) — not an
  // accidentally dead duplicate. Delete it only together with that contract
  // note.
  getWithMeta<T>(
    path: string,
    opts?: ApiRequestOptions,
  ): Promise<ApiResultWithMeta<T>> {
    return requestWithMeta<T>(
      path,
      opts?.signal ? { signal: opts.signal } : undefined,
    );
  },
  postWithMeta<T, TBody = unknown>(
    path: string,
    body?: TBody,
  ): Promise<ApiResultWithMeta<T>> {
    return requestWithMeta<T>(path, {
      method: "POST",
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  },
};
