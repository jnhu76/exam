import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api, ApiError } from "@/lib/api";
import { toast } from "sonner";
import { AuthProvider } from "@/contexts/AuthContext";
import { BrandProvider } from "@/components/layout/BrandProvider";
import { ExamDetailPage } from "./ExamDetailPage";
import { permissionsForRole } from "@exam/authz";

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
    post: vi.fn(),
    delete: vi.fn(),
  },
  setNavigate: () => {},
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { logger } from "@/lib/logger";

const getMock = vi.mocked(api.get);
const postMock = vi.mocked(api.post);
const deleteMock = vi.mocked(api.delete);

const mockDraftExam = {
  id: "exam-1",
  title: "期末能力测评",
  description: "",
  courseId: "course-1",
  status: "draft",
  timingMode: "timed_window",
  durationMinutes: 60,
  openAt: new Date().toISOString(),
  closeAt: new Date(Date.now() + 86400000).toISOString(),
  passingScore: 60,
  totalScore: 100,
  questionIds: ["q1", "q2"],
  controlFlags: {},
  retakePolicy: "no-retake",
  scoreStrategy: "best",
  maxAttempts: 1,
  stats: { participantCount: 0, completedCount: 0, passedCount: 0 },
  participants: [],
};

function renderPage(role: "Admin" | "Teacher" = "Admin") {
  return render(
    <MemoryRouter initialEntries={["/admin/exams/exam-1"]}>
      <AuthProvider
        initialUser={{
          principal: "user",
          id: "admin-1",
          username: "admin",
          name: "Admin",
          role,
          organizationId: "org1",
          capabilities: [...permissionsForRole(role)],
        }}
      >
        <BrandProvider>
          <Routes>
            <Route path="/admin/exams/:id" element={<ExamDetailPage />} />
          </Routes>
        </BrandProvider>
      </AuthProvider>
    </MemoryRouter>,
  );
}

describe("ExamDetailPage", () => {
  beforeEach(() => {
    getMock.mockReset();
    postMock.mockReset();
    deleteMock.mockReset();
    vi.mocked(logger.warn).mockClear();
    getMock.mockImplementation((path: string) => {
      if (path.includes("/enrollments")) return Promise.resolve([]);
      return Promise.resolve({ ...mockDraftExam });
    });
  });

  describe("layout structure", () => {
    it("renders stats cards at the top", async () => {
      renderPage();
      expect(await screen.findByText("期末能力测评")).toBeInTheDocument();
      expect(screen.getByText("状态")).toBeInTheDocument();
      expect(screen.getByText("考试时长")).toBeInTheDocument();
      // R0-F5: unified passing-requirement vocabulary, threshold /
      // full-marks pair with an explicit unit.
      expect(screen.getByText("及格要求")).toBeInTheDocument();
      expect(screen.getByText("60/100 分")).toBeInTheDocument();
      expect(screen.getByText("题目数量")).toBeInTheDocument();
    });

    it("renders config section", async () => {
      renderPage();
      expect(await screen.findByText("考试配置")).toBeInTheDocument();
      // Policy enums render as localized labels, never raw values.
      expect(screen.getByText("定时窗口")).toBeInTheDocument();
      expect(screen.queryByText("timed_window")).not.toBeInTheDocument();
    });

    // Characterization: the detail stat strip is the StatsCard authority and
    // the config block is a PageSection — each title must sit inside its
    // governed region holding the associated value.
    it("keeps stat and config titles inside their governed regions", async () => {
      renderPage();
      const statusLabel = await screen.findByText("状态");
      const statCard = statusLabel.closest("[data-slot='stats-card']");
      expect(statCard).toBeInTheDocument();
      const configLabel = await screen.findByText("考试配置");
      const configSection = configLabel.closest("section");
      expect(configSection).toBeInTheDocument();
      expect(configSection).toHaveTextContent("定时窗口");
    });

    it("renders Phase 1 tabs without audit placeholder", async () => {
      renderPage();
      expect(
        await screen.findByRole("tab", { name: "报考" }),
      ).toBeInTheDocument();
      expect(screen.getByRole("tab", { name: "成绩" })).toBeInTheDocument();
      expect(
        screen.queryByRole("tab", { name: "操作日志" }),
      ).not.toBeInTheDocument();
    });
  });

  describe("enrollment tab", () => {
    it("shows enrollment stats and table in报考 tab", async () => {
      getMock.mockImplementation((path: string) => {
        if (path.includes("/enrollments"))
          return Promise.resolve([
            {
              id: "enr-1",
              examId: "exam-1",
              candidateId: "c1",
              candidateDisplayName: "张三",
              candidateIdentity: "EMP001",
              status: "assigned",
              attemptCount: 0,
              finalScore: null,
              finalPassed: null,
            },
          ]);
        return Promise.resolve({
          ...mockDraftExam,
          stats: { participantCount: 1, completedCount: 0, passedCount: 0 },
        });
      });
      renderPage();
      const table = await screen.findByRole("table");
      expect(within(table).getByText("张三")).toBeInTheDocument();
      expect(within(table).getByText("EMP001")).toBeInTheDocument();
    });

    it("shows empty state when no enrollments", async () => {
      renderPage();
      expect(await screen.findByText("暂无考生")).toBeInTheDocument();
    });
  });

  describe("scores tab", () => {
    it("shows scores tab content with link to score list", async () => {
      renderPage();
      await screen.findByRole("tab", { name: "成绩" });
      const user = userEvent.setup();
      await user.click(screen.getByRole("tab", { name: "成绩" }));
      expect(screen.getByText("成绩管理")).toBeInTheDocument();
    });
  });

  describe("publish and archive", () => {
    it("shows Teacher authoring actions but hides Admin-only lifecycle actions", async () => {
      getMock.mockImplementation((path: string) => {
        if (path.includes("/enrollments")) return Promise.resolve([]);
        return Promise.resolve({
          ...mockDraftExam,
          status: "open",
          resultPublicationMode: "manual",
          resultsPublishedAt: null,
        });
      });

      renderPage("Teacher");

      expect(
        await screen.findByTestId("exam-detail-close-btn"),
      ).toBeInTheDocument();
      expect(
        screen.getByTestId("exam-detail-publish-results-btn"),
      ).toBeInTheDocument();
      expect(screen.getByText("添加考生")).toBeInTheDocument();
      expect(
        screen.queryByTestId("exam-detail-extend-btn"),
      ).not.toBeInTheDocument();
      expect(screen.queryByText("监考")).not.toBeInTheDocument();
      expect(screen.queryByText("取消考试")).not.toBeInTheDocument();
    });

    it("hides published-state Admin-only lifecycle actions from Teacher", async () => {
      getMock.mockImplementation((path: string) => {
        if (path.includes("/enrollments")) return Promise.resolve([]);
        return Promise.resolve({
          ...mockDraftExam,
          status: "published",
          resultPublicationMode: "manual",
          resultsPublishedAt: null,
        });
      });

      renderPage("Teacher");

      await screen.findByText("期末能力测评");
      expect(
        screen.queryByTestId("exam-detail-unpublish-btn"),
      ).not.toBeInTheDocument();
      expect(screen.queryByText("归档")).not.toBeInTheDocument();
      expect(screen.queryByText("取消考试")).not.toBeInTheDocument();
      expect(
        screen.getByTestId("exam-detail-publish-results-btn"),
      ).toBeInTheDocument();
    });

    it("publishes exam successfully", async () => {
      postMock.mockResolvedValue({});
      const user = userEvent.setup();
      renderPage();
      await user.click(await screen.findByText("发布考试"));
      await waitFor(() => {
        expect(postMock).toHaveBeenCalledWith("/api/exams/exam-1/publish");
      });
    });

    it("shows publish error message on failure", async () => {
      postMock.mockRejectedValue(
        new ApiError(409, "考试已发布，不能重复发布", "EXAM_ALREADY_PUBLISHED"),
      );
      const user = userEvent.setup();
      renderPage();
      await user.click(await screen.findByText("发布考试"));
      expect(
        await screen.findByText("考试已发布，不能重复发布"),
      ).toBeInTheDocument();
    });

    it("reports exam_admin.publish_failed with the stable error code on failure", async () => {
      postMock.mockRejectedValue(
        new ApiError(409, "考试已发布，不能重复发布", "EXAM_ALREADY_PUBLISHED"),
      );
      const user = userEvent.setup();
      renderPage();
      await user.click(await screen.findByText("发布考试"));

      await waitFor(() => {
        expect(logger.warn).toHaveBeenCalledWith("exam_admin.publish_failed", {
          examId: "exam-1",
          errorCode: "EXAM_ALREADY_PUBLISHED",
        });
      });
      // The toast message (raw server compat text) must stay out of the
      // telemetry metadata — category/code only.
      expect(logger.warn).not.toHaveBeenCalledWith(
        "exam_admin.publish_failed",
        expect.objectContaining({ message: expect.anything() }),
      );
    });

    it("opens confirmation before archiving a published exam", async () => {
      getMock.mockImplementation((path: string) => {
        if (path.includes("/enrollments")) return Promise.resolve([]);
        return Promise.resolve({ ...mockDraftExam, status: "published" });
      });
      postMock.mockResolvedValue({});
      const user = userEvent.setup();
      renderPage();
      await screen.findByText("期末能力测评");
      await user.click(screen.getByText("归档"));
      const dialog = await screen.findByRole("alertdialog");
      expect(within(dialog).getByText(/期末能力测评/)).toBeInTheDocument();
      const confirm = within(dialog).getByRole("button", { name: "确认" });
      expect(confirm).toHaveAttribute("data-variant", "destructive");
      await user.click(confirm);
      await waitFor(() => {
        expect(postMock).toHaveBeenCalledWith("/api/exams/exam-1/archive");
      });
    });

    it("does not show cancel button for draft exams", async () => {
      // draft → no cancel button
      getMock.mockImplementation((path: string) => {
        if (path.includes("/enrollments")) return Promise.resolve([]);
        return Promise.resolve({ ...mockDraftExam, status: "draft" });
      });
      renderPage();
      await screen.findByText("期末能力测评");
      expect(screen.queryByText("取消考试")).not.toBeInTheDocument();
    });

    it("opens confirmation and cancels a published exam", async () => {
      getMock.mockImplementation((path: string) => {
        if (path.includes("/enrollments")) return Promise.resolve([]);
        return Promise.resolve({ ...mockDraftExam, status: "published" });
      });
      postMock.mockResolvedValue({});
      const user = userEvent.setup();
      renderPage();
      await screen.findByText("期末能力测评");
      await user.click(screen.getByText("取消考试"));
      const dialog = await screen.findByRole("alertdialog");
      expect(within(dialog).getByText(/期末能力测评/)).toBeInTheDocument();
      const confirm = within(dialog).getByRole("button", { name: "确认" });
      expect(confirm).toHaveAttribute("data-variant", "destructive");
      await user.click(confirm);
      await waitFor(() => {
        expect(postMock).toHaveBeenCalledWith("/api/exams/exam-1/cancel");
      });
    });

    // Stale-extend recovery contract (#792; supersedes the AUGMENT-B as-built
    // characterization, which pinned "generic toast + dialog open + no
    // refetch" for every failure). A 409 EXAM_EXTEND_NOT_ALLOWED with
    // details.reason = ALREADY_CLOSED means another admin closed the exam
    // while this page held a stale open state: the recovery branch exits the
    // dialog, refetches once, and lets the fresh server status drive the
    // projection — the "updated" claim is made only after the refetch
    // succeeded. Every OTHER failure keeps the legacy handling (generic
    // toast, dialog open, no refetch).
    const staleClosedError = () =>
      new ApiError(409, "考试当前状态不能延长", "EXAM_EXTEND_NOT_ALLOWED", {
        reason: "ALREADY_CLOSED",
      });

    it("stale-close 409 exits the dialog, refetches once, and projects the refreshed closed state", async () => {
      // Superset shape up front so the pre/post-refresh payloads share one
      // inferred type (mockDraftExam alone lacks the results fields).
      let currentExam = {
        ...mockDraftExam,
        status: "open",
        resultPublicationMode: "manual",
        resultsPublishedAt: null,
      };
      getMock.mockImplementation((path: string) => {
        if (path.includes("/enrollments")) return Promise.resolve([]);
        return Promise.resolve({ ...currentExam });
      });
      postMock.mockRejectedValueOnce(staleClosedError());
      const user = userEvent.setup();
      renderPage();
      await screen.findByText("期末能力测评");
      expect(screen.getByTestId("exam-detail-extend-btn")).toBeInTheDocument();

      await user.click(screen.getByTestId("exam-detail-extend-btn"));
      const dialog = screen.getByRole("dialog");
      // The server truth flips before the rejection's refetch lands: the
      // initial page rendered open, the refresh must observe closed.
      currentExam = { ...currentExam, status: "closed" };
      await user.click(
        within(dialog).getByRole("button", { name: "延长 15 分钟" }),
      );

      // Exactly one rejected extend mutation, then exactly one refresh.
      await waitFor(() => {
        expect(postMock).toHaveBeenCalledTimes(1);
      });
      expect(postMock).toHaveBeenCalledWith("/api/exams/exam-1/extend", {
        extendMinutes: 15,
      });
      await waitFor(() => {
        expect(toast.error).toHaveBeenCalledWith(
          "考试已关闭，无法延长。已为你更新考试状态。",
        );
      });
      // The rejected operation never claims success.
      expect(toast.success).not.toHaveBeenCalled();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      // Server-driven projection: the stale open-state entries are gone and
      // the closed status badge is shown.
      expect(
        screen.queryByTestId("exam-detail-extend-btn"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByTestId("exam-detail-close-btn"),
      ).not.toBeInTheDocument();
      expect(screen.queryByText("取消考试")).not.toBeInTheDocument();
      expect(screen.getByText("已关闭")).toBeInTheDocument();
      // The refreshed closed projection is not merely a subtraction: the
      // still-legal closed-state entries (archive for the capable Admin,
      // manual-mode publish-results) appear, exactly as a native closed
      // render would.
      expect(screen.getByText("归档")).toBeInTheDocument();
      expect(
        screen.getByTestId("exam-detail-publish-results-btn"),
      ).toBeInTheDocument();
    });

    it("stale-close 409 with a failing refetch reports the real failure and keeps the retry path", async () => {
      let refreshMustFail = false;
      getMock.mockImplementation((path: string) => {
        if (path.includes("/enrollments")) return Promise.resolve([]);
        if (refreshMustFail) return Promise.reject(new Error("network down"));
        return Promise.resolve({ ...mockDraftExam, status: "open" });
      });
      postMock.mockRejectedValueOnce(staleClosedError());
      const user = userEvent.setup();
      renderPage();
      await screen.findByText("期末能力测评");
      const readsAfterLoad = getMock.mock.calls.length;

      await user.click(screen.getByTestId("exam-detail-extend-btn"));
      const dialog = screen.getByRole("dialog");
      refreshMustFail = true;
      await user.click(
        within(dialog).getByRole("button", { name: "延长 15 分钟" }),
      );

      await waitFor(() => {
        expect(toast.error).toHaveBeenCalledWith(
          "考试已关闭，无法延长。最新状态加载失败，请重试。",
        );
      });
      // No false recovery claim for a failed refresh.
      expect(toast.success).not.toHaveBeenCalled();
      // One rejected mutation, exactly one refresh attempt, no loop.
      expect(postMock).toHaveBeenCalledTimes(1);
      expect(getMock.mock.calls.length).toBe(readsAfterLoad + 1);
      // The failed refresh surfaces the standard retryable error state —
      // never a blank page or a stale actionable dialog.
      expect(await screen.findByText("加载考试详情失败")).toBeInTheDocument();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });

    it("non-stale extend failures keep the legacy handling: generic toast, dialog open, no refetch", async () => {
      getMock.mockImplementation((path: string) => {
        if (path.includes("/enrollments")) return Promise.resolve([]);
        return Promise.resolve({ ...mockDraftExam, status: "open" });
      });
      postMock.mockRejectedValueOnce(
        new ApiError(500, "服务器内部错误", "INTERNAL_ERROR"),
      );
      const user = userEvent.setup();
      renderPage();
      await screen.findByText("期末能力测评");
      const readsAfterLoad = getMock.mock.calls.length;

      await user.click(screen.getByTestId("exam-detail-extend-btn"));
      const dialog = screen.getByRole("dialog");
      await user.click(
        within(dialog).getByRole("button", { name: "延长 15 分钟" }),
      );

      await waitFor(() => {
        expect(toast.error).toHaveBeenCalledWith("延长失败，请稍后重试");
      });
      expect(toast.success).not.toHaveBeenCalled();
      expect(postMock).toHaveBeenCalledTimes(1);
      expect(getMock.mock.calls.length).toBe(readsAfterLoad);
      expect(screen.getByRole("dialog")).toBeInTheDocument();
      expect(screen.getByTestId("exam-detail-extend-btn")).toBeInTheDocument();
    });

    // Closed-state action projection (post-#784 hardening, #791): the closed
    // branch previously had NO permanent component owner — the one-shot CDP
    // witness (C-J2 J2-D) was consumed and never counted as regression
    // protection. Per the lifecycle (draft → published → open → closed →
    // archived) a closed exam keeps Archive and — for manual-mode exams with
    // unpublished results — Publish Results, and loses every draft/open/
    // published-only entry. Deliberately NOT "only an archive button".
    const closedExam = {
      ...mockDraftExam,
      status: "closed",
      resultPublicationMode: "manual",
      resultsPublishedAt: null,
    };

    it("renders the closed status with archive, publish-results and back-to-list entries", async () => {
      getMock.mockImplementation((path: string) => {
        if (path.includes("/enrollments")) return Promise.resolve([]);
        return Promise.resolve({ ...closedExam });
      });

      renderPage("Admin");

      expect(await screen.findByText("期末能力测评")).toBeInTheDocument();
      expect(screen.getByText("已关闭")).toBeInTheDocument();
      expect(screen.getByText("归档")).toBeInTheDocument();
      expect(
        screen.getByTestId("exam-detail-publish-results-btn"),
      ).toBeInTheDocument();
      expect(screen.getByText("返回列表")).toBeEnabled();
    });

    it("hides every draft/open/published-only lifecycle entry in the closed state", async () => {
      getMock.mockImplementation((path: string) => {
        if (path.includes("/enrollments")) return Promise.resolve([]);
        return Promise.resolve({ ...closedExam });
      });

      renderPage("Admin");

      await screen.findByText("期末能力测评");
      expect(
        screen.queryByTestId("exam-detail-close-btn"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByTestId("exam-detail-extend-btn"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByTestId("exam-detail-unpublish-btn"),
      ).not.toBeInTheDocument();
      expect(screen.queryByText("取消考试")).not.toBeInTheDocument();
      expect(screen.queryByText("发布考试")).not.toBeInTheDocument();
      expect(screen.queryByText("编辑")).not.toBeInTheDocument();
      expect(screen.queryByText("监考")).not.toBeInTheDocument();
    });

    it("shows publish-results button for manual-mode unpublished published exam", async () => {
      getMock.mockImplementation((path: string) => {
        if (path.includes("/enrollments")) return Promise.resolve([]);
        return Promise.resolve({
          ...mockDraftExam,
          status: "published",
          resultPublicationMode: "manual",
          resultsPublishedAt: null,
        });
      });
      renderPage();
      expect(
        await screen.findByTestId("exam-detail-publish-results-btn"),
      ).toBeInTheDocument();
    });

    it("hides publish-results button when results already published", async () => {
      getMock.mockImplementation((path: string) => {
        if (path.includes("/enrollments")) return Promise.resolve([]);
        return Promise.resolve({
          ...mockDraftExam,
          status: "published",
          resultPublicationMode: "manual",
          resultsPublishedAt: new Date().toISOString(),
        });
      });
      renderPage();
      await screen.findByText("期末能力测评");
      expect(
        screen.queryByTestId("exam-detail-publish-results-btn"),
      ).toBeNull();
    });

    it("hides publish-results button for immediate-mode exam", async () => {
      getMock.mockImplementation((path: string) => {
        if (path.includes("/enrollments")) return Promise.resolve([]);
        return Promise.resolve({
          ...mockDraftExam,
          status: "published",
          resultPublicationMode: "immediate",
          resultsPublishedAt: null,
        });
      });
      renderPage();
      await screen.findByText("期末能力测评");
      expect(
        screen.queryByTestId("exam-detail-publish-results-btn"),
      ).toBeNull();
    });

    it("publishes results after confirmation", async () => {
      getMock.mockImplementation((path: string) => {
        if (path.includes("/enrollments")) return Promise.resolve([]);
        return Promise.resolve({
          ...mockDraftExam,
          status: "published",
          resultPublicationMode: "manual",
          resultsPublishedAt: null,
        });
      });
      postMock.mockResolvedValue({
        ok: true,
        resultsPublishedAt: new Date().toISOString(),
        alreadyPublished: false,
      });
      const user = userEvent.setup();
      renderPage();
      await screen.findByTestId("exam-detail-publish-results-btn");
      await user.click(screen.getByTestId("exam-detail-publish-results-btn"));
      const dialog = await screen.findByRole("alertdialog");
      await user.click(within(dialog).getByRole("button", { name: "确认" }));
      await waitFor(() => {
        expect(postMock).toHaveBeenCalledWith(
          "/api/exams/exam-1/publish-results",
        );
      });
    });
  });

  describe("enrollment management", () => {
    it("opens add enrollment dialog", async () => {
      getMock.mockImplementation((path: string) => {
        if (path.includes("/enrollments")) return Promise.resolve([]);
        if (path.includes("/api/candidates"))
          return Promise.resolve({ items: [], total: 0 });
        return Promise.resolve(mockDraftExam);
      });
      const user = userEvent.setup();
      renderPage();
      await screen.findByText("期末能力测评");
      const addButtons = screen.getAllByText("添加考生");
      await user.click(addButtons[0]!);
      expect(screen.getByRole("dialog")).toBeInTheDocument();
    });

    it("shows enrollment status using StatusBadge", async () => {
      getMock.mockImplementation((path: string) => {
        if (path.includes("/enrollments"))
          return Promise.resolve([
            {
              id: "enr-1",
              examId: "exam-1",
              candidateId: "c1",
              candidateDisplayName: "张三",
              candidateIdentity: "EMP001",
              status: "assigned",
              attemptCount: 0,
              finalScore: null,
              finalPassed: null,
            },
          ]);
        return Promise.resolve(mockDraftExam);
      });
      renderPage();
      const table = await screen.findByRole("table");
      expect(within(table).getByText("张三")).toBeInTheDocument();
      expect(within(table).getByText("已分配")).toBeInTheDocument();
    });

    it("shows remove button only for assigned enrollments", async () => {
      getMock.mockImplementation((path: string) => {
        if (path.includes("/enrollments"))
          return Promise.resolve([
            {
              id: "enr-1",
              examId: "exam-1",
              candidateId: "c1",
              candidateDisplayName: "张三",
              status: "assigned",
              attemptCount: 0,
              finalScore: null,
              finalPassed: null,
            },
            {
              id: "enr-2",
              examId: "exam-1",
              candidateId: "c2",
              candidateDisplayName: "李四",
              status: "completed",
              attemptCount: 1,
              finalScore: 80,
              finalPassed: true,
            },
          ]);
        return Promise.resolve(mockDraftExam);
      });
      renderPage();
      const table = await screen.findByRole("table");
      expect(within(table).getByText("张三")).toBeInTheDocument();
      const removeButtons = within(table).getAllByRole("button", {
        name: "移除考生",
      });
      expect(removeButtons).toHaveLength(1);
    });
  });

  describe("error states", () => {
    it("shows error state when exam loading fails", async () => {
      getMock.mockRejectedValue(new Error("fail"));
      renderPage();
      expect(await screen.findByText("加载考试详情失败")).toBeInTheDocument();
    });
  });

  // Phase A2 nullable timing (issue #389): deadline/untimed responses carry
  // durationMinutes = null (and closeAt = null for untimed). Projections must
  // key on the canonical timingMode and never render a fabricated duration or
  // an epoch timestamp, matching the candidate-side narrowing in StartExamPage.
  describe("nullable timing modes", () => {
    it("renders the explicit duration for timed_window", async () => {
      getMock.mockImplementation((path: string) => {
        if (path.includes("/enrollments")) return Promise.resolve([]);
        return Promise.resolve({
          ...mockDraftExam,
          timingMode: "timed_window",
          durationMinutes: 45,
        });
      });
      renderPage();
      expect(await screen.findByText("45分钟")).toBeInTheDocument();
      expect(screen.getByText("定时窗口")).toBeInTheDocument();
    });

    it("renders deadline mode without fabricating a duration", async () => {
      getMock.mockImplementation((path: string) => {
        if (path.includes("/enrollments")) return Promise.resolve([]);
        return Promise.resolve({
          ...mockDraftExam,
          timingMode: "deadline",
          durationMinutes: null,
          closeAt: new Date(Date.now() + 86400000).toISOString(),
        });
      });
      renderPage();
      expect(await screen.findByText("截止时间制")).toBeInTheDocument();
      // i18next collapses a null interpolation to a bare “分钟” unit — the
      // fabricated-duration render this regression locks out.
      expect(screen.queryByText("分钟")).not.toBeInTheDocument();
      expect(screen.queryByText("0分钟")).not.toBeInTheDocument();
      // The config row localizes the mode instead of leaking the raw enum.
      expect(screen.getByText("截止时间")).toBeInTheDocument();
      expect(screen.queryByText("deadline")).not.toBeInTheDocument();
    });

    it("renders untimed mode without fabricating duration or closeAt", async () => {
      getMock.mockImplementation((path: string) => {
        if (path.includes("/enrollments")) return Promise.resolve([]);
        return Promise.resolve({
          ...mockDraftExam,
          timingMode: "untimed",
          durationMinutes: null,
          closeAt: null,
        });
      });
      renderPage();
      // Duration card AND the config timingMode row both render 不限时.
      expect(
        (await screen.findAllByText("不限时")).length,
      ).toBeGreaterThanOrEqual(2);
      expect(screen.queryByText("分钟")).not.toBeInTheDocument();
      // formatDateTime(null) renders the 1970 epoch — never reachable.
      expect(screen.queryByText(/1970/)).not.toBeInTheDocument();
      expect(screen.queryByText("untimed")).not.toBeInTheDocument();
    });
  });

  // ADR-030 D6 (#645 C1.3): the exam detail page is the staff entry into the
  // exam-scoped admission console. It is a UX mount only — the console route
  // re-gates on exam.roster.manage and the backend stays authoritative.
  describe("admission console entry", () => {
    it("links roster managers to the exam-scoped admission console", async () => {
      renderPage("Admin");

      const link = await screen.findByRole("link", { name: "准入管理" });
      expect(link).toHaveAttribute("href", "/admin/exams/exam-1/admission");
    });

    it("does not offer the entry without exam.roster.manage", async () => {
      renderPage("Teacher");
      expect(await screen.findByText("期末能力测评")).toBeInTheDocument();

      expect(screen.queryByRole("link", { name: "准入管理" })).toBeNull();
    });
  });
});
