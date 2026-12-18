import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Permission, permissionsForRole } from "@exam/authz";
import type { MeResponse } from "@exam/contracts";
import { AuthProvider } from "@/contexts/AuthContext";
import { api } from "@/lib/api";
import { logger } from "@/lib/logger";
import { OperationsPage } from "./OperationsPage";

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
  },
  setNavigate: () => {},
}));

vi.mock("@/lib/logger", () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

const getMock = vi.mocked(api.get);

/** Health response shape used by the page. */
function health() {
  return { status: "ok", cpu: 10, memory: 20, dbResponseMs: 5 };
}

/** Operational diagnostics response WITHOUT the business-integrity block
 *  (the shape a Maintainer viewer receives — P7-E2A D8). */
function diag() {
  return {
    version: "1.0.0",
    uptime: 100,
    dbLatency: 5,
    redisStatus: {
      mode: "optional",
      state: "ready",
      connected: true,
      latencyMs: 1,
      degradedReason: null,
    },
    config: {
      heartbeatInterval: 1000,
      heartbeatTimeout: 5000,
      deadlineScanInterval: 2000,
    },
    heartbeatStatus: {
      interval: 1000,
      timeout: 5000,
      lastScanAt: "2026-08-12T10:00:00.000Z",
      disruptedCount: 0,
    },
    deadlineScannerStatus: {
      interval: 2000,
      lastScanAt: "2026-08-12T10:00:00.000Z",
      autoSubmitCount: 0,
    },
    emailStatus: {
      status: "available",
      enabled: true,
      worker: {
        status: "available",
        lastPollAt: "2026-08-12T10:00:00.000Z",
        lastSuccessAt: "2026-08-12T10:00:00.000Z",
        lastErrorAt: null,
        lastError: null,
      },
      outbox: { pending: 0, processing: 0, retryWait: 0, sent: 1, dead: 0 },
      oldestPendingAge: null,
      lastSuccessfulDeliveryAt: "2026-08-12T10:00:00.000Z",
    },
  };
}

/** The page polls exactly the two surviving system endpoints, in this order. */
function mockSurvivingEndpoints() {
  getMock.mockResolvedValueOnce(health()).mockResolvedValueOnce(diag());
}

async function renderPage(
  role: "Admin" | "Maintainer" = "Admin",
  overrides: Partial<MeResponse> = {},
) {
  await act(async () => {
    render(
      <MemoryRouter>
        <AuthProvider
          initialUser={{
            principal: "user",
            id: "actor-1",
            username: "actor",
            name: "Actor",
            role,
            organizationId: "org1",
            capabilities: [...permissionsForRole(role)],
            ...overrides,
          }}
        >
          <OperationsPage />
        </AuthProvider>
      </MemoryRouter>,
    );
  });
}

describe("OperationsPage", () => {
  beforeEach(() => {
    getMock.mockReset();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("renders health and runtime diagnostics from exactly the two surviving endpoints", async () => {
    mockSurvivingEndpoints();
    await renderPage();

    await waitFor(() => {
      expect(screen.getByText("运维总览")).toBeInTheDocument();
    });
    // Health stats (StatsCard renders value + suffix separately)
    expect(screen.getByText("10")).toBeInTheDocument();
    expect(screen.getByText("5")).toBeInTheDocument();
    // Diagnostics
    expect(screen.getByText("运行状态")).toBeInTheDocument();
    // No dangling fetch to the removed backup-evidence endpoints.
    expect(getMock.mock.calls.map((c) => c[0])).toEqual([
      "/api/system/health",
      "/api/system/diagnostics",
    ]);
  });

  it("renders the operational diagnostics without the business-integrity block", async () => {
    // diag() above has NO `integrity` key — the Maintainer shape. The page
    // must render fine and must not fabricate integrity content.
    mockSurvivingEndpoints();
    await renderPage();

    await waitFor(() => {
      expect(screen.getByText("Redis")).toBeInTheDocument();
      expect(screen.getByText("邮件 Worker")).toBeInTheDocument();
    });
    expect(screen.queryByText(/完整性|异常/)).not.toBeInTheDocument();
  });

  it("never renders host paths or credential-bearing strings", async () => {
    mockSurvivingEndpoints();
    await renderPage();

    await waitFor(() => {
      expect(screen.getByText("运维总览")).toBeInTheDocument();
    });
    const body = document.body.textContent ?? "";
    expect(body).not.toMatch(/\/var\/|postgresql:\/\/|password|secret/i);
  });

  it("shows each source's unavailable state when both first reads fail (#1032)", async () => {
    getMock.mockRejectedValue(new Error("boom"));
    await renderPage();

    await waitFor(() => {
      expect(screen.getByText("系统健康数据当前不可用")).toBeInTheDocument();
    });
    expect(screen.getByText("运行时诊断当前不可用")).toBeInTheDocument();
    // Per-source retry stays available for both failed sources.
    expect(
      screen.getByRole("button", { name: "重试健康读取" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "重试诊断读取" }),
    ).toBeInTheDocument();
  });
});

describe("OperationsPage auth-access entry (#1032)", () => {
  beforeEach(() => {
    getMock.mockReset();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("renders the auth-access section with per-source access chips and the Admin deep links on the happy path", async () => {
    mockSurvivingEndpoints();
    await renderPage("Admin");

    await waitFor(() => {
      expect(screen.getByText("认证与访问")).toBeInTheDocument();
    });
    // Both sources settled successfully: both chips read 访问正常.
    expect(screen.getAllByText("访问正常")).toHaveLength(2);
    // Deep links into the authorized investigation surfaces.
    expect(screen.getByRole("link", { name: "查看审计日志" })).toHaveAttribute(
      "href",
      "/admin/audit-logs",
    );
    expect(screen.getByRole("link", { name: "打开系统诊断" })).toHaveAttribute(
      "href",
      "/admin/system",
    );
    expect(
      screen.getByRole("link", { name: "查看权限注册表" }),
    ).toHaveAttribute("href", "/admin/permissions");
    // The quantify row carries the stdout handoff for exactly this viewer:
    // centralized-401/429 quantification is Host Operator work even for Admin.
    expect(screen.getByText(/会话失效 \/ 集中 401/)).toBeInTheDocument();
    expect(screen.getByText(/联系 Host Operator/)).toBeInTheDocument();
    // The entry adds no fetches of its own.
    expect(getMock.mock.calls.map((c) => c[0])).toEqual([
      "/api/system/health",
      "/api/system/diagnostics",
    ]);
  });

  it("renders the section for Maintainer: chips stay visible, business links are withheld, the handoff replaces the audit link", async () => {
    mockSurvivingEndpoints();
    await renderPage("Maintainer");

    await waitFor(() => {
      expect(screen.getAllByText("访问正常")).toHaveLength(2);
    });
    // Maintainer holds both operational capabilities: the diagnostics link stays.
    expect(
      screen.getByRole("link", { name: "打开系统诊断" }),
    ).toBeInTheDocument();
    // Business surfaces stay hidden; the handoff line takes the audit slot.
    expect(
      screen.queryByRole("link", { name: "查看审计日志" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: "查看权限注册表" }),
    ).not.toBeInTheDocument();
    // The quantify row is audit-capability-gated: without it, the handoff
    // renders exactly once (on the login-failure row).
    expect(screen.queryByText(/会话失效 \/ 集中 401/)).not.toBeInTheDocument();
    expect(screen.getAllByText(/联系 Host Operator/)).toHaveLength(1);
  });

  it("shows the loading chips until the first reads settle", async () => {
    getMock.mockImplementation(() => new Promise(() => {}));
    await renderPage("Admin");

    expect(screen.getByText("认证与访问")).toBeInTheDocument();
    // Neither source has settled: neutral loading chips, never 不可用.
    expect(screen.getAllByText("加载中")).toHaveLength(2);
    expect(screen.queryByText("不可用")).not.toBeInTheDocument();
  });

  it("maps a first-read failure to 不可用 and a failed retry over an existing snapshot to 数据降级, per source", async () => {
    getMock.mockImplementation((path: unknown) => {
      if (String(path).includes("/api/system/diagnostics")) {
        return Promise.reject(new Error("diag down"));
      }
      return Promise.resolve(health());
    });
    await renderPage("Admin");

    await waitFor(() => {
      expect(screen.getByText("10")).toBeInTheDocument();
    });
    // Health settled OK; diagnostics failed its first read with no snapshot.
    expect(screen.getAllByText("访问正常")).toHaveLength(1);
    expect(screen.getAllByText("不可用")).toHaveLength(1);

    // A health retry fails AFTER a snapshot exists: that source degrades
    // (数据降级) while the failed diagnostics source stays 不可用.
    getMock.mockRejectedValue(new Error("down"));
    fireEvent.click(screen.getByRole("button", { name: "重试健康读取" }));
    await waitFor(() => {
      expect(screen.getAllByText("数据降级")).toHaveLength(1);
    });
    expect(screen.queryAllByText("访问正常")).toHaveLength(0);
    expect(screen.getAllByText("不可用")).toHaveLength(1);
  });

  it("shows the 无权访问 chip for a source the capability set cannot read, without a request or a diagnostics link", async () => {
    getMock.mockResolvedValueOnce(health());
    await renderPage("Admin", { capabilities: [Permission.SystemHealthView] });

    await waitFor(() => {
      expect(screen.getByText("10")).toBeInTheDocument();
    });
    // Health is readable; diagnostics is capability-gated off entirely.
    expect(screen.getAllByText("访问正常")).toHaveLength(1);
    expect(screen.getAllByText("无权访问")).toHaveLength(1);
    expect(
      getMock.mock.calls.filter((c) =>
        String(c[0]).includes("/api/system/diagnostics"),
      ),
    ).toHaveLength(0);
    expect(
      screen.queryByRole("link", { name: "打开系统诊断" }),
    ).not.toBeInTheDocument();
    // This capability set holds neither the audit nor the user-read
    // capability: only the handoff line remains (once, on the login row).
    expect(
      screen.queryByRole("link", { name: "查看审计日志" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: "查看权限注册表" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/会话失效 \/ 集中 401/)).not.toBeInTheDocument();
    expect(screen.getAllByText(/联系 Host Operator/)).toHaveLength(1);
  });

  it("carries the truth-boundary footnote: no counters and no anonymous org attribution", async () => {
    mockSurvivingEndpoints();
    await renderPage("Admin");

    await waitFor(() => {
      expect(screen.getByText("认证与访问")).toBeInTheDocument();
    });
    // D2.6 truthfulness: the entry states what it does NOT provide, so an
    // operator cannot mistake page-local chips for a quantified view.
    expect(screen.getByText(/不提供 401\/403\/429 计数/)).toBeInTheDocument();
    expect(screen.getByText(/匿名事件无组织归属/)).toBeInTheDocument();
  });
});
