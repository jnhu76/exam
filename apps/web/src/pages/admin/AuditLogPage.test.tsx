import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { AuthProvider } from "@/contexts/AuthContext";
import { BrandProvider } from "@/components/layout/BrandProvider";
import { AuditLogPage } from "./AuditLogPage";
import { permissionsForRole } from "@exam/authz";

const { downloadFileMock } = vi.hoisted(() => ({
  downloadFileMock: vi.fn(),
}));

vi.mock("@/lib/download", () => ({
  downloadFile: (...args: unknown[]) => downloadFileMock(...args),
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
    get: vi.fn(),
  },
  setNavigate: () => {},
}));

vi.mock("@/components/shared/DatePicker", () => ({
  DatePicker: ({
    value,
    onChange,
    placeholder,
    "aria-label": ariaLabel,
  }: {
    value?: Date;
    onChange: (date: Date | undefined) => void;
    placeholder?: string;
    "aria-label"?: string;
  }) => (
    <button
      type="button"
      aria-label={ariaLabel}
      onClick={() =>
        onChange(
          ariaLabel === "开始日期"
            ? new Date("2025-01-15T12:00:00Z")
            : new Date("2025-01-20T12:00:00Z"),
        )
      }
    >
      {value ? value.toISOString().slice(0, 10) : placeholder}
    </button>
  ),
}));

const getMock = vi.mocked(api.get);

/**
 * Backend-driven action vocabulary (#298): the page renders the dropdown from
 * this endpoint, never from a hardcoded list.
 */
const actionsMock = {
  actions: [
    {
      action: "grading.score_entered",
      durability: "atomic",
      obligation: "privileged_mutation",
      frequency: "medium",
    },
    {
      action: "exam.publish_results",
      durability: "atomic",
      obligation: "privileged_mutation",
      frequency: "low",
    },
    {
      action: "exam.cancel",
      durability: "atomic",
      obligation: "privileged_mutation",
      frequency: "low",
    },
    {
      action: "attempt.timeGrant",
      durability: "atomic",
      obligation: "privileged_mutation",
      frequency: "low",
    },
    {
      action: "user.invited",
      durability: "atomic",
      obligation: "authority",
      frequency: "low",
    },
    {
      action: "audit_log.exported",
      durability: "synchronous_sensitive_read",
      obligation: "privacy_access",
      frequency: "low",
    },
  ],
};

const auditItems = [
  {
    id: "log-1",
    organizationId: "org-1",
    actorId: "admin-1",
    actorName: "管理员张三",
    action: "grading.score_entered",
    targetType: "attempt",
    targetId: "att-1",
    metadata: {
      questionId: "q1",
      score: 8,
      maxScore: 10,
      graderId: "admin-1",
    },
    ipAddress: "127.0.0.1",
    userAgent: "Mozilla/5.0",
    createdAt: "2025-01-15T10:00:00Z",
  },
  {
    id: "log-2",
    organizationId: "org-1",
    actorId: "admin-1",
    action: "exam.publish_results",
    targetType: "exam",
    targetId: "exam-1",
    metadata: {
      alreadyPublished: false,
      resultsPublishedAt: "2025-01-15T10:05:00Z",
    },
    ipAddress: "127.0.0.1",
    userAgent: "Mozilla/5.0",
    createdAt: "2025-01-15T10:05:00Z",
  },
  {
    // A row written by a FUTURE action that the i18n catalog does not know:
    // the table must fall back to the raw machine key without crashing
    // (C6 F-14 forward compatibility).
    id: "log-3",
    organizationId: "org-1",
    actorId: "admin-1",
    action: "future.unknown_action",
    targetType: "attempt",
    targetId: "att-2",
    metadata: {},
    ipAddress: null,
    userAgent: null,
    createdAt: "2025-01-15T10:06:00Z",
  },
  {
    // A current long machine target token (the #598 containment case): it
    // renders through the machine presenter, never as bare nowrap text.
    id: "log-4",
    organizationId: "org-1",
    actorId: "admin-1",
    action: "user.invited",
    targetType: "staff_invitation",
    targetId: "inv-7f3a91c2-0b44-4d5e-9a11-8c7d6e5f4a3b",
    metadata: {},
    ipAddress: null,
    userAgent: null,
    createdAt: "2025-01-15T10:07:00Z",
  },
];

const mockAuditData = {
  items: auditItems,
  nextCursor: "v1|2025-01-15T10:05:00.000Z|log-2",
};

/** Routes api.get by URL: actions vocabulary vs the keyset log page. */
function mockApi() {
  getMock.mockImplementation((path: string) => {
    if (path.includes("/api/admin/audit-log/actions")) {
      return Promise.resolve(actionsMock);
    }
    return Promise.resolve(mockAuditData);
  });
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={["/admin/audit-logs"]}>
      <AuthProvider
        initialUser={{
          principal: "user",
          id: "admin-1",
          username: "admin",
          name: "Admin",
          role: "Admin",
          organizationId: "org1",
          capabilities: [...permissionsForRole("Admin")],
        }}
      >
        <BrandProvider>
          <Routes>
            <Route path="/admin/audit-logs" element={<AuditLogPage />} />
          </Routes>
        </BrandProvider>
      </AuthProvider>
    </MemoryRouter>,
  );
}

describe("AuditLogPage", () => {
  beforeEach(() => {
    getMock.mockReset();
    downloadFileMock.mockReset();
    mockApi();
  });

  it("renders audit log table with entries", async () => {
    renderPage();
    // Known actions render the localized label (same filterActions authority
    // as the dropdown), not the raw machine key (C6 F-14).
    expect(await screen.findByText("评分录入")).toBeInTheDocument();
    expect(screen.getByText("公布成绩")).toBeInTheDocument();
    // A future unknown action keeps the raw compatibility channel: the full
    // machine key stays the accessible value, the visible form is the
    // presenter's deterministic shortening (#598 — never bare unbounded text
    // in a fixed-width column).
    const rawFallback = screen.getByLabelText("future.unknown_action");
    expect(rawFallback).toBeInTheDocument();
    expect(rawFallback).toHaveAttribute("title", "future.unknown_action");
    expect(rawFallback).toHaveTextContent("futur…tion");
  });

  it("declares the roles: action-label for actions, short-id for targets", async () => {
    renderPage();
    await screen.findByText("评分录入");

    // Headers and body cells carry the same frozen role for each column.
    const actionHead = document.querySelectorAll(
      '[data-slot="table-head"][data-column-role="action-label"]',
    );
    expect(actionHead.length).toBe(1);
    expect(
      document.querySelectorAll(
        '[data-slot="table-cell"][data-column-role="action-label"]',
      ).length,
    ).toBe(auditItems.length);
    // target + detail are both machine-token columns.
    expect(
      document.querySelectorAll(
        '[data-slot="table-head"][data-column-role="short-id"]',
      ).length,
    ).toBe(2);

    // Known action: the localized pill (page-local presenter, not a governed
    // StatusBadge/TagBadge; not the machine presenter path).
    const knownCell = screen
      .getByText("评分录入")
      .closest('[data-column-role="action-label"]');
    expect(knownCell).toBeTruthy();
    expect(knownCell?.querySelector("[data-overflow-policy]")).toBeNull();
    expect(knownCell?.querySelector('[data-slot="badge"]')).toBeNull();

    // Unknown action: the accessible machine presenter inside the SAME
    // semantic column.
    const rawFallback = screen.getByLabelText("future.unknown_action");
    expect(
      rawFallback.closest('[data-column-role="action-label"]'),
    ).toBeTruthy();
    expect(rawFallback).toHaveAttribute(
      "data-overflow-policy",
      "truncate-middle",
    );

    // Target: the long current token renders through the machine presenter
    // with the full value still accessible.
    const targetPresenter = screen.getByLabelText("staff_invitation");
    expect(targetPresenter).toHaveAttribute(
      "data-overflow-policy",
      "truncate-middle",
    );
    expect(targetPresenter).toHaveAttribute("title", "staff_invitation");
    expect(targetPresenter).toHaveTextContent("staff…tion");
    expect(
      targetPresenter.closest('[data-column-role="short-id"]'),
    ).toBeTruthy();
  });

  it("renders target type and target id", async () => {
    renderPage();
    await screen.findByText("评分录入");
    expect(screen.getAllByText("attempt").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("exam").length).toBeGreaterThanOrEqual(1);
  });

  it("shows empty state when no logs", async () => {
    getMock.mockImplementation((path: string) => {
      if (path.includes("/api/admin/audit-log/actions")) {
        return Promise.resolve(actionsMock);
      }
      return Promise.resolve({ items: [], nextCursor: null });
    });
    renderPage();
    expect(await screen.findByText("暂无审计日志")).toBeInTheDocument();
  });

  it("shows error state on fetch failure", async () => {
    getMock.mockImplementation((path: string) => {
      if (path.includes("/api/admin/audit-log/actions")) {
        return Promise.resolve(actionsMock);
      }
      return Promise.reject(new Error("Network error"));
    });
    renderPage();
    expect(await screen.findByText("加载审计日志失败")).toBeInTheDocument();
  });

  it("navigates pages with keyset next/prev", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("评分录入");

    // A non-null nextCursor enables the next button.
    const nextButton = screen.getByRole("button", { name: /下一页/ });
    expect(nextButton).toBeEnabled();
    await user.click(nextButton);

    // The next request carries the opaque cursor.
    await waitFor(() => {
      const lastCall = getMock.mock.calls.at(-1)?.[0] as string;
      expect(lastCall).toContain("cursor=");
    });

    // After navigating forward, the prev button becomes enabled.
    const prevButton = screen.getByRole("button", { name: /上一页/ });
    expect(prevButton).toBeEnabled();
  });

  it("disables the prev button on the first page", async () => {
    renderPage();
    await screen.findByText("评分录入");
    expect(screen.getByRole("button", { name: /上一页/ })).toBeDisabled();
  });

  it("retry button re-fetches data on error", async () => {
    getMock.mockImplementation((path: string) => {
      if (path.includes("/api/admin/audit-log/actions")) {
        return Promise.resolve(actionsMock);
      }
      return Promise.reject(new Error("fail"));
    });
    renderPage();
    await screen.findByText("加载审计日志失败");

    mockApi();
    await userEvent.setup().click(screen.getByText("重试"));
    expect(await screen.findByText("评分录入")).toBeInTheDocument();
  });

  it("retry after a failed page resets the keyset cursor path together with the first page (#877)", async () => {
    const user = userEvent.setup();
    const firstPage = {
      items: auditItems,
      nextCursor: "fresh-page1-cursor",
    };
    let call = 0;
    getMock.mockImplementation((path: string) => {
      if (path.includes("/api/admin/audit-log/actions")) {
        return Promise.resolve(actionsMock);
      }
      call += 1;
      if (call === 2) {
        // Page 2 fails the way a version-stale cursor does (400
        // INVALID_CURSOR surfaces here as a rejected request).
        return Promise.reject(new Error("INVALID_CURSOR"));
      }
      return Promise.resolve(firstPage);
    });
    renderPage();
    await screen.findByText("评分录入");

    // Navigate forward once so the cursor path holds real state.
    await user.click(screen.getByRole("button", { name: /下一页/ }));
    expect(await screen.findByText("加载审计日志失败")).toBeInTheDocument();

    await user.click(screen.getByText("重试"));
    // The first page is back …
    expect(await screen.findByText("评分录入")).toBeInTheDocument();
    // … and the cursor path restarted with it: prev is disabled again. A
    // stale pastCursors stack would keep it enabled, and every prev hop
    // would replay a dead cursor and re-fail.
    const prev = screen.getByRole("button", { name: /上一页/ });
    await waitFor(() => expect(prev).toBeDisabled());

    // Next continues from the FIRST page's fresh cursor, not the failed
    // session's position.
    await user.click(screen.getByRole("button", { name: /下一页/ }));
    await waitFor(() => {
      const lastCall = getMock.mock.calls.at(-1)?.[0] as string;
      expect(lastCall).toContain("cursor=fresh-page1-cursor");
    });
  });

  it("sends targetType query param when target filter is set", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("评分录入");

    const targetTrigger = screen.getByRole("combobox", {
      name: /全部目标/,
    });
    await user.click(targetTrigger);
    await user.click(await screen.findByRole("option", { name: "考试" }));

    const lastCall = getMock.mock.calls.at(-1)?.[0] as string;
    expect(lastCall).toContain("targetType=exam");
  });

  it("renders 开始日期 / 结束日期 date-range pickers", async () => {
    renderPage();
    await screen.findByText("评分录入");
    expect(screen.getByLabelText("开始日期")).toBeInTheDocument();
    expect(screen.getByLabelText("结束日期")).toBeInTheDocument();
  });

  it("sends from / to query params when a date range is selected", async () => {
    renderPage();
    await screen.findByText("评分录入");

    fireEvent.click(screen.getByLabelText("开始日期"));
    await waitFor(() => {
      const lastCall = getMock.mock.calls.at(-1)?.[0] as string;
      expect(lastCall).toMatch(/from=\d{4}-\d{2}-\d{2}T/);
    });

    fireEvent.click(screen.getByLabelText("结束日期"));

    await waitFor(() => {
      const lastCall = getMock.mock.calls.at(-1)?.[0] as string;
      expect(lastCall).toMatch(/from=\d{4}-\d{2}-\d{2}T/);
      expect(lastCall).toMatch(/to=\d{4}-\d{2}-\d{2}T/);
    });
  });

  it("has a clear-filters control that resets all filters", async () => {
    renderPage();
    await screen.findByText("评分录入");

    fireEvent.click(screen.getByRole("combobox", { name: /全部操作/ }));
    fireEvent.click(await screen.findByRole("option", { name: "公布成绩" }));
    await screen.findByText("评分录入");

    fireEvent.click(screen.getByText("清空筛选"));

    await waitFor(() => {
      const lastCall = getMock.mock.calls.at(-1)?.[0] as string;
      expect(lastCall).not.toContain("action=");
    });
  });

  it("renders resolved actorName instead of raw actorId when present", async () => {
    renderPage();
    expect(await screen.findByText("管理员张三")).toBeInTheDocument();
  });

  it("falls back to raw actorId when actorName is absent", async () => {
    renderPage();
    await screen.findByText("管理员张三");
    expect(screen.getAllByText("admin-1").length).toBeGreaterThanOrEqual(1);
  });

  it("renders the action dropdown FROM the backend vocabulary, not a hardcoded list", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("管理员张三");
    // A #297 action shipped after the old hardcoded list: present because the
    // dropdown is backend-driven, with a Chinese label from i18n.
    await user.click(screen.getByRole("combobox", { name: /全部操作/ }));
    expect(
      await screen.findByRole("option", { name: "邀请用户" }),
    ).toBeInTheDocument();
    // The export action is present with its label too.
    expect(
      screen.getByRole("option", { name: "导出审计日志" }),
    ).toBeInTheDocument();
  });

  it("sends the exact action value when a backend-driven action is selected", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("管理员张三");

    await user.click(screen.getByRole("combobox", { name: /全部操作/ }));
    const grantOption = await screen.findByRole("option", {
      name: "授予考试时间",
    });
    expect(grantOption).toBeInTheDocument();
    // The raw action key must not appear as a visible label.
    expect(screen.queryByText("attempt.timeGrant")).not.toBeInTheDocument();

    await user.click(grantOption);
    await waitFor(() => {
      const lastCall = getMock.mock.calls.at(-1)?.[0] as string;
      expect(lastCall).toContain("action=attempt.timeGrant");
    });
  });

  // ── #800 PR-C A3-F2: exact-ID filters + complete target vocabulary ──────
  // The backend filter chain accepts targetId/actorId exactly (audit.ts
  // buildAuditFilter), but the UI only sent action/targetType/from/to —
  // "what did admin X do" and "which operations touched this exam" were
  // impossible from the UI. The target-type dropdown also lacked most of the
  // target types the backend actually writes (course/login/incident/…).

  it("sends targetId query param when the target-id filter is committed", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("管理员张三");

    const input = screen.getByRole("textbox", { name: "对象 ID" });
    await user.type(input, "exam-1");
    fireEvent.blur(input);

    await waitFor(() => {
      const lastCall = getMock.mock.calls.at(-1)?.[0] as string;
      expect(lastCall).toContain("targetId=exam-1");
    });
  });

  it("sends actorId query param when the actor-id filter is committed", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("管理员张三");

    const input = screen.getByRole("textbox", { name: "操作者 ID" });
    await user.type(input, "admin-1");
    fireEvent.blur(input);

    await waitFor(() => {
      const lastCall = getMock.mock.calls.at(-1)?.[0] as string;
      expect(lastCall).toContain("actorId=admin-1");
    });
  });

  it("carries targetId/actorId into the CSV export query", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("管理员张三");

    const input = screen.getByRole("textbox", { name: "对象 ID" });
    await user.type(input, "exam-1");
    fireEvent.blur(input);
    await waitFor(() => {
      const lastCall = getMock.mock.calls.at(-1)?.[0] as string;
      expect(lastCall).toContain("targetId=exam-1");
    });

    await user.click(screen.getByRole("button", { name: /导出 CSV/ }));
    await waitFor(() => expect(downloadFileMock).toHaveBeenCalled());
    const exportPath = downloadFileMock.mock.calls.at(-1)?.[0] as string;
    expect(exportPath).toContain("/api/admin/audit-logs/export");
    expect(exportPath).toContain("targetId=exam-1");
  });

  it("offers the complete backend target-type vocabulary (e.g. 课程/登录/事件)", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("管理员张三");

    await user.click(screen.getByRole("combobox", { name: /全部目标/ }));
    // Three of the target types the backend writes that the old 6-item list
    // omitted; each must render with its localized label.
    expect(
      await screen.findByRole("option", { name: "课程" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "登录" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "事件" })).toBeInTheDocument();

    // Selecting one sends the exact backend value.
    await user.click(screen.getByRole("option", { name: "事件" }));
    await waitFor(() => {
      const lastCall = getMock.mock.calls.at(-1)?.[0] as string;
      expect(lastCall).toContain("targetType=incident");
    });
  });

  it("clear-filters also resets the exact-ID inputs", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("管理员张三");

    const input = screen.getByRole("textbox", { name: "对象 ID" });
    await user.type(input, "exam-1");
    fireEvent.blur(input);
    await waitFor(() => {
      const lastCall = getMock.mock.calls.at(-1)?.[0] as string;
      expect(lastCall).toContain("targetId=exam-1");
    });

    fireEvent.click(screen.getByText("清空筛选"));

    await waitFor(() => {
      const lastCall = getMock.mock.calls.at(-1)?.[0] as string;
      expect(lastCall).not.toContain("targetId=");
    });
    expect(screen.getByRole("textbox", { name: "对象 ID" })).toHaveValue("");
  });

  it("expands and collapses a log entry through a real toggle button bound to the detail region", async () => {
    const user = userEvent.setup();
    renderPage();
    const table = await screen.findByRole("table");

    // The expansion control is a real button (keyboard/AT reachable), named
    // after the row's own action, not a mouse-only clickable row.
    const toggle = within(table).getByRole("button", {
      name: /评分录入/,
    });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    const regionId = toggle.getAttribute("aria-controls");
    expect(regionId).toBeTruthy();

    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    const region = screen.getByRole("region", { name: "日志详情" });
    expect(region).toHaveAttribute("id", regionId);
    // The expanded region carries the row's metadata payload.
    expect(within(region).getByText(/"questionId"/)).toBeInTheDocument();

    // Enter on the focused button collapses again (native button semantics).
    toggle.focus();
    await user.keyboard("{Enter}");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("region")).not.toBeInTheDocument();
  });
});
