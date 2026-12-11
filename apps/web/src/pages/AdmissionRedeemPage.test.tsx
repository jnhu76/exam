import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { apiPost } = vi.hoisted(() => ({ apiPost: vi.fn() }));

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
    get: vi.fn(),
    post: (...args: unknown[]) => apiPost(...args),
  },
  setNavigate: () => {},
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

import { ApiError } from "@/lib/api";
import { AdmissionRedeemPage } from "./AdmissionRedeemPage";

const CODE = "ABCDEFGH12345678";

let assign: ReturnType<typeof vi.fn>;

function renderPage(entry = "/admission/redeem") {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <AdmissionRedeemPage />
    </MemoryRouter>,
  );
}

function fillAndSubmit(code = CODE) {
  const user = userEvent.setup();
  return (async () => {
    await user.type(screen.getByLabelText("准考凭证码"), code);
    await user.click(screen.getByRole("button", { name: "兑换并入场" }));
    return user;
  })();
}

describe("AdmissionRedeemPage (#645 C1.3)", () => {
  beforeEach(() => {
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

  it("manually entered code is redeemed through the existing candidate endpoint and lands on the exam start page", async () => {
    apiPost.mockResolvedValueOnce({ redeemed: true, examId: "exam-1" });
    renderPage();

    await fillAndSubmit();

    await waitFor(() =>
      expect(assign).toHaveBeenCalledWith("/exam/exam-1/start"),
    );
    expect(apiPost).toHaveBeenCalledWith("/api/admission-sessions/redeem", {
      token: CODE,
    });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows a field error and never calls the API for an empty code", async () => {
    renderPage();
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "兑换并入场" }));

    expect(await screen.findByText("请输入准考凭证码")).toBeInTheDocument();
    expect(apiPost).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
  });

  it("prefills the code from the #code fragment and immediately clears the fragment", async () => {
    const replaceState = vi
      .spyOn(window.history, "replaceState")
      .mockImplementation(() => {});

    renderPage(`/admission/redeem#code=${CODE}`);

    expect(screen.getByLabelText("准考凭证码")).toHaveValue(CODE);
    expect(replaceState).toHaveBeenCalled();
    // The credential-bearing fragment must be gone from the address bar
    // before the candidate can interact with the page.
    expect(replaceState.mock.calls.at(-1)?.[2]).toBe("/admission/redeem");
  });

  it("ignores a ?code= query parameter entirely", async () => {
    renderPage(`/admission/redeem?code=${CODE}`);

    expect(screen.getByLabelText("准考凭证码")).toHaveValue("");
    expect(apiPost).not.toHaveBeenCalled();
  });

  it.each([
    ["准考凭证无效或不可用"],
    // A leaky server wording must never reach the candidate: the same generic
    // state is rendered no matter which roster-side failure produced the 409.
    ["名册条目不存在"],
  ])(
    "renders ONE invalid/revoked/expired state without revealing roster existence (wire: %s)",
    async (serverMessage) => {
      apiPost.mockRejectedValueOnce(
        new ApiError(
          409,
          serverMessage,
          "RESOURCE_CONFLICT",
          undefined,
          "req-1",
          serverMessage,
        ),
      );
      renderPage();

      await fillAndSubmit();

      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("准考凭证无效、已撤销或已过期");
      expect(alert).not.toHaveTextContent(/名册|登记标识|registration/i);
      expect(alert).not.toHaveTextContent(CODE);
      expect(assign).not.toHaveBeenCalled();
    },
  );

  it("maps an account-session conflict to an actionable sign-out hint", async () => {
    apiPost.mockRejectedValueOnce(
      new ApiError(409, "conflict", "ACCOUNT_SESSION_ACTIVE"),
    );
    renderPage();

    await fillAndSubmit();

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "当前浏览器已登录账号，请先退出账号",
    );
    expect(assign).not.toHaveBeenCalled();
  });

  it("renders authorization outages as a retryable error state", async () => {
    apiPost.mockRejectedValueOnce(
      new ApiError(503, "unavailable", "AUTHZ_UNAVAILABLE"),
    );
    renderPage();

    await fillAndSubmit();

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "授权服务暂不可用，请稍后重试",
    );
    expect(screen.getByRole("button", { name: "兑换并入场" })).toBeEnabled();
  });

  it("renders transport failures as a retryable network error state", async () => {
    apiPost.mockRejectedValueOnce(new ApiError(0, "Network request failed"));
    renderPage();

    await fillAndSubmit();

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "网络连接失败，请稍后重试",
    );
    expect(screen.getByRole("button", { name: "兑换并入场" })).toBeEnabled();
    expect(assign).not.toHaveBeenCalled();
  });
});
