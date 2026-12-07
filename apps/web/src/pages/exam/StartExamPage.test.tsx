import {
  fireEvent,
  render,
  screen,
  waitFor,
  act,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthProvider } from "@/contexts/AuthContext";
import { BrandProvider } from "@/components/layout/BrandProvider";
import { StartExamPage } from "./StartExamPage";
import { ApiError } from "@/lib/api";
import { setBuffer } from "@/lib/logger";
import type { ClientEventBuffer } from "@/lib/clientEventBuffer";
import type { ClientEvent } from "@exam/contracts";
import { permissionsForRole } from "@exam/authz";

const { apiGet, apiPost } = vi.hoisted(() => ({
  apiGet: vi.fn(),
  apiPost: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
  api: {
    get: (...args: unknown[]) => apiGet(...args),
    post: (...args: unknown[]) => apiPost(...args),
  },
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
      this.status = status;
      this.code = code;
      this.details = details;
      this.requestId = requestId;
      this.serverMessage = serverMessage ?? message;
      this.name = "ApiError";
    }
  },
  setNavigate: () => {},
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

function LocationProbe() {
  const location = useLocation();
  return <span data-testid="current-path">{location.pathname}</span>;
}

/** Buffer stand-in recording pushed events so tests can assert what would be persisted. */
class RecordingBuffer {
  readonly events: ClientEvent[] = [];
  push(event: ClientEvent): void {
    this.events.push(event);
  }
  dispose(): void {}
}

function recordingBuffer(): RecordingBuffer {
  const recording = new RecordingBuffer();
  setBuffer(recording as unknown as ClientEventBuffer);
  return recording;
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={["/exam/exam-1/start"]}>
      <AuthProvider
        initialUser={{
          principal: "user",
          id: "c1",
          username: "candidate",
          name: "Candidate",
          role: "Candidate",
          organizationId: "org1",
          capabilities: [...permissionsForRole("Candidate")],
        }}
      >
        <BrandProvider>
          <Routes>
            <Route path="/exam/:examId/start" element={<StartExamPage />} />
            <Route path="/exam/:attemptId/take" element={<LocationProbe />} />
          </Routes>
        </BrandProvider>
      </AuthProvider>
    </MemoryRouter>,
  );
}

afterEach(() => {
  apiGet.mockReset();
  apiPost.mockReset();
  vi.useRealTimers();
});

describe("StartExamPage", () => {
  it("continues an existing in-progress attempt without creating a new one", async () => {
    const user = userEvent.setup();
    apiGet.mockResolvedValueOnce({
      id: "exam-1",
      title: "安全培训考核 A",
      durationMinutes: 60,
      passingScore: 60,
      totalScore: 100,
      questionCount: 10,
      controlFlags: {
        shuffleQuestions: false,
        shuffleOptions: false,
        detectTabSwitch: false,
        disableCopyPaste: false,
        requireQueue: false,
        batchSize: 10,
        batchInterval: 3,
        restrictIp: false,
        requireLockdown: false,
        showResultImmediately: true,
      },
      maxAttempts: 1,
      currentAttempts: 1,
      activeAttemptId: "att-1",
      canStartNewAttempt: false,
      availabilityStatus: "in_progress",
      primaryAction: "resume",
    });

    renderPage();

    expect(await screen.findByText("继续考试")).toBeInTheDocument();
    expect(
      screen.getByText("检测到未完成的考试记录，将继续上次进度。"),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "继续考试" }));

    await waitFor(() => {
      expect(screen.getByTestId("current-path")).toHaveTextContent(
        "/exam/att-1/take",
      );
    });
    expect(apiPost).not.toHaveBeenCalled();
  });

  it("shows a clear max-attempt error state", async () => {
    apiGet.mockResolvedValueOnce({
      id: "exam-1",
      title: "安全培训考核 A",
      durationMinutes: 60,
      passingScore: 60,
      totalScore: 100,
      questionCount: 10,
      controlFlags: {
        shuffleQuestions: false,
        shuffleOptions: false,
        detectTabSwitch: false,
        disableCopyPaste: false,
        requireQueue: false,
        batchSize: 10,
        batchInterval: 3,
        restrictIp: false,
        requireLockdown: false,
        showResultImmediately: true,
      },
      maxAttempts: 1,
      currentAttempts: 1,
      canStartNewAttempt: false,
      blockingReason: "max_attempts_reached",
      availabilityStatus: "max_attempts_exhausted",
      primaryAction: "view_result",
    });

    renderPage();

    expect(
      await screen.findByText("已达到最大考试次数，无法再次开始考试。"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "查看成绩" }),
    ).toBeInTheDocument();
  });

  it("shows already-passed blocking reason", async () => {
    apiGet.mockResolvedValueOnce({
      id: "exam-1",
      title: "安全培训考核 A",
      durationMinutes: 60,
      passingScore: 60,
      totalScore: 100,
      questionCount: 10,
      controlFlags: {
        shuffleQuestions: false,
        shuffleOptions: false,
        detectTabSwitch: false,
        disableCopyPaste: false,
        requireQueue: false,
        batchSize: 10,
        batchInterval: 3,
        restrictIp: false,
        requireLockdown: false,
        showResultImmediately: true,
      },
      maxAttempts: 3,
      currentAttempts: 1,
      canStartNewAttempt: false,
      blockingReason: "already_passed",
      availabilityStatus: "max_attempts_exhausted",
      primaryAction: "view_result",
    });

    renderPage();

    expect(
      await screen.findByText("已达到最大考试次数，无法再次开始考试。"),
    ).toBeInTheDocument();
  });

  it("starts a new attempt when canStartNewAttempt is true", async () => {
    const user = userEvent.setup();
    apiGet.mockResolvedValueOnce({
      id: "exam-1",
      title: "Open Exam",
      durationMinutes: 30,
      passingScore: 50,
      totalScore: 100,
      questionCount: 5,
      controlFlags: {
        shuffleQuestions: false,
        shuffleOptions: false,
        detectTabSwitch: false,
        disableCopyPaste: false,
        requireQueue: false,
        batchSize: 10,
        batchInterval: 3,
        restrictIp: false,
        requireLockdown: false,
        showResultImmediately: true,
      },
      maxAttempts: 2,
      currentAttempts: 0,
      canStartNewAttempt: true,
      availabilityStatus: "available",
      primaryAction: "start",
    });
    apiPost.mockResolvedValueOnce({
      id: "new-att",
      status: "in_progress",
      examId: "exam-1",
    });

    renderPage();

    expect(await screen.findByText("Open Exam")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "开始考试" }));

    await waitFor(() => {
      expect(apiPost).toHaveBeenCalledWith("/api/attempts/exam-1/start");
    });
  });

  it("shows exam info card", async () => {
    apiGet.mockResolvedValueOnce({
      id: "exam-1",
      title: "Math Exam",
      durationMinutes: 90,
      passingScore: 60,
      totalScore: 100,
      questionCount: 20,
      controlFlags: {
        shuffleQuestions: false,
        shuffleOptions: false,
        detectTabSwitch: false,
        disableCopyPaste: false,
        requireQueue: false,
        batchSize: 10,
        batchInterval: 3,
        restrictIp: false,
        requireLockdown: false,
        showResultImmediately: true,
      },
      maxAttempts: 1,
      currentAttempts: 0,
      canStartNewAttempt: true,
      availabilityStatus: "available",
      primaryAction: "start",
    });

    renderPage();

    expect(await screen.findByText("Math Exam")).toBeInTheDocument();
    expect(screen.getByText("90分钟")).toBeInTheDocument();
    expect(screen.getByText("20题")).toBeInTheDocument();
    // R0-F5: unified passing-requirement vocabulary with explicit unit,
    // the same fact the list and result pages state.
    expect(screen.getByText("及格要求")).toBeInTheDocument();
    expect(screen.getByText("60 / 100 分")).toBeInTheDocument();
  });

  it("never renders tab-switch/copy-paste enforcement warnings, even for a historical row with the flags true (#516)", async () => {
    // Historical rows may still carry detectTabSwitch/disableCopyPaste=true
    // (readable, but no longer activatable and never server-enforced). The
    // start page must not present them as real enforcement.
    apiGet.mockResolvedValueOnce({
      id: "exam-1",
      title: "Legacy Flag Exam",
      durationMinutes: 60,
      passingScore: 60,
      totalScore: 100,
      questionCount: 10,
      controlFlags: {
        shuffleQuestions: false,
        shuffleOptions: false,
        detectTabSwitch: true,
        disableCopyPaste: true,
        requireQueue: false,
        batchSize: 10,
        batchInterval: 3,
        restrictIp: true,
        requireLockdown: true,
        showResultImmediately: true,
      },
      maxAttempts: 1,
      currentAttempts: 0,
      canStartNewAttempt: true,
      availabilityStatus: "available",
      primaryAction: "start",
    });

    renderPage();

    expect(await screen.findByText("Legacy Flag Exam")).toBeInTheDocument();
    expect(screen.queryByText(/检测切屏/)).not.toBeInTheDocument();
    expect(screen.queryByText(/禁止复制粘贴/)).not.toBeInTheDocument();
  });

  it("shows error state on load failure", async () => {
    apiGet.mockRejectedValueOnce(new Error("Network error"));

    renderPage();

    expect(await screen.findByText("加载考试信息失败")).toBeInTheDocument();
  });

  it("reports exam_detail_load_failed with the ApiError code on load failure", async () => {
    const recording = recordingBuffer();
    apiGet.mockRejectedValueOnce(new ApiError(404, "nope", "EXAM_NOT_FOUND"));

    renderPage();
    expect(await screen.findByText("加载考试信息失败")).toBeInTheDocument();

    const telemetry = recording.events.filter(
      (e) =>
        e.kind === "exam_telemetry" && e.name === "exam_detail_load_failed",
    );
    expect(telemetry).toHaveLength(1);
    expect(telemetry[0]!.level).toBe("warn");
    expect(telemetry[0]!.examId).toBe("exam-1");
    expect(telemetry[0]!.metadata).toEqual({ errorCode: "EXAM_NOT_FOUND" });
    // Dual-emit: the warn level also lands in the generic log channel.
    expect(
      recording.events.some(
        (e) => e.kind === "log" && e.name === "exam_detail_load_failed",
      ),
    ).toBe(true);
    setBuffer(null);
  });

  it("reports exam_detail_load_failed with UNKNOWN for non-ApiError failures", async () => {
    const recording = recordingBuffer();
    apiGet.mockRejectedValueOnce(new Error("Network error"));

    renderPage();
    expect(await screen.findByText("加载考试信息失败")).toBeInTheDocument();

    const telemetry = recording.events.filter(
      (e) =>
        e.kind === "exam_telemetry" && e.name === "exam_detail_load_failed",
    );
    expect(telemetry).toHaveLength(1);
    expect(telemetry[0]!.metadata).toEqual({ errorCode: "UNKNOWN" });
    // Raw exception text must not leak into the persisted metadata.
    expect(JSON.stringify(telemetry[0])).not.toContain("Network error");
    setBuffer(null);
  });

  it("shows max-attempt message from error code not message text", async () => {
    const user = userEvent.setup();
    apiGet.mockResolvedValueOnce({
      id: "exam-1",
      title: "Test",
      durationMinutes: 30,
      passingScore: 50,
      totalScore: 100,
      questionCount: 5,
      controlFlags: {
        shuffleQuestions: false,
        shuffleOptions: false,
        detectTabSwitch: false,
        disableCopyPaste: false,
        requireQueue: false,
        batchSize: 10,
        batchInterval: 3,
        restrictIp: false,
        requireLockdown: false,
        showResultImmediately: true,
      },
      maxAttempts: 1,
      currentAttempts: 0,
      canStartNewAttempt: true,
      availabilityStatus: "available",
      primaryAction: "start",
    });
    apiPost.mockRejectedValueOnce(
      new ApiError(409, "已达最大考试次数", "MAX_ATTEMPTS_REACHED"),
    );

    renderPage();
    await screen.findByText("Test");
    await user.click(screen.getByRole("button", { name: "开始考试" }));

    await waitFor(() => {
      expect(
        screen.getByText("已达到最大考试次数，无法再次开始考试。"),
      ).toBeInTheDocument();
    });
  });

  it("shows already-passed message from error code", async () => {
    const user = userEvent.setup();
    apiGet.mockResolvedValueOnce({
      id: "exam-1",
      title: "Test",
      durationMinutes: 30,
      passingScore: 50,
      totalScore: 100,
      questionCount: 5,
      controlFlags: {
        shuffleQuestions: false,
        shuffleOptions: false,
        detectTabSwitch: false,
        disableCopyPaste: false,
        requireQueue: false,
        batchSize: 10,
        batchInterval: 3,
        restrictIp: false,
        requireLockdown: false,
        showResultImmediately: true,
      },
      maxAttempts: 3,
      currentAttempts: 1,
      canStartNewAttempt: true,
      availabilityStatus: "available",
      primaryAction: "start",
    });
    apiPost.mockRejectedValueOnce(
      new ApiError(409, "已通过考试", "EXAM_ALREADY_PASSED"),
    );

    renderPage();
    await screen.findByText("Test");
    await user.click(screen.getByRole("button", { name: "再次考试" }));

    await waitFor(() => {
      expect(
        screen.getByText("本场考试已通过，无需再次参加。"),
      ).toBeInTheDocument();
    });
  });

  it("shows not-open message from error code", async () => {
    const user = userEvent.setup();
    apiGet.mockResolvedValueOnce({
      id: "exam-1",
      title: "Test",
      durationMinutes: 30,
      passingScore: 50,
      totalScore: 100,
      questionCount: 5,
      controlFlags: {
        shuffleQuestions: false,
        shuffleOptions: false,
        detectTabSwitch: false,
        disableCopyPaste: false,
        requireQueue: false,
        batchSize: 10,
        batchInterval: 3,
        restrictIp: false,
        requireLockdown: false,
        showResultImmediately: true,
      },
      maxAttempts: 3,
      currentAttempts: 0,
      canStartNewAttempt: true,
      availabilityStatus: "available",
      primaryAction: "start",
    });
    apiPost.mockRejectedValueOnce(
      new ApiError(409, "考试尚未开放", "EXAM_NOT_OPEN"),
    );

    renderPage();
    await screen.findByText("Test");
    await user.click(screen.getByRole("button", { name: "开始考试" }));

    await waitFor(() => {
      expect(screen.getByText("考试当前不在开放时间内。")).toBeInTheDocument();
    });
  });

  it("preserves server message for deferred queue error without rendering queue UI", async () => {
    const user = userEvent.setup();
    apiGet.mockResolvedValueOnce({
      id: "exam-1",
      title: "Test",
      durationMinutes: 30,
      passingScore: 50,
      totalScore: 100,
      questionCount: 5,
      controlFlags: {
        shuffleQuestions: false,
        shuffleOptions: false,
        detectTabSwitch: false,
        disableCopyPaste: false,
        requireQueue: false,
        batchSize: 10,
        batchInterval: 3,
        restrictIp: false,
        requireLockdown: false,
        showResultImmediately: true,
      },
      maxAttempts: 3,
      currentAttempts: 0,
      canStartNewAttempt: true,
      availabilityStatus: "available",
      primaryAction: "start",
    });
    apiPost.mockRejectedValueOnce(
      new ApiError(409, "请等待队列准入", "QUEUE_WAIT_REQUIRED"),
    );

    renderPage();
    await screen.findByText("Test");
    await user.click(screen.getByRole("button", { name: "开始考试" }));

    await waitFor(() => {
      expect(screen.getByText("请等待队列准入")).toBeInTheDocument();
    });
    expect(screen.queryByText("正在排队")).not.toBeInTheDocument();
  });

  it("polls the admission queue until ready, then starts and navigates (requireQueue)", async () => {
    vi.useFakeTimers();
    const controlFlags = {
      shuffleQuestions: false,
      shuffleOptions: false,
      detectTabSwitch: false,
      disableCopyPaste: false,
      requireQueue: true,
      batchSize: 1,
      batchInterval: 30,
      restrictIp: false,
      requireLockdown: false,
      showResultImmediately: true,
    };
    apiGet.mockResolvedValueOnce({
      id: "exam-1",
      title: "Test",
      durationMinutes: 30,
      passingScore: 50,
      totalScore: 100,
      questionCount: 5,
      controlFlags,
      maxAttempts: 3,
      currentAttempts: 0,
      canStartNewAttempt: true,
      availabilityStatus: "available",
      primaryAction: "start",
    });
    apiPost
      .mockResolvedValueOnce({
        examId: "exam-1",
        status: "waiting",
        position: 1,
        waitCount: 1,
        estimatedWaitSeconds: 30,
      })
      .mockResolvedValueOnce({
        examId: "exam-1",
        status: "ready",
        position: 1,
        waitCount: 0,
        estimatedWaitSeconds: 0,
      })
      .mockResolvedValueOnce({ id: "attempt-9" });

    renderPage();
    await act(async () => {});
    expect(screen.getByText("Test")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "开始考试" }));
    await act(async () => {});

    // While waiting: the queue panel renders and no start POST is sent yet.
    expect(screen.getByTestId("exam-queue-panel")).toBeInTheDocument();
    expect(apiPost.mock.calls.map((call) => call[0])).toEqual([
      "/api/attempts/exam-1/queue",
    ]);

    // The next poll fires after the poll delay; this one observes admission,
    // so the page starts the attempt and navigates on its own.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });

    expect(screen.getByTestId("current-path")).toHaveTextContent(
      "/exam/attempt-9/take",
    );
    expect(apiPost.mock.calls.map((call) => call[0])).toEqual([
      "/api/attempts/exam-1/queue",
      "/api/attempts/exam-1/queue",
      "/api/attempts/exam-1/start",
    ]);
  });

  it("shows bestScore when available", async () => {
    apiGet.mockResolvedValueOnce({
      id: "exam-1",
      title: "Scored Exam",
      durationMinutes: 60,
      passingScore: 60,
      totalScore: 100,
      questionCount: 10,
      controlFlags: {
        shuffleQuestions: false,
        shuffleOptions: false,
        detectTabSwitch: false,
        disableCopyPaste: false,
        requireQueue: false,
        batchSize: 10,
        batchInterval: 3,
        restrictIp: false,
        requireLockdown: false,
        showResultImmediately: true,
      },
      maxAttempts: 3,
      currentAttempts: 1,
      bestScore: 85,
      bestScorePercent: 85,
      availabilityStatus: "graded",
      primaryAction: "start",
    });

    renderPage();

    expect(await screen.findByText("Scored Exam")).toBeInTheDocument();
    expect(screen.getByText("最高成绩: 85/100")).toBeInTheDocument();
    expect(screen.getByText("(85%)")).toBeInTheDocument();
  });

  it("shows attemptsUsed/maxAttempts", async () => {
    apiGet.mockResolvedValueOnce({
      id: "exam-1",
      title: "Count Exam",
      durationMinutes: 60,
      passingScore: 60,
      totalScore: 100,
      questionCount: 10,
      controlFlags: {
        shuffleQuestions: false,
        shuffleOptions: false,
        detectTabSwitch: false,
        disableCopyPaste: false,
        requireQueue: false,
        batchSize: 10,
        batchInterval: 3,
        restrictIp: false,
        requireLockdown: false,
        showResultImmediately: true,
      },
      maxAttempts: 5,
      currentAttempts: 2,
      retakePolicy: "max_attempts",
      availabilityStatus: "available",
      primaryAction: "start",
    });

    renderPage();

    expect(await screen.findByText("已考 2/5 次")).toBeInTheDocument();
  });

  it("shows 不限次数 for unlimited retake policy instead of the authored maxAttempts number (R1-F6)", async () => {
    apiGet.mockResolvedValueOnce({
      id: "exam-1",
      title: "Unlimited Exam",
      durationMinutes: 60,
      passingScore: 60,
      totalScore: 100,
      questionCount: 10,
      controlFlags: {
        shuffleQuestions: false,
        shuffleOptions: false,
        detectTabSwitch: false,
        disableCopyPaste: false,
        requireQueue: false,
        batchSize: 10,
        batchInterval: 3,
        restrictIp: false,
        requireLockdown: false,
        showResultImmediately: true,
      },
      // Authored sentinel-like number: only meaningful under max_attempts.
      maxAttempts: 99,
      currentAttempts: 1,
      retakePolicy: "unlimited",
      availabilityStatus: "available",
      primaryAction: "start",
    });

    renderPage();

    expect(await screen.findByText("Unlimited Exam")).toBeInTheDocument();
    expect(screen.getByText("不限次数")).toBeInTheDocument();
    expect(screen.queryByText(/99/)).not.toBeInTheDocument();
  });

  it("shows view_result action for exhausted attempts", async () => {
    apiGet.mockResolvedValueOnce({
      id: "exam-1",
      title: "Exhausted Exam",
      durationMinutes: 60,
      passingScore: 60,
      totalScore: 100,
      questionCount: 10,
      controlFlags: {
        shuffleQuestions: false,
        shuffleOptions: false,
        detectTabSwitch: false,
        disableCopyPaste: false,
        requireQueue: false,
        batchSize: 10,
        batchInterval: 3,
        restrictIp: false,
        requireLockdown: false,
        showResultImmediately: true,
      },
      maxAttempts: 1,
      currentAttempts: 1,
      canStartNewAttempt: false,
      blockingReason: "max_attempts_reached",
      availabilityStatus: "max_attempts_exhausted",
      primaryAction: "view_result",
    });

    renderPage();

    expect(await screen.findByText("Exhausted Exam")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "查看成绩" })).toBeVisible();
    expect(
      screen.queryByRole("button", { name: /开始考试|再次考试/ }),
    ).not.toBeInTheDocument();
  });
});

describe("StartExamPage timing modes (A2 corrective)", () => {
  function makeDetail(overrides: {
    title: string;
    timingMode: "timed_window" | "deadline" | "untimed";
    durationMinutes: number | null;
  }) {
    return {
      id: "exam-1",
      title: overrides.title,
      durationMinutes: overrides.durationMinutes,
      timingMode: overrides.timingMode,
      passingScore: 60,
      totalScore: 100,
      questionCount: 10,
      controlFlags: {
        shuffleQuestions: false,
        shuffleOptions: false,
        detectTabSwitch: false,
        disableCopyPaste: false,
        requireQueue: false,
        batchSize: 10,
        batchInterval: 3,
        restrictIp: false,
        requireLockdown: false,
        showResultImmediately: true,
      },
      maxAttempts: 3,
      currentAttempts: 0,
      canStartNewAttempt: true,
      availabilityStatus: "available" as const,
      primaryAction: "start" as const,
    };
  }

  it("timed_window shows the personal duration", async () => {
    apiGet.mockResolvedValueOnce(
      makeDetail({
        title: "Timed Exam",
        timingMode: "timed_window",
        durationMinutes: 45,
      }),
    );

    renderPage();

    expect(await screen.findByText("Timed Exam")).toBeInTheDocument();
    expect(screen.getByText("45分钟")).toBeInTheDocument();
  });

  it("deadline shows deadline-mode info and never a fabricated duration", async () => {
    apiGet.mockResolvedValueOnce(
      makeDetail({
        title: "Deadline Exam",
        timingMode: "deadline",
        durationMinutes: null,
      }),
    );

    renderPage();

    expect(await screen.findByText("Deadline Exam")).toBeInTheDocument();
    expect(screen.getByText("截止时间制")).toBeInTheDocument();
    expect(
      screen.queryByText(/null分钟|0分钟|undefined/),
    ).not.toBeInTheDocument();
  });

  it("untimed shows 不限时 and never a fabricated duration", async () => {
    apiGet.mockResolvedValueOnce(
      makeDetail({
        title: "Untimed Exam",
        timingMode: "untimed",
        durationMinutes: null,
      }),
    );

    renderPage();

    expect(await screen.findByText("Untimed Exam")).toBeInTheDocument();
    expect(screen.getByText("不限时")).toBeInTheDocument();
    expect(
      screen.queryByText(/null分钟|0分钟|undefined/),
    ).not.toBeInTheDocument();
  });
});
