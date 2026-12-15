import { StrictMode } from "react";
import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppRoutes } from "@/App";
import { BrandProvider } from "@/components/layout/BrandProvider";
import { AuthProvider } from "@/contexts/AuthContext";
import { DateTimeProvider } from "@/contexts/DateTimeContext";
import { ApiError } from "@/lib/api";
import { routes } from "@/lib/routes";

const { apiGet, apiPost } = vi.hoisted(() => ({
  apiGet: vi.fn(),
  apiPost: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
  ApiError: class ApiError extends Error {
    readonly status: number;
    readonly message: string;
    readonly code?: string;
    readonly details?: unknown;
    readonly requestId?: string;
    readonly serverMessage?: string;
    constructor(
      status: number,
      message: string,
      code?: string,
      details?: unknown,
      requestId?: string,
      serverMessage?: string,
    ) {
      super(message);
      this.name = "ApiError";
      this.status = status;
      this.message = message;
      this.code = code;
      this.details = details;
      this.requestId = requestId;
      this.serverMessage = serverMessage ?? message;
    }
  },
  api: {
    get: (...args: unknown[]) => apiGet(...args),
    post: (...args: unknown[]) => apiPost(...args),
  },
  setNavigate: () => {},
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

/** Opaque LaunchGrant as the upstream system carries it (JWS-shaped, I4). */
const GRANT =
  "eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiJhY21lLXBvcnRhbCJ9.c2lnbmF0dXJlLWJ5dGVz";
const QUERY_GRANT = "QUERY-GRANT";
const EXAM_ID = "0b8f9a6c-1e2d-4f3a-9b8c-7d6e5f4a3b2c";
const LAUNCH_ENDPOINT = "/api/federation/launch";
// ADR-031 D4.2 :1029-1030 (#645): the ONE opaque launch-failure copy — every
// verification-step and in-transaction refusal renders exactly this text.
const LAUNCH_GRANT_INVALID_COPY =
  "启动链接无效或已过期，请回到发起系统重新进入";

let assign: ReturnType<typeof vi.fn>;

/**
 * The page under test is reached through AppRoutes' OWN route wiring — the
 * same harness as AttemptDetailPage.routeBinding.test.tsx: /launch is a
 * top-level public route, so the binding under test is the production route
 * table, not a test-local remount of the page component.
 */
function renderLaunch(entry: string, { strict = false } = {}) {
  const tree = (
    <MemoryRouter initialEntries={[entry]}>
      <AuthProvider>
        <BrandProvider>
          <DateTimeProvider>
            <AppRoutes />
          </DateTimeProvider>
        </BrandProvider>
      </AuthProvider>
    </MemoryRouter>
  );
  return strict ? render(<StrictMode>{tree}</StrictMode>) : render(tree);
}

/** Spies the fragment erase so every flow can prove the address bar was
 * cleaned regardless of the launch outcome. */
function spyReplaceState() {
  return vi.spyOn(window.history, "replaceState").mockImplementation(() => {});
}

/** Renders an entry and resolves only once the routed /launch page itself
 * is on screen (never the catch-all redirect target). */
async function renderedLaunchPage(entry: string) {
  renderLaunch(entry);
  await screen.findByTestId("federated-launch-layout");
}

describe("FederatedLaunchPage (#645 C4.9, ADR-031 D7 :1247-1252)", () => {
  beforeEach(() => {
    apiGet.mockReset();
    apiPost.mockReset();
    assign = vi.fn();
    Object.defineProperty(window, "location", {
      value: { assign },
      writable: true,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("registers the federated launch entry in the route constants", () => {
    expect(routes.federatedLaunch).toBe("/launch");
  });

  it("reads the grant from #grant=, erases the fragment before posting, and lands on the exam start page", async () => {
    const replaceState = spyReplaceState();
    apiPost.mockResolvedValueOnce({ launched: true, examId: EXAM_ID });

    await renderedLaunchPage(`/launch#grant=${GRANT}`);
    await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(1));

    expect(apiPost).toHaveBeenCalledWith(LAUNCH_ENDPOINT, { grant: GRANT });
    // The response examId is the only navigation anchor (D7 :1249-1251); the
    // navigation is a whole-page assign so the fresh document load restores
    // the cookie-borne session (AdmissionRedeemPage precedent).
    expect(assign).toHaveBeenCalledWith(`/exam/${EXAM_ID}/start`);
    expect(screen.queryByRole("alert")).toBeNull();
    // The credential-bearing fragment is gone from the address bar, and the
    // erase happened before the grant was submitted (D7 :1248-1249).
    expect(replaceState).toHaveBeenCalled();
    expect(replaceState.mock.calls.at(-1)?.[2]).toBe("/launch");
    expect(replaceState.mock.invocationCallOrder[0]!).toBeLessThan(
      apiPost.mock.invocationCallOrder[0]!,
    );
  });

  it("consumes the fragment exactly once across StrictMode's double effect invocation", async () => {
    const replaceState = spyReplaceState();
    apiPost.mockResolvedValue({ launched: true, examId: EXAM_ID });

    renderLaunch(`/launch#grant=${GRANT}`, { strict: true });
    await screen.findByTestId("federated-launch-layout");
    await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(1));

    // StrictMode simulates mount → unmount → remount in dev (see
    // TakeExamPage.restore.test.tsx:445-449); the ref-guarded consumption
    // must yield exactly one erase and one POST, never a duplicate launch.
    expect(apiPost).toHaveBeenCalledTimes(1);
    expect(replaceState).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledTimes(1);
  });

  it("never reads a ?grant= query parameter — the fragment wins when both are present (I4)", async () => {
    spyReplaceState();
    apiPost.mockResolvedValueOnce({ launched: true, examId: EXAM_ID });

    await renderedLaunchPage(`/launch?grant=${QUERY_GRANT}#grant=${GRANT}`);
    await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(1));

    expect(apiPost).toHaveBeenCalledWith(LAUNCH_ENDPOINT, { grant: GRANT });
    expect(apiPost).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledWith(`/exam/${EXAM_ID}/start`);
  });

  it("ignores a bare ?grant= query parameter entirely — no grant, no launch (I4)", async () => {
    spyReplaceState();

    await renderedLaunchPage(`/launch?grant=${QUERY_GRANT}`);

    expect(apiPost).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([
    {
      serverMessage: "signature verification failed",
      leak: /signature/i,
    },
    {
      serverMessage: "replay detected for jti",
      leak: /replay/i,
    },
  ])(
    "renders the ONE opaque 401 launch-failure state without leaking server detail (wire: $serverMessage)",
    async ({ serverMessage, leak }) => {
      spyReplaceState();
      apiPost.mockRejectedValueOnce(
        new ApiError(
          401,
          serverMessage,
          "LAUNCH_GRANT_INVALID",
          undefined,
          "req-1",
          serverMessage,
        ),
      );

      await renderedLaunchPage(`/launch#grant=${GRANT}`);
      const alert = await screen.findByRole("alert");

      expect(alert).toHaveTextContent(
        new RegExp(`^${LAUNCH_GRANT_INVALID_COPY}$`),
      );
      // Any distinction between unknown issuer / bad signature / expiry /
      // replay is an oracle (D4.2 :1026-1030) — the wire detail never shows.
      expect(alert.textContent).not.toMatch(leak);
      expect(alert.textContent).not.toContain(GRANT);
      expect(apiPost).toHaveBeenCalledTimes(1);
      expect(assign).not.toHaveBeenCalled();
    },
  );

  it("maps ACCOUNT_SESSION_ACTIVE to its distinguishable hint and never retries", async () => {
    spyReplaceState();
    apiPost.mockRejectedValueOnce(
      new ApiError(409, "conflict", "ACCOUNT_SESSION_ACTIVE"),
    );

    await renderedLaunchPage(`/launch#grant=${GRANT}`);
    const alert = await screen.findByRole("alert");

    // The two Cookie conflicts are the ONLY distinguishable states (D4.2
    // :1031-1032); their copy comes from the error-code registry via
    // getApiErrorMessage (AdmissionRedeemPage.test.tsx:160-172 precedent).
    expect(alert).toHaveTextContent(/^当前浏览器已登录账号，请先退出账号$/);
    expect(alert).not.toHaveTextContent("启动链接无效或已过期");
    expect(apiPost).toHaveBeenCalledTimes(1);
    expect(assign).not.toHaveBeenCalled();
  });

  it("maps ADMISSION_SESSION_ACTIVE to its distinguishable hint and never retries", async () => {
    spyReplaceState();
    apiPost.mockRejectedValueOnce(
      new ApiError(409, "conflict", "ADMISSION_SESSION_ACTIVE"),
    );

    await renderedLaunchPage(`/launch#grant=${GRANT}`);
    const alert = await screen.findByRole("alert");

    expect(alert).toHaveTextContent(
      /^当前浏览器已有进行中的会话，请先退出当前会话$/,
    );
    expect(alert).not.toHaveTextContent("启动链接无效或已过期");
    expect(apiPost).toHaveBeenCalledTimes(1);
    expect(assign).not.toHaveBeenCalled();
  });

  it("renders transport failures as the network error state and never retries", async () => {
    spyReplaceState();
    apiPost.mockRejectedValueOnce(new ApiError(0, "Network request failed"));

    await renderedLaunchPage(`/launch#grant=${GRANT}`);
    const alert = await screen.findByRole("alert");

    expect(alert).toHaveTextContent(/^网络连接失败，请稍后重试$/);
    expect(apiPost).toHaveBeenCalledTimes(1);
    expect(assign).not.toHaveBeenCalled();
  });
});
