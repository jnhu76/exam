import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { SPA_ROUTE_TEMPLATES } from "@exam/contracts";
import { AppRoutes } from "@/App";
import { BrandProvider } from "@/components/layout/BrandProvider";
import { AuthProvider } from "@/contexts/AuthContext";
import { routes } from "@/lib/routes";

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
    get: vi.fn(() => new Promise(() => {})),
    post: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  },
  setNavigate: () => {},
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

function renderAt(entry: string) {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <AuthProvider initialUser={null}>
        <BrandProvider>
          <AppRoutes />
        </BrandProvider>
      </AuthProvider>
    </MemoryRouter>,
  );
}

describe("public admission redemption route (#645 C1.3)", () => {
  it("declares the route constant and the closed SPA template vocabulary entry", () => {
    expect(routes.admissionRedeem).toBe("/admission/redeem");
    expect(SPA_ROUTE_TEMPLATES).toContain("/admission/redeem");
  });

  it("renders the public redemption page instead of the login fallback", () => {
    renderAt("/admission/redeem#code=ABCDEFGH12345678");

    // The page is PUBLIC (no account session): the anonymous catch-all must
    // not pull it to /login, and the fragment code must be consumed by the
    // page itself.
    expect(
      screen.getByRole("heading", { name: "准考凭证兑换" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "登录" })).toBeNull();
    expect(screen.getByLabelText("准考凭证码")).toHaveValue("ABCDEFGH12345678");
  });
});
