import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { permissionsForRole } from "@exam/authz";
import type { MeResponse } from "@exam/contracts";
import { AppRoutes } from "@/App";
import { BrandProvider } from "@/components/layout/BrandProvider";
import { AuthProvider } from "@/contexts/AuthContext";

const { apiGet } = vi.hoisted(() => ({ apiGet: vi.fn() }));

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
    post: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  },
  setNavigate: () => {},
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

const EXAM_ID = "11111111-1111-4111-8111-111111111111";
const ROSTER_ID = "22222222-2222-4222-8222-222222222222";
const now = "2026-12-11T10:00:00.000Z";

const admin: MeResponse = {
  principal: "user",
  id: "admin-1",
  organizationId: "org-1",
  username: "admin",
  name: "Admin",
  role: "Admin",
  capabilities: [...permissionsForRole("Admin")],
};

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <AuthProvider initialUser={admin}>
        <BrandProvider>
          <AppRoutes />
        </BrandProvider>
      </AuthProvider>
    </MemoryRouter>,
  );
}

describe("admission console admin route mounting (#645 C1.3)", () => {
  beforeEach(() => {
    apiGet.mockReset();
    apiGet.mockImplementation((path: string) => {
      if (path === `/api/exams/${EXAM_ID}/roster`) {
        return Promise.resolve([
          {
            id: ROSTER_ID,
            examId: EXAM_ID,
            registrationKey: "ROSTER-KEY-1",
            snapshot: { name: "张三" },
            candidateProfileId: ROSTER_ID,
            status: "claimed",
            revokedAt: null,
            createdAt: now,
            credentialSummary: {
              total: 0,
              issued: 0,
              consumed: 0,
              revoked: 0,
              expired: 0,
            },
            sessionSummary: {
              total: 0,
              active: 0,
              revoked: 0,
              expired: 0,
              ended: 0,
            },
          },
        ]);
      }
      if (
        path === `/api/exams/${EXAM_ID}/admission-credentials` ||
        path === `/api/exams/${EXAM_ID}/admission-sessions` ||
        path === `/api/exams/${EXAM_ID}/attempt-leases`
      ) {
        return Promise.resolve([]);
      }
      if (path === "/api/notifications/unread-count") {
        return Promise.resolve({ count: 0 });
      }
      return Promise.resolve({});
    });
  });

  it("renders the console at /admin/exams/:id/admission for a roster manager", async () => {
    renderAt(`/admin/exams/${EXAM_ID}/admission`);

    // The route is mounted under AdminLayout AND passes the per-route
    // capability guard: an unmapped/denied route renders AccessDeniedPage.
    expect(
      await screen.findByRole("heading", { name: "考务准入控制台" }),
    ).toBeInTheDocument();
    expect(await screen.findByText("ROSTER-KEY-1")).toBeInTheDocument();
  });
});
