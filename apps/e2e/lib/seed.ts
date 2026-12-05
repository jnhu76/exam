import type { APIRequestContext } from "@playwright/test";
import { STARTER_PROFILE_RECIPES } from "@exam/domain";
import type { StarterProfileRecipeKey } from "@exam/domain";

const ADMIN_USERNAME = process.env.E2E_ADMIN_USERNAME ?? "admin";
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD ?? "admin123";

export interface SeededExam {
  examId: string;
  questionId: string;
  courseId: string;
  examTitle: string;
  candidateIds: string[];
  candidate: SeededCandidate;
  /** Extra enrolled candidates (#292 queue scenarios). Empty by default. */
  extraCandidates: SeededCandidate[];
  /** text_response question ids, when `textResponseQuestions` was set. */
  textResponseQuestionIds: string[];
  /** All objective (true_false) question ids, in exam order. */
  objectiveQuestionIds: string[];
}

/**
 * Explicit per-field overrides over a selected exam profile's copy-on-apply
 * defaults (docs/contracts/exam-profile-templates.md §10/§11). A key left
 * undefined stays ABSENT from the create payload so the profile's value
 * materializes; an explicit `null` is a semantic value and wins over the
 * profile. Presence is read from the RAW request body route-side
 * (apps/api/src/routes/exam.ts profile merge), so `undefined` keys must be
 * dropped, not sent.
 */
export interface SeedExamProfileSelection {
  /** Organization-owned exam profile row id (POST /api/exam-profiles). */
  id: string;
  overrides?: {
    resultPublicationMode?: "immediate" | "after_grading" | "manual";
    minSubmitAfterStartMinutes?: number | null;
    latestStartOffsetMinutes?: number | null;
  };
}

/**
 * Creates an exam policy profile row from a shipped starter recipe's
 * defaults (packages/domain/src/examProfileRecipes.ts) via the production
 * POST /api/exam-profiles route — the same authoring path the UI uses. The
 * recipe is authoring input only: the created profile is an everyday
 * organization-owned row, and no runtime code branches on the recipe key.
 */
export async function createExamProfileFromRecipe(
  request: APIRequestContext,
  unique: string,
  key: StarterProfileRecipeKey,
): Promise<{ id: string; name: string }> {
  const baseURL = process.env.E2E_BASE_URL ?? "http://localhost:3000";
  const token = await adminLogin(request, baseURL);
  const recipe = STARTER_PROFILE_RECIPES.find((r) => r.key === key);
  if (!recipe) {
    throw new Error(`unknown starter recipe key: ${key}`);
  }
  const name = `E2E-profile-${key}-${unique}-${Date.now()}`;
  const body = await adminPost(request, baseURL, token, "/api/exam-profiles", {
    ...recipe.defaults,
    name,
  });
  return { id: body.id as string, name };
}

/**
 * A text_response question to seed. Per docs/architecture/exam-runtime.md §1.1
 * (`docs/architecture/exam-runtime.md` §1.1) text_response is an independent
 * QuestionType — NOT a fill_blank variant. The renderer dispatches it to a
 * textarea via `TextResponseInput`. standardAnswer is optional; rubric is
 * required at publish time (the API enforces this).
 */
export interface TextResponseQuestionSeed {
  /** Score weight for this question. */
  score: number;
  /** Question prompt content. */
  content?: string;
  /** Optional reference answer; null is valid for text_response. */
  standardAnswer?: string | null;
  /** Scoring rubric — required for text_response at publish time. */
  rubric?: string;
}

async function adminLogin(request: APIRequestContext, baseURL: string) {
  for (let attempt = 1; attempt <= 5; attempt++) {
    const res = await request.post(`${baseURL}/api/auth/login`, {
      data: {
        username: ADMIN_USERNAME,
        password: ADMIN_PASSWORD,
      },
    });
    if (res.status() === 429) {
      if (attempt === 5) {
        throw new Error(`admin login rate-limited after 5 attempts`);
      }
      await new Promise((r) => setTimeout(r, 1000 * attempt));
      continue;
    }
    if (!res.ok()) {
      throw new Error(
        `admin login failed: ${res.status()} ${await res.text()}`,
      );
    }
    const setCookie = res.headers()["set-cookie"];
    if (!setCookie) {
      throw new Error("admin login did not return auth-token cookie");
    }
    const token = setCookie.match(/auth-token=([^;]+)/)?.[1];
    if (!token) {
      throw new Error("auth-token cookie not found in set-cookie header");
    }
    return token;
  }
  throw new Error("admin login exhausted retries");
}

async function adminPost(
  request: APIRequestContext,
  baseURL: string,
  token: string,
  path: string,
  data: unknown,
) {
  const maxAttempts = 5;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = await request.post(`${baseURL}${path}`, {
      data,
      headers: { Cookie: `auth-token=${token}` },
    });
    if (res.status() === 429) {
      if (attempt === maxAttempts) {
        throw new Error(
          `admin POST ${path} rate-limited after ${maxAttempts} attempts`,
        );
      }
      await new Promise((r) => setTimeout(r, 1000 * attempt));
      continue;
    }
    if (!res.ok()) {
      throw new Error(
        `admin POST ${path} failed: ${res.status()} ${await res.text()}`,
      );
    }
    return res.json();
  }
  throw new Error(`admin POST ${path} exhausted retries`);
}

/**
 * Creates an active Proctor-to-Exam assignment via the production Admin API
 * (ADR-015 §16). `POST /api/admin/exams/:examId/proctors` runs the
 * real `assignProctorToExam` domain command (validation, idempotency receipt,
 * audit, operation recovery) — so E2E exercises the genuine write path, not a
 * parallel test channel. Each call gets a fresh idempotency `operationId`.
 */
export async function createProctorAssignmentFixture(
  request: APIRequestContext,
  adminToken: string,
  examId: string,
  proctorUserId: string,
): Promise<void> {
  const baseURL = process.env.E2E_BASE_URL ?? "http://localhost:3000";
  const res = await request.post(
    `${baseURL}/api/admin/exams/${examId}/proctors`,
    {
      headers: { Cookie: `auth-token=${adminToken}` },
      data: {
        operationId: crypto.randomUUID(),
        proctorUserId,
      },
    },
  );
  if (!res.ok()) {
    throw new Error(
      `proctor-assignment failed: ${res.status()} ${await res.text()}`,
    );
  }
}

export interface SeededCandidate {
  profileId: string;
  userId: string;
  username: string;
  /** Display name (user.name). Surfaced because admin surfaces show this. */
  name: string;
  password: string;
  token?: string;
}

async function createCandidate(
  request: APIRequestContext,
  baseURL: string,
  token: string,
  unique: string,
): Promise<SeededCandidate> {
  const stamp = Date.now();
  const username = `e2e-${unique}-${stamp}`;
  const password = "candidate123";
  // Demo seed registers `candidateNo` as required+unique on the default org.
  // Always supply a unique value here so tests work whether or not the demo
  // seed has been applied (the canonical db:seed:e2e — host runner and CI —
  // always applies it).
  // `name` is made unique (carries the stamp) because several admin surfaces
  // (e.g. the grading-queue row) display the user `name`, not the `username`;
  // a unique name lets specs match the displayed text deterministically.
  const candidateName = `E2E Candidate ${unique} ${stamp}`;
  const body = await adminPost(request, baseURL, token, "/api/candidates", {
    username,
    password,
    name: candidateName,
    fields: { candidateNo: `E2E-${unique}-${stamp}` },
  });
  return {
    profileId: body.id as string,
    userId: body.userId as string,
    username,
    name: candidateName,
    password,
  };
}

export async function seedExam(
  request: APIRequestContext,
  unique: string,
  opts: {
    questionAnswer?: boolean;
    questionScore?: number;
    durationMinutes?: number;
    passingScore?: number;
    totalScore?: number;
    resultPublicationMode?: "immediate" | "after_grading" | "manual";
    /**
     * Timing mode of the seeded exam. Defaults to
     * "timed_window". "deadline"/"untimed" seed the mode-legal field shapes
     * (deadline: null duration + explicit closeAt; untimed: null duration +
     * null closeAt); "timed_sync" is rejected by the canonical policy
     * validator and is deliberately not accepted here.
     */
    timingMode?: "timed_window" | "deadline" | "untimed";
    /** Availability-window start. Defaults to 1 hour ago. */
    openAt?: Date;
    /**
     * Availability-window end (the hard deadline for "deadline" exams).
     * Defaults to 24 hours from now; ignored (forced null) for "untimed".
     */
    closeAt?: Date;
    /**
     * Interruption time-policy frozen into started attempts. Defaults to
     * "strict". Operator time-grant (POST /time-grants) requires an exam seeded
     * with "operator_incident"; pass that value for grant-focused scenarios.
     *
     * Note: `bounded_grace` is intentionally NOT accepted here — seeding a
     * bounded_grace exam requires per-incident / per-attempt grace caps that
     * this helper does not supply. bounded_grace scenarios use their own
     * dedicated seed path (see the candidate-save-submit API tests).
     */
    interruptionTimePolicy?: "strict" | "operator_incident";
    /**
     * #292 — seed a requireQueue exam with the given frozen batch policy.
     * Merged into controlFlags at create time (frozen post-publish).
     */
    requireQueue?: { batchSize: number; batchInterval: number };
    /**
     * Freezes `requireSingleActiveDevice` into the published exam (ADR-030 D8,
     * #645). Roster admission independently entails single-device answering;
     * this option exists so a dual account+roster spec can pin the explicit
     * per-exam flag at publish time.
     */
    requireSingleActiveDevice?: boolean;
    /**
     * Selects an exam policy profile row (POST /api/exam-profiles). The
     * profile-owned policy fields are OMITTED from the create payload so
     * the profile's copy-on-apply values materialize into the exam
     * (docs/contracts/exam-profile-templates.md §10/§12) — sending them
     * explicitly would downgrade them to explicit request input and defeat
     * the materialization witness. Per-field overrides stay explicit.
     *
     * Profile-path controlFlags deliberately carry NO
     * `showResultImmediately`: the legacy flag would be read as an explicit
     * publication-mode input (resolveResultPublicationMode) and override the
     * profile-derived mode.
     */
    profile?: SeedExamProfileSelection;
    /** Number of objective (true_false) questions. Defaults to 1. */
    objectiveQuestionCount?: number;
    /** Seeds N extra candidates enrolled in the same exam. */
    additionalCandidates?: number;
    /**
     * Optional text_response questions to include. Independent
     * QuestionType rendered as a textarea; the legacy fill_blank-null
     * encoding is deprecated for free-text questions.
     */
    textResponseQuestions?: TextResponseQuestionSeed[];
    /**
     * Replaces the default `E2E-<unique>-<timestamp>` exam title. `unique`
     * also feeds the seeded username, so titles needing scripts or lengths
     * that username rules forbid go through here instead.
     */
    titleOverride?: string;
  } = {},
): Promise<SeededExam> {
  const baseURL = process.env.E2E_BASE_URL ?? "http://localhost:3000";
  const token = await adminLogin(request, baseURL);

  const examTitle = opts.titleOverride ?? `E2E-${unique}-${Date.now()}`;

  const course = await adminPost(request, baseURL, token, "/api/courses", {
    name: `Course-${unique}`,
    code: `E2E-${unique}-${Date.now()}`,
    description: "",
  });
  const courseId = course.id as string;

  const objectiveQuestionCount = opts.objectiveQuestionCount ?? 1;
  const objectiveQuestionIds: string[] = [];
  for (let i = 0; i < objectiveQuestionCount; i += 1) {
    const label = objectiveQuestionCount === 1 ? unique : `${unique}-${i + 1}`;
    const question = await adminPost(
      request,
      baseURL,
      token,
      "/api/questions",
      {
        courseId,
        type: "true_false",
        content: `判断题-${label}`,
        standardAnswer: opts.questionAnswer ?? true,
        score: opts.questionScore ?? 100,
      },
    );
    objectiveQuestionIds.push(question.id as string);
  }
  const questionId = objectiveQuestionIds[0]!;

  // Objective (true_false) question renders FIRST, manual-graded (text_response)
  // questions AFTER — consumers answer the objective Q1 first, then navigate to
  // the manual question Q2.
  // text_response is an independent QuestionType. Per
  // docs/architecture/exam-runtime.md §1.1 the legacy `fill_blank + standardAnswer=null`
  // encoding is deprecated for free-text questions.
  const textResponseQuestionIds: string[] = [];
  for (const tr of opts.textResponseQuestions ?? []) {
    const created = await adminPost(request, baseURL, token, "/api/questions", {
      courseId,
      type: "text_response",
      content: tr.content ?? `论述题-${unique}`,
      standardAnswer: tr.standardAnswer ?? null,
      // rubric is required for text_response at publish time.
      rubric: tr.rubric ?? `按逻辑完整性、关键概念、论证质量给分（${unique}）`,
      score: tr.score,
    });
    textResponseQuestionIds.push(created.id as string);
  }
  // Exam order: every objective question first, then the manual items.
  const questionIds: string[] = [
    ...objectiveQuestionIds,
    ...textResponseQuestionIds,
  ];

  const textResponseTotal =
    opts.textResponseQuestions?.reduce((sum, q) => sum + q.score, 0) ?? 0;
  const baseQuestionScore = opts.questionScore ?? 100;
  const computedTotalScore =
    baseQuestionScore * objectiveQuestionCount + textResponseTotal;

  // Mode-legal timing shape. timed_window keeps the historical
  // defaults byte-identically (60min duration, +24h closeAt). deadline carries
  // no personal duration (closeAt IS the deadline); untimed carries neither.
  const timingMode = opts.timingMode ?? "timed_window";
  const durationMinutes =
    timingMode === "timed_window" ? (opts.durationMinutes ?? 60) : null;
  const openAt = opts.openAt ?? new Date(Date.now() - 3600_000);
  const closeAt =
    timingMode === "untimed"
      ? null
      : (opts.closeAt ?? new Date(Date.now() + 86400_000));

  // Profile path: the profile-owned policy fields stay ABSENT so the
  // profile's copy-on-apply values materialize (exam.ts presence-based
  // merge on the RAW body). Only the explicitly selected overrides are
  // sent — `undefined` keys are dropped so they cannot downgrade a profile
  // value into explicit request input.
  const profileOverrides = Object.fromEntries(
    Object.entries(opts.profile?.overrides ?? {}).filter(
      ([, value]) => value !== undefined,
    ),
  );
  const exam = await adminPost(
    request,
    baseURL,
    token,
    "/api/exams",
    opts.profile
      ? {
          title: examTitle,
          description: "",
          courseId,
          profileId: opts.profile.id,
          ...profileOverrides,
          openAt: openAt.toISOString(),
          closeAt: closeAt ? closeAt.toISOString() : null,
          passingScore: opts.passingScore ?? 60,
          totalScore: opts.totalScore ?? computedTotalScore,
          questionSelectionMode: "manual",
          questionIds,
          controlFlags: {
            shuffleQuestions: false,
            shuffleOptions: false,
            detectTabSwitch: false,
            disableCopyPaste: false,
            ...(opts.requireQueue ?? {}),
            requireQueue: opts.requireQueue !== undefined,
            requireSingleActiveDevice: opts.requireSingleActiveDevice ?? false,
          },
        }
      : {
          title: examTitle,
          description: "",
          courseId,
          timingMode,
          durationMinutes,
          openAt: openAt.toISOString(),
          closeAt: closeAt ? closeAt.toISOString() : null,
          passingScore: opts.passingScore ?? 60,
          totalScore: opts.totalScore ?? computedTotalScore,
          questionSelectionMode: "manual",
          questionIds,
          resultPublicationMode: opts.resultPublicationMode ?? "immediate",
          controlFlags: {
            shuffleQuestions: false,
            shuffleOptions: false,
            detectTabSwitch: false,
            disableCopyPaste: false,
            ...(opts.requireQueue ?? {}),
            requireQueue: opts.requireQueue !== undefined,
            requireSingleActiveDevice: opts.requireSingleActiveDevice ?? false,
            showResultImmediately: true,
          },
          retakePolicy: "unlimited",
          scoreStrategy: "highest",
          maxAttempts: 1,
          interruptionTimePolicy: opts.interruptionTimePolicy ?? "strict",
        },
  );
  const examId = exam.id as string;

  await adminPost(request, baseURL, token, `/api/exams/${examId}/publish`, {});

  const candidate = await createCandidate(request, baseURL, token, unique);
  const extraCandidates: SeededCandidate[] = [];
  for (let i = 0; i < (opts.additionalCandidates ?? 0); i += 1) {
    extraCandidates.push(
      await createCandidate(request, baseURL, token, `${unique}-x${i}`),
    );
  }
  await adminPost(request, baseURL, token, `/api/exams/${examId}/enrollments`, {
    candidateIds: [
      candidate.profileId,
      ...extraCandidates.map((c) => c.profileId),
    ],
  });

  return {
    examId,
    questionId,
    courseId,
    examTitle,
    candidateIds: [
      candidate.profileId,
      ...extraCandidates.map((c) => c.profileId),
    ],
    candidate,
    extraCandidates,
    textResponseQuestionIds,
    objectiveQuestionIds,
  };
}
