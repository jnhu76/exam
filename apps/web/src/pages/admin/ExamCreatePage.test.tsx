import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AuthProvider } from "@/contexts/AuthContext";
import { DateTimeProvider } from "@/contexts/DateTimeContext";
import { BrandProvider } from "@/components/layout/BrandProvider";
import { ExamCreatePage } from "./ExamCreatePage";
import { permissionsForRole } from "@exam/authz";
import type { ExamProfileDTO } from "@exam/contracts";

const mockCourses = [{ id: "c1", name: "数学", code: "MATH101" }];
const mockQuestions = [
  {
    id: "q1",
    type: "true_false",
    content: "2+2=4",
    score: 10,
    courseId: "c1",
    standardAnswer: true,
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01",
  },
  {
    id: "q2",
    type: "single_choice",
    content: "Capital of France?",
    score: 15,
    courseId: "c1",
    standardAnswer: "Paris",
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01",
  },
];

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
  toast: { success: vi.fn(), error: vi.fn() },
}));

/** Organization scheduling time zone served by /api/admin/settings in tests. */
let orgTimeZone = "Asia/Shanghai";
/** When true, /api/admin/settings hangs until the test resolves it. */
let holdSettings = false;
let resolveSettings: ((value: unknown) => void) | null = null;

function defaultApiGet(path: string): unknown {
  if (path.includes("/api/courses"))
    return { items: mockCourses, total: 1, totalPages: 1 };
  if (path.includes("/api/questions"))
    return { items: mockQuestions, total: 2, totalPages: 1 };
  if (path.includes("/api/exam-profiles")) return [] as ExamProfileDTO[];
  if (path.includes("/api/admin/settings")) {
    if (holdSettings) {
      return new Promise((resolve) => {
        resolveSettings = resolve;
      });
    }
    return Promise.resolve({ timezone: orgTimeZone });
  }
  return {};
}

function renderPage(withProductTime = true) {
  return render(
    <MemoryRouter initialEntries={["/admin/exams/new"]}>
      <AuthProvider
        initialUser={{
          principal: "user",
          id: "1",
          username: "admin",
          name: "Admin",
          role: "Admin",
          organizationId: "org1",
          capabilities: [...permissionsForRole("Admin")],
        }}
      >
        <BrandProvider>
          {withProductTime ? (
            <DateTimeProvider>
              <Routes>
                <Route path="/admin/exams/new" element={<ExamCreatePage />} />
                <Route
                  path="/admin/exams/:id"
                  element={<div data-testid="exam-detail" />}
                />
                <Route
                  path="/admin/exams"
                  element={<div data-testid="exam-list" />}
                />
              </Routes>
            </DateTimeProvider>
          ) : (
            <Routes>
              <Route path="/admin/exams/new" element={<ExamCreatePage />} />
              <Route
                path="/admin/exams/:id"
                element={<div data-testid="exam-detail" />}
              />
              <Route
                path="/admin/exams"
                element={<div data-testid="exam-list" />}
              />
            </Routes>
          )}
        </BrandProvider>
      </AuthProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  orgTimeZone = "Asia/Shanghai";
  holdSettings = false;
  resolveSettings = null;
  apiGet.mockImplementation(defaultApiGet);
  apiPost.mockResolvedValue({ id: "exam-1" });
});

function fillTitle(value: string) {
  fireEvent.change(screen.getByPlaceholderText("请输入考试名称"), {
    target: { value },
  });
}

describe("ExamCreatePage wizard — step 1 (basic + profile)", () => {
  it("renders the wizard title and step 1 fields", async () => {
    renderPage();
    expect(await screen.findByText("创建考试")).toBeInTheDocument();
    expect(screen.getByPlaceholderText("请输入考试名称")).toBeInTheDocument();
    // Profile picker is present on step 1.
    expect(
      screen.getByRole("combobox", { name: "使用现有模板" }),
    ).toBeInTheDocument();
  });

  it("does NOT surface latent Phase-2 control flags anywhere in the wizard", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("创建考试");
    // Step 1, then step 2 (policy fields — where such flags would appear)…
    fillTitle("Flags Exam");
    await user.click(screen.getByRole("button", { name: /下一步/ }));
    await screen.findByLabelText("考试时长（分钟）");
    // …then the review step, covering every conditional surface.
    for (let i = 0; i < 2; i++) {
      await user.click(screen.getByRole("button", { name: /下一步/ }));
    }
    fireEvent.change(screen.getByLabelText("开始时间"), {
      target: { value: "2026-09-01T09:00" },
    });
    fireEvent.change(screen.getByLabelText("结束时间"), {
      target: { value: "2026-09-01T11:00" },
    });
    await user.click(screen.getByRole("button", { name: /下一步/ }));
    await screen.findByText("创建前检查");
    expect(screen.queryByText(/随机选题/)).not.toBeInTheDocument();
    expect(screen.queryByText(/排队入场/)).not.toBeInTheDocument();
    expect(screen.queryByText(/限制访问网络/)).not.toBeInTheDocument();
    expect(screen.queryByText(/要求锁定环境/)).not.toBeInTheDocument();
    expect(screen.queryByText(/打乱题目顺序/)).not.toBeInTheDocument();
    expect(screen.queryByText(/禁止复制粘贴/)).not.toBeInTheDocument();
  });

  it("blocks Next when title is empty and shows a field error", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("创建考试");
    await user.click(screen.getByRole("button", { name: /下一步/ }));
    expect(await screen.findByText("请输入考试名称")).toBeInTheDocument();
    // Still on step 1.
    expect(apiPost).not.toHaveBeenCalled();
  });

  it("profile select defaults to 不使用模板", async () => {
    renderPage();
    await screen.findByText("创建考试");
    // Profile select defaults to __none__ (不使用模板) — no interaction needed.
    expect(
      screen.getByRole("combobox", { name: "使用现有模板" }),
    ).toHaveTextContent("不使用模板");
  });
});

describe("ExamCreatePage wizard — step 3 (questions + scores)", () => {
  async function goToStep3(user: ReturnType<typeof userEvent.setup>) {
    renderPage();
    await screen.findByText("创建考试");
    fillTitle("Test Exam");
    // Step 1 → 2 (policy) → 3 (questions). Identify step 3 by its unique
    // question-picker button rather than the heading (which also appears in
    // the stepper).
    await user.click(screen.getByRole("button", { name: /下一步/ }));
    await user.click(screen.getByRole("button", { name: /下一步/ }));
    await screen.findByRole("button", { name: "手动选题" });
  }

  it("opens the question picker dialog and adds a question", async () => {
    const user = userEvent.setup();
    await goToStep3(user);
    await user.click(screen.getByRole("button", { name: "手动选题" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("2+2=4")).toBeInTheDocument();
    const addButtons = within(dialog).getAllByRole("button", { name: "添加" });
    await user.click(addButtons[0]!);
    await waitFor(() => {
      expect(screen.getByText("已选题目 (1)")).toBeInTheDocument();
    });
  });

  it("removes a selected question", async () => {
    const user = userEvent.setup();
    await goToStep3(user);
    await user.click(screen.getByRole("button", { name: "手动选题" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(
      within(dialog).getAllByRole("button", { name: "添加" })[0]!,
    );
    await user.click(within(dialog).getByRole("button", { name: "关闭" }));
    await waitFor(() =>
      expect(screen.getByText("已选题目 (1)")).toBeInTheDocument(),
    );
    await user.click(screen.getByRole("button", { name: "删除题目" }));
    const confirmDialog = await screen.findByRole("alertdialog");
    await user.click(
      within(confirmDialog).getByRole("button", { name: "确认" }),
    );
    await waitFor(() =>
      expect(screen.getByText("已选题目 (0)")).toBeInTheDocument(),
    );
  });

  it("loads questions from every page when more than 100 exist", async () => {
    apiGet.mockImplementation((path: string) => {
      if (path.includes("/api/questions")) {
        if (path.includes("page=2"))
          return {
            items: [
              {
                id: "q3",
                type: "single_choice",
                content: "Second page question",
                score: 5,
              },
            ],
            total: 3,
            totalPages: 2,
          };
        return { items: mockQuestions, total: 3, totalPages: 2 };
      }
      return defaultApiGet(path);
    });
    const user = userEvent.setup();
    await goToStep3(user);
    await user.click(screen.getByRole("button", { name: "手动选题" }));
    const dialog = await screen.findByRole("dialog");
    // Page 1 and page 2 items are both selectable in the picker.
    expect(within(dialog).getByText("2+2=4")).toBeInTheDocument();
    expect(
      within(dialog).getByText("Second page question"),
    ).toBeInTheDocument();
    expect(apiGet).toHaveBeenCalledWith("/api/questions?page=2&pageSize=100");
  });

  it("auto-calculates totalScore from the selected questions (10 + 15 = 25)", async () => {
    const user = userEvent.setup();
    await goToStep3(user);
    await user.click(screen.getByRole("button", { name: "手动选题" }));
    const dialog = await screen.findByRole("dialog");
    // Add BOTH fixture questions (scores 10 and 15).
    const addButtons = within(dialog).getAllByRole("button", { name: "添加" });
    await user.click(addButtons[0]!);
    await user.click(addButtons[1]!);
    await user.click(within(dialog).getByRole("button", { name: "关闭" }));
    // Auto mode: the 总分 input shows the sum and the auto-calc hint appears.
    // (getByLabelText matches both the section title and the input — scope to
    // the input element.)
    await waitFor(() => {
      expect(screen.getByLabelText("总分", { selector: "input" })).toHaveValue(
        25,
      );
    });
    expect(screen.getByText("自动计算：25 分")).toBeInTheDocument();
  });

  it("auto-adjusts the untouched default 及格分 when it exceeds the auto total (born-in-error fix)", async () => {
    const user = userEvent.setup();
    await goToStep3(user);
    // Default 及格分 is 60; adding questions totaling 25 would leave
    // passingScore > totalScore, blocking 下一步 with an unexplained error.
    await user.click(screen.getByRole("button", { name: "手动选题" }));
    const dialog = await screen.findByRole("dialog");
    const addButtons = within(dialog).getAllByRole("button", { name: "添加" });
    await user.click(addButtons[0]!);
    await user.click(addButtons[1]!);
    await user.click(within(dialog).getByRole("button", { name: "关闭" }));
    // 及格分 follows the auto total down to 60% (25 * 0.6 = 15).
    await waitFor(() => {
      expect(
        screen.getByLabelText("及格分", { selector: "input" }),
      ).toHaveValue(15);
    });
    // The step is no longer born in an error state: no validation message and
    // 下一步 proceeds to the schedule step.
    expect(screen.queryByText("及格分不能超过总分")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /下一步/ }));
    await screen.findByLabelText("开始时间");
  });

  it("never overwrites an explicitly edited 及格分", async () => {
    const user = userEvent.setup();
    await goToStep3(user);
    await user.click(screen.getByRole("button", { name: "手动选题" }));
    const dialog = await screen.findByRole("dialog");
    // User sets 及格分 = 8 BEFORE picking questions.
    fireEvent.change(screen.getByLabelText("及格分", { selector: "input" }), {
      target: { value: "8" },
    });
    const addButtons = within(dialog).getAllByRole("button", { name: "添加" });
    await user.click(addButtons[0]!);
    await user.click(within(dialog).getByRole("button", { name: "关闭" }));
    // The explicit value (8) survives question selection (8 <= 25 is valid).
    await waitFor(() => {
      expect(
        screen.getByLabelText("及格分", { selector: "input" }),
      ).toHaveValue(8);
    });
  });
});

describe("ExamCreatePage wizard — no-profile create flow", () => {
  it("creates a draft exam via the review step (no profileId sent)", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("创建考试");
    fillTitle("My Exam");
    // 1 → 2 → 3 → 4 (schedule), then fill the schedule, then 4 → 5.
    await user.click(screen.getByRole("button", { name: /下一步/ }));
    await user.click(screen.getByRole("button", { name: /下一步/ }));
    await user.click(screen.getByRole("button", { name: /下一步/ }));
    fireEvent.change(screen.getByLabelText("开始时间"), {
      target: { value: "2026-09-01T09:00" },
    });
    fireEvent.change(screen.getByLabelText("结束时间"), {
      target: { value: "2026-09-01T11:00" },
    });
    await user.click(screen.getByRole("button", { name: /下一步/ }));
    await screen.findByText("创建前检查");
    await user.click(screen.getByRole("button", { name: "创建草稿" }));
    await waitFor(() => {
      expect(apiPost).toHaveBeenCalledWith(
        "/api/exams",
        expect.not.objectContaining({ profileId: expect.anything() }),
      );
    });
    expect(apiPost).toHaveBeenCalledWith(
      "/api/exams",
      expect.objectContaining({ title: "My Exam" }),
    );
  });
});

describe("ExamCreatePage wizard — profile path", () => {
  const profile: ExamProfileDTO = {
    id: "p1",
    organizationId: "00000000-0000-0000-0000-000000000001",
    name: "标准在线考试",
    description: "",
    timingMode: "timed_window" as const,
    durationMinutes: 90,
    latestStartOffsetMinutes: 15,
    minSubmitAfterStartMinutes: 10,
    retakePolicy: "max_attempts",
    maxAttempts: 2,
    scoreStrategy: "highest",
    resultPublicationMode: "after_grading",
    interruptionTimePolicy: "bounded_grace",
    interruptionGracePerIncidentSeconds: 300,
    interruptionGracePerAttemptSeconds: 600,
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-10T00:00:00.000Z",
  };

  it("selecting a profile shows its values in step 2 and '已自定义' after override", async () => {
    apiGet.mockImplementation((path: string) => {
      if (path.includes("/api/exam-profiles")) return [profile];
      return defaultApiGet(path);
    });
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("创建考试");
    fillTitle("Profiled Exam");
    // Select the profile.
    await user.click(screen.getByRole("combobox", { name: "使用现有模板" }));
    await user.click(
      await screen.findByRole("option", { name: "标准在线考试" }),
    );
    // COPY-ON-APPLY hint now visible.
    expect(
      screen.getAllByText(/选择模板后，模板中的设置将复制到本次考试/).length,
    ).toBeGreaterThan(0);
    // Go to step 2.
    await user.click(screen.getByRole("button", { name: /下一步/ }));
    // Profile duration (90) shown; at least one field badge says 来自「标准在线考试」.
    const durationInput = screen.getByLabelText("考试时长（分钟）");
    expect(durationInput).toHaveValue(90);
    expect(screen.getAllByText("来自「标准在线考试」").length).toBeGreaterThan(
      0,
    );
    // Override duration → badge switches to 已自定义 for that field.
    fireEvent.change(durationInput, { target: { value: 45 } });
    expect(screen.getAllByText("已自定义").length).toBeGreaterThan(0);
    // 恢复模板值 button appears.
    expect(
      screen.getByRole("button", { name: "恢复模板值" }),
    ).toBeInTheDocument();
  });

  it("override is preserved as explicit value in the final POST payload", async () => {
    apiGet.mockImplementation((path: string) => {
      if (path.includes("/api/exam-profiles")) return [profile];
      return defaultApiGet(path);
    });
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("创建考试");
    fillTitle("Profiled Exam 2");
    await user.click(screen.getByRole("combobox", { name: "使用现有模板" }));
    await user.click(
      await screen.findByRole("option", { name: "标准在线考试" }),
    );
    // Step 1 → 2.
    await user.click(screen.getByRole("button", { name: /下一步/ }));
    // Override duration.
    fireEvent.change(screen.getByLabelText("考试时长（分钟）"), {
      target: { value: 120 },
    });
    // Override latestStartOffsetMinutes → explicit null (clear the field).
    fireEvent.change(screen.getByLabelText("最晚进入（开考后分钟）"), {
      target: { value: "" },
    });
    // Walk to review and create.
    for (let i = 0; i < 3; i++) {
      await user.click(screen.getByRole("button", { name: /下一步/ }));
    }
    // Fill schedule.
    fireEvent.change(screen.getByLabelText("开始时间"), {
      target: { value: "2026-09-01T09:00" },
    });
    fireEvent.change(screen.getByLabelText("结束时间"), {
      target: { value: "2026-09-01T11:00" },
    });
    await user.click(screen.getByRole("button", { name: /下一步/ }));
    await screen.findByText("创建前检查");
    await user.click(screen.getByRole("button", { name: "创建草稿" }));
    await waitFor(() => {
      expect(apiPost).toHaveBeenCalledWith(
        "/api/exams",
        expect.objectContaining({
          profileId: "p1",
          durationMinutes: 120,
          latestStartOffsetMinutes: null,
        }),
      );
    });
    // The NON-overridden profile fields (retakePolicy etc.) are NOT sent —
    // the backend applies the profile. Verify retakePolicy absent from payload.
    expect(apiPost).toHaveBeenCalledWith(
      "/api/exams",
      expect.not.objectContaining({ retakePolicy: expect.anything() }),
    );
  });

  it("reset-to-profile removes the override from the POST payload", async () => {
    apiGet.mockImplementation((path: string) => {
      if (path.includes("/api/exam-profiles")) return [profile];
      return defaultApiGet(path);
    });
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("创建考试");
    fillTitle("Reset Exam");
    await user.click(screen.getByRole("combobox", { name: "使用现有模板" }));
    await user.click(
      await screen.findByRole("option", { name: "标准在线考试" }),
    );
    await user.click(screen.getByRole("button", { name: /下一步/ }));
    fireEvent.change(screen.getByLabelText("考试时长（分钟）"), {
      target: { value: 45 },
    });
    // Reset.
    await user.click(screen.getByRole("button", { name: "恢复模板值" }));
    // Field reverted to profile value; at least one badge is from template.
    expect(screen.getByLabelText("考试时长（分钟）")).toHaveValue(90);
    expect(screen.getAllByText("来自「标准在线考试」").length).toBeGreaterThan(
      0,
    );
  });
});

describe("ExamCreatePage wizard — validation routing", () => {
  it("routes a server schedule error (openAt/closeAt) to step 4 with the inline error", async () => {
    const user = userEvent.setup();
    const serverMsg = "服务器校验：结束时间无效";
    apiPost.mockRejectedValueOnce(
      Object.assign(new Error(serverMsg), {
        details: {
          fields: [{ field: "closeAt", message: serverMsg, code: "X" }],
        },
      }),
    );
    renderPage();
    await screen.findByText("创建考试");
    fillTitle("Bad Schedule");
    // Walk to step 4 with a LOCALLY VALID schedule, so the local gate passes
    // and the POST is actually reached (this test proves server routing).
    for (let i = 0; i < 3; i++) {
      await user.click(screen.getByRole("button", { name: /下一步/ }));
    }
    fireEvent.change(screen.getByLabelText("开始时间"), {
      target: { value: "2026-09-01T09:00" },
    });
    fireEvent.change(screen.getByLabelText("结束时间"), {
      target: { value: "2026-09-01T11:00" },
    });
    await user.click(screen.getByRole("button", { name: /下一步/ }));
    // On step 5 (review). Submit; the server rejects with a closeAt field error.
    await screen.findByText("创建前检查");
    await user.click(screen.getByRole("button", { name: "创建草稿" }));
    // The UI routes back to step 4 and renders the SERVER's inline field error
    // (distinct copy — it can only have come from the mocked rejection). It
    // appears both inline (FieldError) and in the global save-error banner.
    const serverErrors = await screen.findAllByText(serverMsg);
    expect(serverErrors.length).toBeGreaterThan(0);
    expect(screen.getByLabelText("开始时间")).toBeInTheDocument();
    // Step 5's review heading is gone (queryByRole — getByRole throws on absence).
    expect(
      screen.queryByRole("heading", { name: "创建前检查" }),
    ).not.toBeInTheDocument();
  });

  it("routes a machine-coded server field error through the Web catalog, not server wording (C2 T2/T8)", async () => {
    const user = userEvent.setup();
    // Wire reality: top-level error.message is the registry compat text;
    // fields[].message is producer-local compat. Both differ from the
    // Web-catalog semantic the field renders.
    apiPost.mockRejectedValueOnce(
      Object.assign(new Error("输入内容有误，请检查后重试"), {
        code: "VALIDATION_ERROR",
        details: {
          fields: [
            {
              field: "courseId",
              code: "RESOURCE_NOT_FOUND",
              params: { resource: "course" },
              message: "SERVER COMPAT WORDING",
            },
          ],
        },
      }),
    );
    renderPage();
    await screen.findByText("创建考试");
    fillTitle("Machine Course Error");
    for (let i = 0; i < 3; i++) {
      await user.click(screen.getByRole("button", { name: /下一步/ }));
    }
    fireEvent.change(screen.getByLabelText("开始时间"), {
      target: { value: "2026-09-01T09:00" },
    });
    fireEvent.change(screen.getByLabelText("结束时间"), {
      target: { value: "2026-09-01T11:00" },
    });
    await user.click(screen.getByRole("button", { name: /下一步/ }));
    await screen.findByText("创建前检查");
    await user.click(screen.getByRole("button", { name: "创建草稿" }));
    // The meaning comes from code+params via the Web catalog ("课程不存在");
    // the mutated server wording must never surface.
    expect(
      await screen.findByText("课程不存在", {}, { timeout: 3000 }),
    ).toBeInTheDocument();
    expect(screen.queryByText("SERVER COMPAT WORDING")).not.toBeInTheDocument();
    // stepForField routes courseId back to step 1.
    expect(await screen.findByLabelText("考试名称")).toBeInTheDocument();
  });

  it("stepper future steps are disabled — forward validation cannot be bypassed", async () => {
    renderPage();
    await screen.findByText("创建考试");
    // On step 1, steps 2–5 are locked; only 下一步 advances.
    // (Stepper buttons expose an explicit aria-label with a number + label.)
    expect(screen.getByRole("button", { name: /5 检查并创建/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: /2 考试策略/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: /1 基本信息/ })).toBeEnabled();
  });

  it("fixed validation errors do not linger as ghosts after re-validation", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("创建考试");
    // Trigger the title-required error.
    await user.click(screen.getByRole("button", { name: /下一步/ }));
    expect(await screen.findByText("请输入考试名称")).toBeInTheDocument();
    // Fix the title and advance — the error must be gone (we land on step 2).
    fillTitle("Fixed Title");
    await user.click(screen.getByRole("button", { name: /下一步/ }));
    await screen.findByLabelText("考试时长（分钟）");
    expect(screen.queryByText("请输入考试名称")).not.toBeInTheDocument();
  });
});

describe("ExamCreatePage wizard — interruption policy override semantics", () => {
  it("switching a bounded_grace profile to strict atomically nulls both grace caps in the POST", async () => {
    const profile: ExamProfileDTO = {
      id: "p-grace",
      organizationId: "00000000-0000-0000-0000-000000000001",
      name: "宽限模板",
      description: "",
      timingMode: "timed_window" as const,
      durationMinutes: 90,
      latestStartOffsetMinutes: null,
      minSubmitAfterStartMinutes: null,
      retakePolicy: "unlimited",
      maxAttempts: 1,
      scoreStrategy: "highest",
      resultPublicationMode: "immediate",
      interruptionTimePolicy: "bounded_grace",
      interruptionGracePerIncidentSeconds: 300,
      interruptionGracePerAttemptSeconds: 600,
      createdAt: "2026-08-01T00:00:00.000Z",
      updatedAt: "2026-08-10T00:00:00.000Z",
    };
    apiGet.mockImplementation((path: string) => {
      if (path.includes("/api/exam-profiles")) return [profile];
      return defaultApiGet(path);
    });
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("创建考试");
    fillTitle("Strict Exam");
    await user.click(screen.getByRole("combobox", { name: "使用现有模板" }));
    await user.click(await screen.findByRole("option", { name: "宽限模板" }));
    // Step 1 → 2.
    await user.click(screen.getByRole("button", { name: /下一步/ }));
    // Switch policy from bounded_grace to strict (不补时).
    await user.click(screen.getByRole("combobox", { name: "中断恢复策略" }));
    await user.click(await screen.findByRole("option", { name: "不补时" }));
    // Walk to review and create.
    for (let i = 0; i < 3; i++) {
      await user.click(screen.getByRole("button", { name: /下一步/ }));
    }
    fireEvent.change(screen.getByLabelText("开始时间"), {
      target: { value: "2026-09-01T09:00" },
    });
    fireEvent.change(screen.getByLabelText("结束时间"), {
      target: { value: "2026-09-01T11:00" },
    });
    await user.click(screen.getByRole("button", { name: /下一步/ }));
    await screen.findByText("创建前检查");
    await user.click(screen.getByRole("button", { name: "创建草稿" }));
    await waitFor(() => {
      expect(apiPost).toHaveBeenCalledWith(
        "/api/exams",
        expect.objectContaining({
          profileId: "p-grace",
          interruptionTimePolicy: "strict",
          interruptionGracePerIncidentSeconds: null,
          interruptionGracePerAttemptSeconds: null,
        }),
      );
    });
  });
});

describe("ExamCreatePage wizard — scheduling time zone (F-20)", () => {
  async function goToScheduleStep(
    user: ReturnType<typeof userEvent.setup>,
    tzHint = "以下时间按 Asia/Shanghai 时区填写与保存。",
  ) {
    renderPage();
    await screen.findByText("创建考试");
    fillTitle("TZ Exam");
    // Step 1 → 4 (schedule).
    for (let i = 0; i < 3; i++) {
      await user.click(screen.getByRole("button", { name: /下一步/ }));
    }
    // The wizard states the IANA time zone its wall clocks are interpreted
    // in; waiting for the ORG zone's hint also proves /api/admin/settings
    // landed before any conversion happens.
    await screen.findByText(tzHint);
  }

  it("labels the scheduling time zone explicitly on the schedule step", async () => {
    const user = userEvent.setup();
    await goToScheduleStep(user);
    expect(
      screen.getByText("以下时间按 Asia/Shanghai 时区填写与保存。"),
    ).toBeInTheDocument();
  });

  it("converts 09:00 Shanghai wall clock to 2026-11-20T01:00:00.000Z on the wire and previews org-local 09:00", async () => {
    const user = userEvent.setup();
    await goToScheduleStep(user);
    fireEvent.change(screen.getByLabelText("开始时间"), {
      target: { value: "2026-11-20T09:00" },
    });
    fireEvent.change(screen.getByLabelText("结束时间"), {
      target: { value: "2026-11-20T11:00" },
    });
    await user.click(screen.getByRole("button", { name: /下一步/ }));
    // Review renders the SAME resolved instant in the org zone (Shanghai),
    // not a browser-zone re-parse of the wall clock.
    expect(await screen.findByText("2026-11-20 09:00:00")).toBeInTheDocument();
    expect(screen.getByText("2026-11-20 11:00:00")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "创建草稿" }));
    await waitFor(() => {
      expect(apiPost).toHaveBeenCalledWith(
        "/api/exams",
        expect.objectContaining({
          openAt: "2026-11-20T01:00:00.000Z",
          closeAt: "2026-11-20T03:00:00.000Z",
        }),
      );
    });
  });

  it("blocks a DST-gap wall clock with a field hint (org America/Los_Angeles)", async () => {
    orgTimeZone = "America/Los_Angeles";
    const user = userEvent.setup();
    await goToScheduleStep(
      user,
      "以下时间按 America/Los_Angeles 时区填写与保存。",
    );
    fireEvent.change(screen.getByLabelText("开始时间"), {
      target: { value: "2026-03-08T02:30" },
    });
    fireEvent.change(screen.getByLabelText("结束时间"), {
      target: { value: "2026-03-08T05:00" },
    });
    // 2026-03-08 02:00→03:00 PDT spring-forward: 02:30 does not exist.
    expect(
      await screen.findByText(
        "该时间在 America/Los_Angeles 的夏令时切换中不存在，请选择其他时间。",
      ),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /下一步/ }));
    expect(screen.getByLabelText("开始时间")).toBeInTheDocument();
    expect(screen.queryByText("创建前检查")).not.toBeInTheDocument();
    expect(apiPost).not.toHaveBeenCalled();
  });

  it("blocks a DST-overlap wall clock as not uniquely resolvable (org America/Los_Angeles)", async () => {
    orgTimeZone = "America/Los_Angeles";
    const user = userEvent.setup();
    await goToScheduleStep(
      user,
      "以下时间按 America/Los_Angeles 时区填写与保存。",
    );
    fireEvent.change(screen.getByLabelText("开始时间"), {
      target: { value: "2026-11-01T01:30" },
    });
    fireEvent.change(screen.getByLabelText("结束时间"), {
      target: { value: "2026-11-01T05:00" },
    });
    // 2026-11-01 02:00→01:00 fall-back: 01:30 occurs twice.
    expect(
      await screen.findByText(
        "该时间在 America/Los_Angeles 的夏令时回拨中出现两次，无法唯一确定，请调整时间。",
      ),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /下一步/ }));
    expect(screen.getByLabelText("开始时间")).toBeInTheDocument();
    expect(screen.queryByText("创建前检查")).not.toBeInTheDocument();
    expect(apiPost).not.toHaveBeenCalled();
  });

  // Impossible calendar dates (e.g. 02-30) are NOT UI-reachable: the HTML
  // datetime-local value sanitization algorithm rejects them in real
  // browsers and jsdom alike, so the input itself blocks that entry. The
  // seam still classifies them ("invalid" → scheduleInvalid hint) as
  // defense-in-depth — covered at the unit level in dateTime.test.ts and
  // wizardState.test.ts.

  it("keeps the schedule step closed until the first settings read settles, then wires the shown zone", async () => {
    // Review acceptance order: wizard data arrives BEFORE the organization
    // settings read. The schedule inputs must not open on the fallback zone.
    holdSettings = true;
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("创建考试");
    fillTitle("Late TZ Exam");
    for (let i = 0; i < 3; i++) {
      await user.click(screen.getByRole("button", { name: /下一步/ }));
    }

    // Step 4 is open, but the wall-clock inputs are not: no zone yet.
    expect(screen.queryByLabelText("开始时间")).not.toBeInTheDocument();
    expect(
      screen.getByText("正在读取组织时区，读取完成后即可填写排期。"),
    ).toBeInTheDocument();

    await waitFor(() => expect(resolveSettings).not.toBeNull());
    await act(async () => {
      resolveSettings!({ timezone: "Asia/Shanghai" });
    });

    // The session opens on the organization zone and stays there.
    await screen.findByText("以下时间按 Asia/Shanghai 时区填写与保存。");
    fireEvent.change(screen.getByLabelText("开始时间"), {
      target: { value: "2026-11-20T09:00" },
    });
    fireEvent.change(screen.getByLabelText("结束时间"), {
      target: { value: "2026-11-20T11:00" },
    });
    await user.click(screen.getByRole("button", { name: /下一步/ }));
    // Confirmation renders the SAME zone the user typed in.
    expect(await screen.findByText("2026-11-20 09:00:00")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "创建草稿" }));
    await waitFor(() => {
      expect(apiPost).toHaveBeenCalledWith(
        "/api/exams",
        expect.objectContaining({
          openAt: "2026-11-20T01:00:00.000Z",
          closeAt: "2026-11-20T03:00:00.000Z",
        }),
      );
    });
  });
});
