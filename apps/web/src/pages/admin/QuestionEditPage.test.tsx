import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes } from "react-router";
import { AuthProvider } from "@/contexts/AuthContext";
import { BrandProvider } from "@/components/layout/BrandProvider";
import { ProductProjectionProvider } from "@/contexts/ProductProjectionContext";
import { QuestionEditPage } from "./QuestionEditPage";
import { permissionsForRole } from "@exam/authz";
import { SUPPORTED_PRODUCT_CAPABILITIES } from "@exam/domain";
import type { ProductProjection } from "@/lib/productProjection";
import { ApiError } from "@/lib/api";

// Full Standard ceiling: these tests own REAL authoring flows (create/update
// payloads across all five types); the projection pruning authority is
// covered by QuestionForm.productPresentation.test.tsx.
const standardCeiling: ProductProjection = {
  revision: 1,
  presentation: "standard",
  enabled: [...SUPPORTED_PRODUCT_CAPABILITIES],
};

const { apiGet, apiPost, apiPatch } = vi.hoisted(() => ({
  apiGet: vi.fn(),
  apiPost: vi.fn().mockResolvedValue(undefined),
  apiPatch: vi.fn().mockResolvedValue(undefined),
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
    patch: (...args: unknown[]) => apiPatch(...args),
  },
  setNavigate: () => {},
}));

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

const courses = [
  { id: "c1", name: "数学", code: "MATH" },
  { id: "c2", name: "英语", code: "ENG" },
];

const existingQuestion = {
  courseId: "c1",
  type: "single_choice",
  content: "1+1=?",
  options: [
    { id: "A", content: "1", isCorrect: false },
    { id: "B", content: "2", isCorrect: true },
  ],
  standardAnswer: "B",
  score: 10,
  difficulty: 2,
  tags: ["基础"],
  gradingRule: {
    multiSelectScoring: "all_correct_full",
    fillBlankMatchMode: "exact",
  },
};

function renderNew(apiImpl?: (...args: unknown[]) => Promise<unknown>) {
  if (apiImpl) {
    apiGet.mockImplementation(apiImpl);
  } else {
    apiGet.mockImplementation(() => Promise.resolve({ items: courses }));
  }
  return render(
    <MemoryRouter initialEntries={["/admin/questions/new"]}>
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
          <ProductProjectionProvider initialProjection={standardCeiling}>
            <Routes>
              <Route
                path="/admin/questions/new"
                element={<QuestionEditPage />}
              />
              <Route
                path="/admin/questions"
                element={<div>questions list</div>}
              />
            </Routes>
          </ProductProjectionProvider>
        </BrandProvider>
      </AuthProvider>
    </MemoryRouter>,
  );
}

function renderEdit() {
  let callCount = 0;
  apiGet.mockImplementation(() => {
    callCount++;
    if (callCount === 1) return Promise.resolve({ items: courses });
    return Promise.resolve(existingQuestion);
  });
  return render(
    <MemoryRouter initialEntries={["/admin/questions/q1/edit"]}>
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
          <ProductProjectionProvider initialProjection={standardCeiling}>
            <Routes>
              <Route
                path="/admin/questions/:id/edit"
                element={<QuestionEditPage />}
              />
              <Route
                path="/admin/questions"
                element={<div>questions list</div>}
              />
            </Routes>
          </ProductProjectionProvider>
        </BrandProvider>
      </AuthProvider>
    </MemoryRouter>,
  );
}

describe("QuestionEditPage", () => {
  beforeEach(() => {
    apiGet.mockReset();
    apiPost.mockReset().mockResolvedValue(undefined);
    apiPatch.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("shows loading skeleton while fetching data", async () => {
    apiGet.mockImplementation(() => new Promise(() => {}));
    renderNew();
    expect(screen.getByRole("status")).toBeInTheDocument();
    await act(async () => {});
  });

  it("shows error state when API fails", async () => {
    renderNew(() => Promise.reject(new Error("network")));
    expect(await screen.findByText("加载数据失败")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /重试/ })).toBeInTheDocument();
  });

  it("renders new question form with default values", async () => {
    renderNew();
    expect(await screen.findByText("新增题目")).toBeInTheDocument();
    expect(screen.getByText("保存")).toBeInTheDocument();
    expect(screen.getByText("取消")).toBeInTheDocument();
    expect(screen.getByText("考生视角预览")).toBeInTheDocument();
  });

  it("loads existing question in edit mode", async () => {
    renderEdit();
    expect(await screen.findByText("编辑题目")).toBeInTheDocument();
    const textarea = screen.getByPlaceholderText("输入题目内容");
    expect(textarea).toHaveValue("1+1=?");
  });

  it("save button calls POST for new question", async () => {
    const user = userEvent.setup();
    renderNew();
    await screen.findByText("新增题目");
    await user.click(screen.getByText("保存"));
    await waitFor(() => {
      expect(apiPost).toHaveBeenCalledWith(
        "/api/questions",
        expect.objectContaining({ courseId: "c1" }),
      );
    });
  });

  it("save button calls PATCH for existing question", async () => {
    const user = userEvent.setup();
    renderEdit();
    await screen.findByText("编辑题目");
    await user.click(screen.getByText("保存"));
    await waitFor(() => {
      expect(apiPatch).toHaveBeenCalledWith(
        "/api/questions/q1",
        expect.objectContaining({ content: "1+1=?" }),
      );
    });
  });

  it("shows specific save error when API rejects", async () => {
    apiPost.mockRejectedValue(
      new ApiError(400, "题目不属于所选课程", "QUESTION_COURSE_MISMATCH"),
    );
    const user = userEvent.setup();
    renderNew();
    await screen.findByText("新增题目");
    await user.click(screen.getByText("保存"));
    expect(await screen.findByText("题目不属于所选课程")).toBeInTheDocument();
  });

  it("cancel button is clickable and disabled during saving", async () => {
    let resolveSave: (value: unknown) => void;
    apiPost.mockReturnValue(
      new Promise((resolve) => {
        resolveSave = resolve;
      }),
    );
    const user = userEvent.setup();
    renderNew();
    await screen.findByText("新增题目");
    const cancelBtn = screen.getByText("取消");
    expect(cancelBtn).toBeEnabled();
    await user.click(screen.getByText("保存"));
    expect(screen.getByRole("button", { name: "保存中..." })).toBeDisabled();
    expect(cancelBtn).toBeDisabled();
    resolveSave!(undefined);
    await act(async () => {});
  });
});

// ── P3-MOD-P2-2: MVP question creation proof (objective types) ────
// Proves each objective type's canonical create payload reaches POST with
// type-specific fields correct (options/standardAnswer) and rubric=null.
// text_response create payload is proven separately below (P2-1C block).

const CONTENT_PLACEHOLDER = "输入题目内容";
const CONTENT_FILLBLANK_PLACEHOLDER = "输入题目内容，用 ____ 标记空格位置";
const RUBRIC_PLACEHOLDER =
  "请描述评分时应考虑的关键点、完整性、准确性或论证质量";
const REFERENCE_ANSWER_PLACEHOLDER = "供阅卷人参考的示例答案，不影响自动判分";

/** Open the type <Select> (a11y-labeled 题目类型) and pick an option. */
async function selectType(
  user: ReturnType<typeof userEvent.setup>,
  name: string,
) {
  await user.click(screen.getByRole("combobox", { name: "题目类型" }));
  await user.click(await screen.findByRole("option", { name }));
}

describe("QuestionEditPage — objective type create payloads", () => {
  beforeEach(() => {
    apiGet.mockReset();
    apiPost.mockReset().mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("creates single_choice with selected option answer and rubric null", async () => {
    const user = userEvent.setup();
    renderNew();
    await screen.findByText("新增题目");

    await selectType(user, "单选题");
    await user.type(
      screen.getByPlaceholderText(CONTENT_PLACEHOLDER),
      "请选择正确答案",
    );
    // Select option "A" (the first radio). Default single_choice ships with
    // options A and B; picking A sets standardAnswer = "A".
    const radios = screen.getAllByRole("radio");
    await user.click(radios[0]!);
    await user.click(screen.getByText("保存"));

    await waitFor(() => {
      expect(apiPost).toHaveBeenCalledWith(
        "/api/questions",
        expect.objectContaining({
          type: "single_choice",
          standardAnswer: "A",
          rubric: null,
        }),
      );
      // options survive into the payload (A and B present).
      const payload = apiPost.mock.calls[0]![1] as { options: unknown[] };
      expect(payload.options).toHaveLength(2);
    });
  });

  it("creates multiple_choice with array answer and rubric null", async () => {
    const user = userEvent.setup();
    renderNew();
    await screen.findByText("新增题目");

    await selectType(user, "多选题");
    await user.type(
      screen.getByPlaceholderText(CONTENT_PLACEHOLDER),
      "选择所有偶数",
    );
    // multiple_choice renders checkboxes per option; check A and B.
    const checkboxes = screen.getAllByRole("checkbox");
    await user.click(checkboxes[0]!);
    await user.click(checkboxes[1]!);
    await user.click(screen.getByText("保存"));

    await waitFor(() => {
      expect(apiPost).toHaveBeenCalledWith(
        "/api/questions",
        expect.objectContaining({
          type: "multiple_choice",
          standardAnswer: ["A", "B"],
          rubric: null,
        }),
      );
    });
  });

  it("creates true_false with boolean canonical answer and rubric null", async () => {
    const user = userEvent.setup();
    renderNew();
    await screen.findByText("新增题目");

    await selectType(user, "判断题");
    await user.type(
      screen.getByPlaceholderText(CONTENT_PLACEHOLDER),
      "天空是蓝色的",
    );
    // true_false defaults standardAnswer to true; keep the default canonical
    // boolean. No answer control interaction needed — prove the default.
    await user.click(screen.getByText("保存"));

    await waitFor(() => {
      expect(apiPost).toHaveBeenCalledWith(
        "/api/questions",
        expect.objectContaining({
          type: "true_false",
          standardAnswer: true,
          rubric: null,
        }),
      );
    });
  });

  it("creates fill_blank with string answer and rubric null", async () => {
    const user = userEvent.setup();
    renderNew();
    await screen.findByText("新增题目");

    await selectType(user, "填空题");
    // fill_blank content uses a distinct placeholder (marks the ____ slot).
    await user.type(
      screen.getByPlaceholderText("输入题目内容，用 ____ 标记空格位置"),
      "法国的首都是 ____。",
    );
    await user.type(
      screen.getByPlaceholderText("输入标准答案，多个答案用 | 分隔"),
      "巴黎",
    );
    await user.click(screen.getByText("保存"));

    await waitFor(() => {
      expect(apiPost).toHaveBeenCalledWith(
        "/api/questions",
        expect.objectContaining({
          type: "fill_blank",
          standardAnswer: "巴黎",
          rubric: null,
        }),
      );
    });
  });
});

// ── P3-MOD-P2-1C: text_response authoring closure ────────────────
// text_response must be creatable end-to-end via the UI: type option,
// multiline rubric, optional standardAnswer, payload, edit echo, type
// switch normalization. These tests document and guard that closure.

describe("QuestionEditPage — text_response authoring", () => {
  beforeEach(() => {
    apiGet.mockReset();
    apiPost.mockReset().mockResolvedValue(undefined);
    apiPatch.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders text_response option and shows rubric control when selected", async () => {
    const user = userEvent.setup();
    renderNew();
    await screen.findByText("新增题目");

    await selectType(user, "文本作答题");

    // rubric Textarea appears (placeholder marks the grading basis field)
    expect(screen.getByPlaceholderText(RUBRIC_PLACEHOLDER)).toBeInTheDocument();
    // objective options control is NOT shown for text_response
    expect(screen.queryByText("选项")).not.toBeInTheDocument();
  });

  it("creates text_response question with multiline rubric preserved", async () => {
    const user = userEvent.setup();
    renderNew();
    await screen.findByText("新增题目");

    const rubric = "关键概念正确：10 分\n论证完整且逻辑清晰：10 分";
    await selectType(user, "文本作答题");
    await user.type(
      screen.getByPlaceholderText(CONTENT_PLACEHOLDER),
      "请阐述你的观点",
    );
    await user.type(screen.getByPlaceholderText(RUBRIC_PLACEHOLDER), rubric);

    await user.click(screen.getByText("保存"));

    await waitFor(() => {
      expect(apiPost).toHaveBeenCalledWith(
        "/api/questions",
        expect.objectContaining({
          type: "text_response",
          options: [],
          standardAnswer: null,
          rubric,
        }),
      );
    });
  });

  it("does not require standardAnswer for text_response (payload null when blank)", async () => {
    const user = userEvent.setup();
    renderNew();
    await screen.findByText("新增题目");

    await selectType(user, "文本作答题");
    await user.type(
      screen.getByPlaceholderText(CONTENT_PLACEHOLDER),
      "请阐述你的观点",
    );
    await user.type(
      screen.getByPlaceholderText(RUBRIC_PLACEHOLDER),
      "按逻辑完整性给分",
    );

    // The objective answer control is NOT shown for text_response. The
    // optional reference-answer field IS shown but left blank, so the
    // payload must normalize to standardAnswer: null.
    expect(
      screen.queryByPlaceholderText("输入标准答案，多个答案用 | 分隔"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByPlaceholderText(REFERENCE_ANSWER_PLACEHOLDER),
    ).toBeInTheDocument();
    await user.click(screen.getByText("保存"));

    await waitFor(() => {
      expect(apiPost).toHaveBeenCalledWith(
        "/api/questions",
        expect.objectContaining({
          type: "text_response",
          standardAnswer: null,
          rubric: "按逻辑完整性给分",
        }),
      );
    });
  });

  it("forwards a non-empty optional reference answer for text_response", async () => {
    const user = userEvent.setup();
    renderNew();
    await screen.findByText("新增题目");

    const rubric = "按论证完整性给分";
    const reference = "参考要点一\n参考要点二";
    await selectType(user, "文本作答题");
    await user.type(
      screen.getByPlaceholderText(CONTENT_PLACEHOLDER),
      "请阐述你的观点",
    );
    await user.type(screen.getByPlaceholderText(RUBRIC_PLACEHOLDER), rubric);
    await user.type(
      screen.getByPlaceholderText(REFERENCE_ANSWER_PLACEHOLDER),
      reference,
    );

    await user.click(screen.getByText("保存"));

    await waitFor(() => {
      expect(apiPost).toHaveBeenCalledWith(
        "/api/questions",
        expect.objectContaining({
          type: "text_response",
          options: [],
          standardAnswer: reference,
          rubric,
        }),
      );
    });
  });

  it.each([
    ["only spaces", "   "],
    ["only newlines", "\n\n"],
    ["spaces and tabs", " \t \t"],
  ])(
    "normalizes whitespace-only reference answer to null (%s)",
    async (_label, blank) => {
      const user = userEvent.setup();
      renderNew();
      await screen.findByText("新增题目");

      await selectType(user, "文本作答题");
      await user.type(
        screen.getByPlaceholderText(CONTENT_PLACEHOLDER),
        "请阐述你的观点",
      );
      await user.type(
        screen.getByPlaceholderText(RUBRIC_PLACEHOLDER),
        "按论证完整性给分",
      );
      await user.type(
        screen.getByPlaceholderText(REFERENCE_ANSWER_PLACEHOLDER),
        blank,
      );

      await user.click(screen.getByText("保存"));

      await waitFor(() => {
        expect(apiPost).toHaveBeenCalledWith(
          "/api/questions",
          expect.objectContaining({
            type: "text_response",
            standardAnswer: null,
          }),
        );
      });
    },
  );

  it.each([
    ["empty string", ""],
    ["only spaces", "   "],
    ["only newlines", "\n\n"],
  ])(
    "rejects empty/whitespace rubric (%s) before API call",
    async (_label, badRubric) => {
      const user = userEvent.setup();
      renderNew();
      await screen.findByText("新增题目");

      await selectType(user, "文本作答题");
      await user.type(
        screen.getByPlaceholderText(CONTENT_PLACEHOLDER),
        "请阐述你的观点",
      );
      if (badRubric.length > 0) {
        await user.type(
          screen.getByPlaceholderText(RUBRIC_PLACEHOLDER),
          badRubric,
        );
      }

      await user.click(screen.getByText("保存"));

      // The save must be blocked client-side: no API call, error shown.
      expect(apiPost).not.toHaveBeenCalled();
      expect(await screen.findByText(/评分标准不能为空/)).toBeInTheDocument();
    },
  );

  it("loads and preserves existing text_response multiline rubric in edit mode", async () => {
    const existingTextResponse = {
      courseId: "c1",
      type: "text_response",
      content: "请阐述你的观点",
      options: [],
      standardAnswer: null,
      score: 20,
      difficulty: 3,
      tags: [],
      gradingRule: {
        multiSelectScoring: "all_correct_full",
        fillBlankMatchMode: "exact",
      },
      rubric: "第一项评分标准\n第二项评分标准",
    };
    let callCount = 0;
    apiGet.mockImplementation(() => {
      callCount++;
      if (callCount === 1) return Promise.resolve({ items: courses });
      return Promise.resolve(existingTextResponse);
    });

    render(
      <MemoryRouter initialEntries={["/admin/questions/q1/edit"]}>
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
            <Routes>
              <Route
                path="/admin/questions/:id/edit"
                element={<QuestionEditPage />}
              />
              <Route
                path="/admin/questions"
                element={<div>questions list</div>}
              />
            </Routes>
          </BrandProvider>
        </AuthProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByText("编辑题目")).toBeInTheDocument();
    const rubricField = screen.getByPlaceholderText(RUBRIC_PLACEHOLDER);
    expect(rubricField).toBeInTheDocument();
    expect(rubricField).toHaveValue("第一项评分标准\n第二项评分标准");
  });

  it("normalizes incompatible fields when switching single_choice → text_response", async () => {
    const user = userEvent.setup();
    renderNew();
    await screen.findByText("新增题目");

    // default is single_choice with 2 options; switch to text_response
    await selectType(user, "文本作答题");
    await user.type(
      screen.getByPlaceholderText(CONTENT_PLACEHOLDER),
      "请阐述你的观点",
    );
    await user.type(
      screen.getByPlaceholderText(RUBRIC_PLACEHOLDER),
      "按逻辑给分",
    );

    await user.click(screen.getByText("保存"));

    await waitFor(() => {
      expect(apiPost).toHaveBeenCalledWith(
        "/api/questions",
        expect.objectContaining({
          type: "text_response",
          options: [],
          standardAnswer: null,
        }),
      );
    });
  });

  it("does not leak rubric into payload when switching text_response → objective type", async () => {
    const user = userEvent.setup();
    renderNew();
    await screen.findByText("新增题目");

    // Set up a text_response with a rubric, then switch back to fill_blank.
    await selectType(user, "文本作答题");
    await user.type(
      screen.getByPlaceholderText(CONTENT_PLACEHOLDER),
      "____ 是元素符号",
    );
    await user.type(
      screen.getByPlaceholderText(RUBRIC_PLACEHOLDER),
      "主观评分依据",
    );
    await selectType(user, "填空题");
    // fill_blank canonical: objective, no rubric in payload
    await user.type(
      screen.getByPlaceholderText("输入标准答案，多个答案用 | 分隔"),
      "Fe",
    );

    await user.click(screen.getByText("保存"));

    await waitFor(() => {
      expect(apiPost).toHaveBeenCalledWith(
        "/api/questions",
        expect.objectContaining({ type: "fill_blank", rubric: null }),
      );
    });
  });

  it("loads and preserves an existing text_response multiline reference answer in edit mode", async () => {
    const existingWithReference = {
      courseId: "c1",
      type: "text_response",
      content: "请阐述你的观点",
      options: [],
      standardAnswer: "参考要点一\n参考要点二",
      score: 20,
      difficulty: 3,
      tags: [],
      gradingRule: {
        multiSelectScoring: "all_correct_full",
        fillBlankMatchMode: "exact",
      },
      rubric: "按论证完整性给分",
    };
    let callCount = 0;
    apiGet.mockImplementation(() => {
      callCount++;
      if (callCount === 1) return Promise.resolve({ items: courses });
      return Promise.resolve(existingWithReference);
    });

    render(
      <MemoryRouter initialEntries={["/admin/questions/q1/edit"]}>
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
            <Routes>
              <Route
                path="/admin/questions/:id/edit"
                element={<QuestionEditPage />}
              />
              <Route
                path="/admin/questions"
                element={<div>questions list</div>}
              />
            </Routes>
          </BrandProvider>
        </AuthProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByText("编辑题目")).toBeInTheDocument();
    const referenceField = screen.getByPlaceholderText(
      REFERENCE_ANSWER_PLACEHOLDER,
    );
    expect(referenceField).toBeInTheDocument();
    expect(referenceField).toHaveValue("参考要点一\n参考要点二");
  });

  // ── Cross-type isolation: objective answers must NOT leak into the
  // text_response reference-answer field, and vice versa. ──────────────

  it("single_choice → text_response: does not carry the objective answer as reference", async () => {
    const user = userEvent.setup();
    renderNew();
    await screen.findByText("新增题目");

    // single_choice with a REAL answer "A" selected (standardAnswer = "A").
    await selectType(user, "单选题");
    await user.type(screen.getByPlaceholderText(CONTENT_PLACEHOLDER), "1+1=?");
    // Select option A's radio (the default single_choice ships options A and
    // B). This genuinely sets standardAnswer = "A" — without it the leak guard
    // below would be vacuous (no answer to carry). Mirrors the create-payload
    // test's radio-selection approach.
    const radios = screen.getAllByRole("radio");
    await user.click(radios[0]!);
    // Switch to text_response — the string "A" must NOT become the reference.
    await selectType(user, "文本作答题");

    const referenceField = screen.getByPlaceholderText(
      REFERENCE_ANSWER_PLACEHOLDER,
    );
    expect(referenceField).toHaveValue("");
  });

  it("fill_blank → text_response: does not carry the fill-blank answer as reference", async () => {
    const user = userEvent.setup();
    renderNew();
    await screen.findByText("新增题目");

    await selectType(user, "填空题");
    await user.type(
      screen.getByPlaceholderText(CONTENT_FILLBLANK_PLACEHOLDER),
      "TCP是什么协议",
    );
    await user.type(
      screen.getByPlaceholderText("输入标准答案，多个答案用 | 分隔"),
      "TCP",
    );
    // Switch to text_response — "TCP" must NOT become the reference.
    await selectType(user, "文本作答题");

    const referenceField = screen.getByPlaceholderText(
      REFERENCE_ANSWER_PLACEHOLDER,
    );
    expect(referenceField).toHaveValue("");
  });

  it("text_response → single_choice: does not carry reference answer as objective answer", async () => {
    const user = userEvent.setup();
    renderNew();
    await screen.findByText("新增题目");

    await selectType(user, "文本作答题");
    await user.type(
      screen.getByPlaceholderText(REFERENCE_ANSWER_PLACEHOLDER),
      "参考答案文本",
    );
    // Switch to single_choice — the reference answer text must not appear
    // as the standardAnswer.
    await selectType(user, "单选题");

    // single_choice shows radio buttons; standardAnswer is "" (empty).
    // The reference text should not be visible anywhere.
    expect(screen.queryByText("参考答案文本")).not.toBeInTheDocument();
    // No reference field for single_choice.
    expect(
      screen.queryByPlaceholderText(REFERENCE_ANSWER_PLACEHOLDER),
    ).not.toBeInTheDocument();
  });

  it("text_response → objective → text_response: reference answer is cleared after round-trip", async () => {
    const user = userEvent.setup();
    renderNew();
    await screen.findByText("新增题目");

    // Type a reference answer in text_response.
    await selectType(user, "文本作答题");
    await user.type(
      screen.getByPlaceholderText(REFERENCE_ANSWER_PLACEHOLDER),
      "原始参考答案",
    );
    // Switch to single_choice (clears reference).
    await selectType(user, "单选题");
    // Switch back to text_response — the original reference is gone.
    await selectType(user, "文本作答题");

    const referenceField = screen.getByPlaceholderText(
      REFERENCE_ANSWER_PLACEHOLDER,
    );
    expect(referenceField).toHaveValue("");
  });
});
