import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { Permission } from "@exam/authz";
import type { MeResponse } from "@exam/contracts";
import { AuthProvider } from "@/contexts/AuthContext";
import { ProductProjectionProvider } from "@/contexts/ProductProjectionContext";
import type { ProductProjection } from "@/lib/productProjection";
import { AdmissionConsolePage } from "./AdmissionConsolePage";

const { apiGet, apiPost, apiDelete } = vi.hoisted(() => ({
  apiGet: vi.fn(),
  apiPost: vi.fn(),
  apiDelete: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
  ApiError: class ApiError extends Error {
    readonly status: number;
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
      this.code = code;
      this.details = details;
      this.requestId = requestId;
      this.serverMessage = serverMessage ?? message;
    }
  },
  api: {
    get: (...args: unknown[]) => apiGet(...args),
    post: (...args: unknown[]) => apiPost(...args),
    delete: (...args: unknown[]) => apiDelete(...args),
  },
  setNavigate: () => {},
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));

const EXAM_ID = "11111111-1111-4111-8111-111111111111";
const ROSTER_ID = "22222222-2222-4222-8222-222222222222";
const CREDENTIAL_ID = "33333333-3333-4333-8333-333333333333";
const SESSION_ID = "44444444-4444-4444-8444-444444444444";
const ATTEMPT_ID = "55555555-5555-4555-8555-555555555555";
const REQUEST_ID = "66666666-6666-4666-8666-666666666666";

const ROSTER_URL = `/api/exams/${EXAM_ID}/roster`;
const CREDENTIALS_URL = `/api/exams/${EXAM_ID}/admission-credentials`;
const SESSIONS_URL = `/api/exams/${EXAM_ID}/admission-sessions`;
const LEASES_URL = `/api/exams/${EXAM_ID}/attempt-leases`;
const TAKEOVER_URL = `/api/attempts/${ATTEMPT_ID}/lease/takeover`;
const APPROVE_URL = `/api/exams/${EXAM_ID}/admission-sessions/recovery-requests/${REQUEST_ID}/approve`;

const now = "2026-12-11T10:00:00.000Z";
const later = "2026-12-11T11:00:00.000Z";

const rosterEntry = {
  id: ROSTER_ID,
  examId: EXAM_ID,
  registrationKey: "ROSTER-KEY-1",
  snapshot: { name: "张三" },
  candidateProfileId: SESSION_ID,
  status: "claimed",
  revokedAt: null,
  createdAt: now,
  credentialSummary: {
    total: 1,
    issued: 1,
    consumed: 0,
    revoked: 0,
    expired: 0,
  },
  sessionSummary: { total: 1, active: 1, revoked: 0, expired: 0, ended: 0 },
};

const credential = {
  credentialId: CREDENTIAL_ID,
  rosterEntryId: ROSTER_ID,
  source: "roster",
  status: "issued",
  issuedAt: now,
  expiresAt: later,
  consumedAt: null,
  revokedAt: null,
};

const session = {
  sessionId: SESSION_ID,
  rosterEntryId: ROSTER_ID,
  candidateProfileId: SESSION_ID,
  source: "roster",
  credentialId: CREDENTIAL_ID,
  candidateShortCode: "roster-abcdef12",
  boundAttemptId: ATTEMPT_ID,
  status: "active",
  issuedAt: now,
  expiresAt: later,
  revokedAt: null,
};

const lease = {
  attemptId: ATTEMPT_ID,
  leaseGeneration: 1,
  holderKind: "admission_session",
  holderSessionId: SESSION_ID,
  issuedAt: now,
  expiresAt: later,
  revokedAt: null,
  supersededAt: null,
  active: true,
};

function baseUser(capabilities: string[]): MeResponse {
  return {
    principal: "user",
    id: "admin-1",
    organizationId: "org-1",
    username: "admin",
    name: "Admin",
    role: "Admin",
    capabilities,
  };
}

function projection(enabled: ProductProjection["enabled"]): ProductProjection {
  return { revision: 1, presentation: "standard", enabled };
}

/** Standard deployment without the provisional admission commitment. */
const PRODUCT_WITHOUT_PROVISIONAL = projection([
  "question.true_false",
  "admission.roster",
  "attempt.single_device",
]);

/** A deployment that appended `admission.provisional` (ADR-031 D11.1). */
const PRODUCT_WITH_PROVISIONAL = projection([
  "question.true_false",
  "admission.roster",
  "attempt.single_device",
  "admission.provisional",
]);

function renderPage(capabilities: string[], product?: ProductProjection) {
  const page = (
    <AuthProvider initialUser={baseUser(capabilities)}>
      <Routes>
        <Route
          path="/admin/exams/:id/admission"
          element={<AdmissionConsolePage />}
        />
      </Routes>
    </AuthProvider>
  );
  return render(
    <MemoryRouter initialEntries={[`/admin/exams/${EXAM_ID}/admission`]}>
      {product === undefined ? (
        page
      ) : (
        <ProductProjectionProvider initialProjection={product}>
          {page}
        </ProductProjectionProvider>
      )}
    </MemoryRouter>,
  );
}

function mockReads() {
  apiGet.mockImplementation((path: string) => {
    switch (path) {
      case ROSTER_URL:
        return Promise.resolve([rosterEntry]);
      case CREDENTIALS_URL:
        return Promise.resolve([credential]);
      case SESSIONS_URL:
        return Promise.resolve([session]);
      case LEASES_URL:
        return Promise.resolve([lease]);
      default:
        // The page may read the exam itself for its header; only the four
        // console read models are under test here.
        return Promise.resolve({});
    }
  });
}

function neverCalled(path: string) {
  return !apiGet.mock.calls.some(([called]) => called === path);
}

const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Runs `fn` on a simulated plain-HTTP LAN origin (non-secure context).
 *
 * `randomUUID` is inherited from `Crypto.prototype` in jsdom, so `delete
 * crypto.randomUUID` is a no-op. A real shadow requires an OWN property with
 * value `undefined`; the helper restores the original own descriptor (or
 * removes the shadow so the prototype method is visible again).
 */
async function withoutRandomUUID<T>(fn: () => Promise<T>): Promise<T> {
  const ownDescriptor = Object.getOwnPropertyDescriptor(crypto, "randomUUID");
  Object.defineProperty(crypto, "randomUUID", {
    value: undefined,
    configurable: true,
    writable: true,
  });
  try {
    return await fn();
  } finally {
    if (ownDescriptor) {
      Object.defineProperty(crypto, "randomUUID", ownDescriptor);
    } else {
      delete (crypto as { randomUUID?: unknown }).randomUUID;
    }
  }
}

describe("AdmissionConsolePage (#645 C1.3)", () => {
  beforeEach(() => {
    apiGet.mockReset();
    apiPost.mockReset();
    apiDelete.mockReset();
    mockReads();
  });

  it("renders the roster read model and never fetches reads the actor cannot perform", async () => {
    renderPage([Permission.ExamRosterManage]);

    const roster = await screen.findByTestId("admission-roster-section");
    expect(within(roster).getByText("ROSTER-KEY-1")).toBeInTheDocument();
    expect(within(roster).getByText("张三")).toBeInTheDocument();

    expect(apiGet).toHaveBeenCalledWith(ROSTER_URL);
    expect(neverCalled(CREDENTIALS_URL)).toBe(true);
    expect(neverCalled(SESSIONS_URL)).toBe(true);
    expect(neverCalled(LEASES_URL)).toBe(true);
    expect(screen.queryByTestId("admission-credentials-section")).toBeNull();
    expect(screen.queryByTestId("admission-sessions-section")).toBeNull();
    expect(screen.queryByTestId("admission-leases-section")).toBeNull();
  });

  it("renders credential, session and lease read models under their read capabilities", async () => {
    renderPage([
      Permission.ExamRosterManage,
      Permission.ExamAdmissionCredentialRevoke,
      Permission.ExamAdmissionSessionView,
      Permission.ExamAdmissionSessionRevoke,
      Permission.AttemptDeviceTakeover,
    ]);

    const credentials = await screen.findByTestId(
      "admission-credentials-section",
    );
    expect(
      await screen.findByTestId("admission-sessions-section"),
    ).toBeInTheDocument();
    expect(
      await screen.findByTestId("admission-leases-section"),
    ).toBeInTheDocument();
    expect(within(credentials).getByText("已签发")).toBeInTheDocument();

    expect(apiGet).toHaveBeenCalledWith(CREDENTIALS_URL);
    expect(apiGet).toHaveBeenCalledWith(SESSIONS_URL);
    expect(apiGet).toHaveBeenCalledWith(LEASES_URL);
  });

  it("hides every operation surface when the actor holds none of the action capabilities", async () => {
    renderPage([Permission.ExamRosterManage]);
    await screen.findByTestId("admission-roster-section");

    for (const name of [
      "签发/重发凭证",
      "撤销凭证",
      "撤销会话",
      "批准恢复请求",
      "授权换机",
    ]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
    expect(screen.queryByLabelText("恢复请求 ID")).toBeNull();
  });

  it("shows the credential issue action only with exam.admission.credential.issue", async () => {
    renderPage([
      Permission.ExamRosterManage,
      Permission.ExamAdmissionCredentialIssue,
    ]);

    const roster = await screen.findByTestId("admission-roster-section");
    expect(
      within(roster).getByRole("button", { name: "签发/重发凭证" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "撤销凭证" })).toBeNull();
    expect(screen.queryByRole("button", { name: "撤销会话" })).toBeNull();
    expect(screen.queryByRole("button", { name: "批准恢复请求" })).toBeNull();
    expect(screen.queryByRole("button", { name: "授权换机" })).toBeNull();
  });

  it("issues a credential through the idempotent command shape and reveals the raw token once", async () => {
    apiPost.mockResolvedValueOnce({
      credentialId: CREDENTIAL_ID,
      examId: EXAM_ID,
      rosterEntryId: ROSTER_ID,
      expiresAt: later,
      token: "RAW-TOKEN-ONE-TIME",
      newlyIssued: true,
    });
    renderPage([
      Permission.ExamRosterManage,
      Permission.ExamAdmissionCredentialIssue,
    ]);
    const user = userEvent.setup();

    const roster = await screen.findByTestId("admission-roster-section");
    await user.click(
      within(roster).getByRole("button", { name: "签发/重发凭证" }),
    );

    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith(
        CREDENTIALS_URL,
        expect.objectContaining({
          rosterEntryId: ROSTER_ID,
          ttlSeconds: expect.any(Number),
        }),
      ),
    );
    const body = apiPost.mock.calls[0]![1] as {
      operationId: string;
      ttlSeconds: number;
    };
    expect(body.operationId.length).toBeGreaterThanOrEqual(8);
    expect(body.ttlSeconds).toBeGreaterThanOrEqual(60);
    expect(body.ttlSeconds).toBeLessThanOrEqual(86_400);

    await waitFor(() =>
      expect(screen.getByTestId("admission-issued-token")).toHaveTextContent(
        "RAW-TOKEN-ONE-TIME",
      ),
    );
  });

  it("issues a credential on a plain-HTTP origin without crypto.randomUUID", async () => {
    apiPost.mockResolvedValueOnce({
      credentialId: CREDENTIAL_ID,
      examId: EXAM_ID,
      rosterEntryId: ROSTER_ID,
      expiresAt: later,
      token: "RAW-TOKEN-PLAIN-HTTP",
      newlyIssued: true,
    });

    await withoutRandomUUID(async () => {
      renderPage([
        Permission.ExamRosterManage,
        Permission.ExamAdmissionCredentialIssue,
      ]);
      const user = userEvent.setup();

      const roster = await screen.findByTestId("admission-roster-section");
      await user.click(
        within(roster).getByRole("button", { name: "签发/重发凭证" }),
      );

      await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(1));
      const body = apiPost.mock.calls[0]![1] as { operationId: string };
      expect(body.operationId).toMatch(UUID_V4);
      await waitFor(() =>
        expect(screen.getByTestId("admission-issued-token")).toHaveTextContent(
          "RAW-TOKEN-PLAIN-HTTP",
        ),
      );
    });
  });

  it("revokes a credential only with exam.admission.credential.revoke", async () => {
    apiDelete.mockResolvedValueOnce({ revoked: true, id: CREDENTIAL_ID });
    renderPage([
      Permission.ExamRosterManage,
      Permission.ExamAdmissionCredentialRevoke,
    ]);
    const user = userEvent.setup();

    await screen.findByTestId("admission-credentials-section");
    expect(screen.queryByRole("button", { name: "签发/重发凭证" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "撤销凭证" }));

    await waitFor(() =>
      expect(apiDelete).toHaveBeenCalledWith(
        `${CREDENTIALS_URL}/${CREDENTIAL_ID}`,
      ),
    );
  });

  it("revokes a session only with exam.admission.session.revoke", async () => {
    apiDelete.mockResolvedValueOnce({ revoked: true, id: SESSION_ID });
    renderPage([
      Permission.ExamRosterManage,
      Permission.ExamAdmissionSessionView,
      Permission.ExamAdmissionSessionRevoke,
    ]);
    const user = userEvent.setup();

    await screen.findByTestId("admission-sessions-section");
    expect(screen.queryByRole("button", { name: "撤销凭证" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "撤销会话" }));

    await waitFor(() =>
      expect(apiDelete).toHaveBeenCalledWith(`${SESSIONS_URL}/${SESSION_ID}`),
    );
  });

  it("approves a recovery request only with exam.admission.session.reissue and sends the verification basis", async () => {
    apiPost.mockResolvedValueOnce({ approved: true, requestId: REQUEST_ID });
    renderPage([
      Permission.ExamRosterManage,
      Permission.ExamAdmissionSessionReissue,
    ]);
    const user = userEvent.setup();

    await user.type(await screen.findByLabelText("恢复请求 ID"), REQUEST_ID);
    await user.type(
      await screen.findByLabelText("审批依据"),
      "考务现场核验持票人与新设备",
    );
    await user.click(screen.getByRole("button", { name: "批准恢复请求" }));

    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith(APPROVE_URL, {
        verificationBasis: "考务现场核验持票人与新设备",
      }),
    );
  });

  it("authorizes a device switch on a plain-HTTP origin (no crypto.randomUUID) only with attempt.device.takeover and pins the lease generation", async () => {
    apiPost.mockResolvedValueOnce({
      receiptId: "receipt-1",
      disposition: "applied",
    });

    await withoutRandomUUID(async () => {
      renderPage([
        Permission.ExamRosterManage,
        Permission.AttemptDeviceTakeover,
      ]);
      const user = userEvent.setup();

      const leases = await screen.findByTestId("admission-leases-section");
      await user.click(
        within(leases).getByRole("button", { name: "授权换机" }),
      );

      const dialog = await screen.findByRole("dialog");
      await user.type(within(dialog).getByLabelText("换机请求 ID"), REQUEST_ID);
      await user.type(
        within(dialog).getByLabelText("授权依据"),
        "考务确认换机",
      );
      await user.click(
        within(dialog).getByRole("button", { name: "确认换机" }),
      );

      await waitFor(() =>
        expect(apiPost).toHaveBeenCalledWith(
          TAKEOVER_URL,
          expect.objectContaining({
            mode: "handoff",
            expectedGeneration: 1,
            requestId: REQUEST_ID,
            basis: "考务确认换机",
          }),
        ),
      );
      const body = apiPost.mock.calls[0]![1] as { operationId: string };
      expect(body.operationId).toMatch(UUID_V4);
    });
  });
});

const PROVISIONAL_CREDENTIAL_ID = "99999999-9999-4999-8999-999999999999";
const PROVISIONAL_SESSION_ID = "88888888-8888-4888-8888-888888888888";
const PROVISIONAL_PROFILE_ID = "77777777-7777-4777-8777-777777777777";
const PROVISIONAL_SHORT_CODE = "provisional-abc12345";

const rosterCredential = { ...credential, source: "roster" as const };
const provisionalCredential = {
  credentialId: PROVISIONAL_CREDENTIAL_ID,
  rosterEntryId: null,
  source: "provisional" as const,
  status: "issued" as const,
  issuedAt: now,
  expiresAt: later,
  consumedAt: null,
  revokedAt: null,
};

const rosterSession = {
  ...session,
  source: "roster" as const,
  credentialId: CREDENTIAL_ID,
  candidateShortCode: "roster-abc12345",
};
const provisionalSession = {
  sessionId: PROVISIONAL_SESSION_ID,
  rosterEntryId: null,
  candidateProfileId: PROVISIONAL_PROFILE_ID,
  source: "provisional" as const,
  credentialId: PROVISIONAL_CREDENTIAL_ID,
  candidateShortCode: PROVISIONAL_SHORT_CODE,
  boundAttemptId: null,
  status: "active" as const,
  issuedAt: now,
  expiresAt: later,
  revokedAt: null,
};

/**
 * ADR-031 D2.3/D2.5/D2.7 (C3.3): the operator console grows a PROVISIONAL
 * issuance panel (permission AND deployment ceiling), provenance/short-code
 * columns, and the session read/revoke/recovery-approval action split.
 * These are the web-visible halves of server behavior proven in the API
 * suites; the page is UX gating only and never the authorization authority.
 */
describe("AdmissionConsolePage provisional admission (#645 C3.3)", () => {
  beforeEach(() => {
    apiGet.mockReset();
    apiPost.mockReset();
    apiDelete.mockReset();
    mockReads();
  });

  it("offers provisional issuance only with both exam.admission.credential.issue and admission.provisional", async () => {
    const withoutCeiling = renderPage(
      [Permission.ExamRosterManage, Permission.ExamAdmissionCredentialIssue],
      PRODUCT_WITHOUT_PROVISIONAL,
    );
    await screen.findByTestId("admission-roster-section");
    expect(screen.queryByTestId("admission-provisional-section")).toBeNull();
    withoutCeiling.unmount();

    const withoutPermission = renderPage(
      [Permission.ExamRosterManage],
      PRODUCT_WITH_PROVISIONAL,
    );
    await screen.findByTestId("admission-roster-section");
    expect(screen.queryByTestId("admission-provisional-section")).toBeNull();
    withoutPermission.unmount();

    renderPage(
      [Permission.ExamRosterManage, Permission.ExamAdmissionCredentialIssue],
      PRODUCT_WITH_PROVISIONAL,
    );
    const section = await screen.findByTestId("admission-provisional-section");
    expect(
      within(section).getByRole("button", { name: "签发临时票据" }),
    ).toBeInTheDocument();
  });

  it("issues a provisional ticket through the discriminated command, copies it and reports idempotent replays", async () => {
    apiPost.mockResolvedValueOnce({
      credentialId: PROVISIONAL_CREDENTIAL_ID,
      examId: EXAM_ID,
      rosterEntryId: null,
      expiresAt: later,
      token: "RAW-PROVISIONAL-TOKEN",
      newlyIssued: true,
    });
    renderPage(
      [Permission.ExamRosterManage, Permission.ExamAdmissionCredentialIssue],
      PRODUCT_WITH_PROVISIONAL,
    );
    const user = userEvent.setup();
    // userEvent.setup() installs its own navigator.clipboard stub; the spy
    // must be attached AFTER it so the console's copy handler is observable.
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const section = await screen.findByTestId("admission-provisional-section");
    await user.click(
      within(section).getByRole("button", { name: "签发临时票据" }),
    );

    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith(
        CREDENTIALS_URL,
        expect.objectContaining({
          kind: "provisional",
          ttlSeconds: expect.any(Number),
        }),
      ),
    );
    const body = apiPost.mock.calls[0]![1] as {
      operationId: string;
      ttlSeconds: number;
      rosterEntryId?: string;
    };
    expect(body.operationId).toMatch(UUID_V4);
    expect(body.ttlSeconds).toBeGreaterThanOrEqual(60);
    expect(body.ttlSeconds).toBeLessThanOrEqual(86_400);
    expect(body.rosterEntryId).toBeUndefined();

    await waitFor(() =>
      expect(screen.getByTestId("admission-issued-token")).toHaveTextContent(
        "RAW-PROVISIONAL-TOKEN",
      ),
    );
    await user.click(screen.getByRole("button", { name: "复制凭证码" }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith("RAW-PROVISIONAL-TOKEN"),
    );
    // Plain-HTTP LAN deployments have no navigator.clipboard; a rejected
    // write must surface an actionable error instead of swallowing it.
    writeText.mockRejectedValueOnce(new Error("clipboard unavailable"));
    await user.click(screen.getByRole("button", { name: "复制凭证码" }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "无法自动复制，请手动选择并复制凭证码。",
      ),
    );

    // Idempotent replay: the server returns the SAME credential with
    // token=null/newlyIssued=false, so the console must never re-reveal a
    // token and must say so instead.
    apiPost.mockResolvedValueOnce({
      credentialId: PROVISIONAL_CREDENTIAL_ID,
      examId: EXAM_ID,
      rosterEntryId: null,
      expiresAt: later,
      token: null,
      newlyIssued: false,
    });
    await user.click(screen.getByRole("button", { name: "完成" }));
    // Radix unmounts the dialog asynchronously and holds the body
    // pointer-events lock until then; wait for the close before re-issuing.
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // The successful issue reloads the read models, so the section that held
    // the button is replaced once the reload settles; re-query it.
    const refreshedSection = await screen.findByTestId(
      "admission-provisional-section",
    );
    await user.click(
      within(refreshedSection).getByRole("button", { name: "签发临时票据" }),
    );
    await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(2));
    expect(
      await screen.findByText("该操作未产生新的凭证码。"),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("admission-issued-token")).toBeNull();
  });

  it("shows provenance, the candidate short code and the granting credential in the read models", async () => {
    apiGet.mockImplementation((path: string) => {
      switch (path) {
        case ROSTER_URL:
          return Promise.resolve([rosterEntry]);
        case CREDENTIALS_URL:
          return Promise.resolve([rosterCredential, provisionalCredential]);
        case SESSIONS_URL:
          return Promise.resolve([rosterSession, provisionalSession]);
        case LEASES_URL:
          return Promise.resolve([lease]);
        default:
          return Promise.resolve({});
      }
    });
    renderPage(
      [
        Permission.ExamRosterManage,
        Permission.ExamAdmissionCredentialRevoke,
        Permission.ExamAdmissionSessionView,
      ],
      PRODUCT_WITH_PROVISIONAL,
    );

    const credentials = await screen.findByTestId(
      "admission-credentials-section",
    );
    expect(within(credentials).getByText("名册")).toBeInTheDocument();
    expect(within(credentials).getByText("临时")).toBeInTheDocument();

    const sessions = await screen.findByTestId("admission-sessions-section");
    expect(within(sessions).getByText("临时")).toBeInTheDocument();
    // The short code renders through the shared short-id presenter (visual
    // middle truncation, aria-label carries the full value).
    expect(
      within(sessions).getByLabelText(PROVISIONAL_SHORT_CODE),
    ).toBeInTheDocument();
    // The console session row exposes the granting credential (D13), so the
    // ticket → session → candidate chain is visible for single-person
    // disposal. A missing credential renders the placeholder, never blank.
    expect(
      within(sessions).getByLabelText(PROVISIONAL_CREDENTIAL_ID),
    ).toBeInTheDocument();
  });

  it("reads sessions under ExamAdmissionSessionView and keeps revocation under ExamAdmissionSessionRevoke", async () => {
    const revokeOnly = renderPage(
      [Permission.ExamRosterManage, Permission.ExamAdmissionSessionRevoke],
      PRODUCT_WITH_PROVISIONAL,
    );
    await screen.findByTestId("admission-roster-section");
    expect(neverCalled(SESSIONS_URL)).toBe(true);
    revokeOnly.unmount();

    renderPage(
      [Permission.ExamRosterManage, Permission.ExamAdmissionSessionView],
      PRODUCT_WITH_PROVISIONAL,
    );
    const sessions = await screen.findByTestId("admission-sessions-section");
    expect(apiGet).toHaveBeenCalledWith(SESSIONS_URL);
    expect(
      within(sessions).queryByRole("button", { name: "撤销会话" }),
    ).toBeNull();
  });

  it("revokes a session when the actor holds ExamAdmissionSessionRevoke", async () => {
    apiDelete.mockResolvedValueOnce({ revoked: true, id: SESSION_ID });
    renderPage(
      [
        Permission.ExamRosterManage,
        Permission.ExamAdmissionSessionView,
        Permission.ExamAdmissionSessionRevoke,
      ],
      PRODUCT_WITH_PROVISIONAL,
    );
    const user = userEvent.setup();

    const sessions = await screen.findByTestId("admission-sessions-section");
    await user.click(
      within(sessions).getByRole("button", { name: "撤销会话" }),
    );
    await waitFor(() =>
      expect(apiDelete).toHaveBeenCalledWith(`${SESSIONS_URL}/${SESSION_ID}`),
    );
  });
});
