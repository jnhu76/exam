import { describe, expect, it } from "vitest";
import {
  publishExam,
  openExam,
  closeExam,
  archiveExam,
  cancelExam,
  unpublishExam,
  extendExam,
  buildQuestionSnapshot,
  checkAndUpdateExamStatus,
  publishResults,
  type ExamRepository,
} from "./examCommands.js";
import type { Exam, Question, ContentDocumentV1 } from "@exam/domain";
import {
  InvalidStateTransitionError,
  STANDARD_PRODUCT_CONFIGURATION,
  ValidationError,
  plainTextProjection,
  resolveDeploymentProductConfiguration,
} from "@exam/domain";

function makeExam(overrides: Partial<Exam> = {}): Exam {
  return {
    id: "exam-1",
    organizationId: "org-1",
    title: "Test Exam",
    description: "",
    courseId: "course-1",
    status: "draft",
    timingMode: "timed_window",
    durationMinutes: 60,
    openAt: new Date(),
    closeAt: new Date(Date.now() + 86400000),
    passingScore: 60,
    totalScore: 100,
    questionSelectionMode: "manual",
    questionIds: ["q1", "q2"],
    questionSnapshot: [],
    controlFlags: {
      shuffleQuestions: false,
      shuffleOptions: false,
      detectTabSwitch: false,
      disableCopyPaste: false,
      requireQueue: false,
      requireRosterAdmission: false,
      requireSingleActiveDevice: false,
      batchSize: 10,
      batchInterval: 3,
      restrictIp: false,
      requireLockdown: false,
      showResultImmediately: true,
    },
    retakePolicy: "unlimited",
    scoreStrategy: "highest",
    maxAttempts: 1,
    latestStartOffsetMinutes: null,
    minSubmitAfterStartMinutes: null,
    resultPublicationMode: "immediate",
    resultsPublishedAt: null,
    syncStartedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function makeQuestion(id: string, overrides: Partial<Question> = {}): Question {
  return {
    id,
    organizationId: "org-1",
    courseId: "course-1",
    type: "single_choice",
    content: `Question ${id}`,
    contentDocument: null,
    answerMode: null,
    options: [
      { id: "a", content: "A" },
      { id: "b", content: "B" },
    ],
    standardAnswer: "a",
    attachments: [],
    score: 50,
    difficulty: 1,
    tags: [],
    gradingRule: {
      multiSelectScoring: "all_correct_full",
      fillBlankMatchMode: "exact",
    },
    rubric: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

const testQuestions = [makeQuestion("q1"), makeQuestion("q2")];

/**
 * Every publish test in this file runs under the full resolved Standard
 * ceiling: these tests own the publish content/policy/lifecycle contracts,
 * not the deployment composition. The bounded-ceiling counterexamples for
 * the publish freeze gate live in publishCapabilityGate.test.ts.
 */
const STANDARD_DEPLOYMENT = resolveDeploymentProductConfiguration(
  STANDARD_PRODUCT_CONFIGURATION,
);

function makeRepo(initial: Exam): ExamRepository {
  let current = { ...initial };
  return {
    findById(id: string) {
      return id === current.id ? current : null;
    },
    findByIdForUpdate(id: string) {
      return id === current.id ? current : null;
    },
    findByIdForShare(id: string) {
      return id === current.id ? current : null;
    },
    update(_id: string, data: Partial<Exam>) {
      current = { ...current, ...data };
      return current;
    },
  };
}

const RICH_DOC = {
  docVersion: 1 as const,
  type: "doc" as const,
  content: [
    {
      type: "paragraph" as const,
      content: [
        { type: "text" as const, text: "Solve ", marks: ["bold" as const] },
        { type: "inlineMath" as const, latex: "x^2-1=0" },
      ],
    },
  ],
};

function makeRichDoc() {
  return RICH_DOC;
}

describe("examCommands", () => {
  describe("buildQuestionSnapshot", () => {
    it("creates snapshot from questions", () => {
      const snapshot = buildQuestionSnapshot(["q1", "q2"], testQuestions);
      expect(snapshot.length).toBe(2);
      expect(snapshot[0]?.originalQuestionId).toBe("q1");
      expect(snapshot[0]?.content).toBe("Question q1");
      expect(snapshot[0]?.options).toEqual([
        { id: "a", content: "A", contentDocument: null },
        { id: "b", content: "B", contentDocument: null },
      ]);
    });

    it("throws for missing question", () => {
      expect(() =>
        buildQuestionSnapshot(["q1", "missing"], testQuestions),
      ).toThrow(ValidationError);
    });

    it("copies rubric from Question into QuestionSnapshot (text_response)", () => {
      const q = makeQuestion("q-text", {
        type: "text_response",
        content: "阐述",
        options: [],
        standardAnswer: null,
        rubric: "按逻辑完整性、关键概念、论证质量给分",
        score: 20,
      });
      const snapshot = buildQuestionSnapshot(["q-text"], [q]);
      expect(snapshot[0]?.rubric).toBe("按逻辑完整性、关键概念、论证质量给分");
    });

    it("normalizes rubric: null for objective questions", () => {
      const snapshot = buildQuestionSnapshot(["q1"], testQuestions);
      expect(snapshot[0]?.rubric).toBeNull();
    });

    it("freezes rich content document, answer mode, and rich option documents (#301)", () => {
      const doc = makeRichDoc();
      const richQuestion = makeQuestion("q-rich", {
        type: "text_response",
        content: plainTextProjection(doc),
        contentDocument: doc,
        answerMode: "rich",
        options: [],
        standardAnswer: null,
      });
      const snapshot = buildQuestionSnapshot(["q-rich"], [richQuestion]);
      expect(snapshot[0]?.contentDocument).toEqual(doc);
      expect(snapshot[0]?.answerMode).toBe("rich");
      expect(snapshot[0]?.content).toBe(plainTextProjection(doc));
    });
  });

  describe("publishExam", () => {
    it("rejects publish of a rich fill_blank (hard rule, #301)", async () => {
      const richFillBlank = makeQuestion("q-rfb", {
        type: "fill_blank",
        content: "____ + 1 = 2",
        contentDocument: makeRichDoc(),
        options: [],
      });
      const repo = makeRepo(
        makeExam({ questionIds: ["q-rfb"], totalScore: 50, passingScore: 0 }),
      );
      await expect(
        publishExam(repo, "exam-1", [richFillBlank], STANDARD_DEPLOYMENT),
      ).rejects.toThrow(/must not carry rich content/);
    });

    it("rejects publish of answerMode on a non-text_response question (#301)", async () => {
      const wrongMode = makeQuestion("q-mode", {
        type: "single_choice",
        answerMode: "rich",
      });
      const repo = makeRepo(
        makeExam({ questionIds: ["q-mode"], totalScore: 50, passingScore: 0 }),
      );
      await expect(
        publishExam(repo, "exam-1", [wrongMode], STANDARD_DEPLOYMENT),
      ).rejects.toThrow(/answerMode but is not text_response/);
    });

    it("rejects publish when rich content diverges from its projection (#301)", async () => {
      const doc = makeRichDoc();
      const divergent = makeQuestion("q-diverge", {
        type: "text_response",
        content: "stale projection",
        contentDocument: doc,
        answerMode: null,
        options: [],
        standardAnswer: null,
      });
      const repo = makeRepo(
        makeExam({
          questionIds: ["q-diverge"],
          totalScore: 50,
          passingScore: 0,
        }),
      );
      await expect(
        publishExam(repo, "exam-1", [divergent], STANDARD_DEPLOYMENT),
      ).rejects.toThrow(/plainTextProjection/);
    });

    it("rejects publish when a rich OPTION diverges from its projection (#301)", async () => {
      // DB/manual-writer bypass scenario: option.content says one thing while
      // the frozen document renders another. Publish is the freeze gate —
      // fail closed, never auto-repair.
      const doc = makeRichDoc();
      const divergentOption = makeQuestion("q-opt-diverge", {
        type: "single_choice",
        content: "plain prompt",
        contentDocument: null,
        options: [
          { id: "a", content: "A", contentDocument: null },
          // content "A" but the document projects different text.
          { id: "b", content: "A", contentDocument: doc },
        ],
      });
      const repo = makeRepo(
        makeExam({
          questionIds: ["q-opt-diverge"],
          totalScore: 50,
          passingScore: 0,
        }),
      );
      await expect(
        publishExam(repo, "exam-1", [divergentOption], STANDARD_DEPLOYMENT),
      ).rejects.toThrow(/rich option b .*plainTextProjection/s);
    });

    // D5.1: a repository-loaded contentDocument must pass the shared persisted-
    // Rich read authority BEFORE any projection. These fixtures fabricate
    // historical/bypassed rows (the supported write seam canonicalizes, so it
    // can never emit them) and require controlled ValidationErrors, never a
    // TypeError escaping plainTextProjection.
    describe("persisted Rich trust at the publish boundary (#669)", () => {
      function publishRepo(question: Question) {
        return makeRepo(
          makeExam({
            questionIds: [question.id],
            totalScore: question.score,
            passingScore: 0,
          }),
        );
      }

      // Both fixtures deliberately violate the ContentDocumentV1 shape: the
      // cast fabricates what a bypassed/historical DB row looks like — the
      // supported write seam can never emit either.
      const CORRUPT_DOC = {
        docVersion: 1,
        type: "doc",
        // Paragraph missing its inline list: schema-off-grammar, and exactly
        // the shape that used to explode inside plainTextProjection.
        content: [{ type: "paragraph" }],
      } as unknown as ContentDocumentV1;

      const UNSUPPORTED_DOC = {
        docVersion: 2,
        type: "doc",
        content: [],
      } as unknown as ContentDocumentV1;

      // Schema-valid but unnormalized: adjacent unmarked text runs must have
      // merged. Projection is identical pre/post normalization ("ab"), so the
      // rejection below is the canonicality policy itself, not a projection
      // mismatch.
      const NONCANONICAL_DOC = {
        docVersion: 1 as const,
        type: "doc" as const,
        content: [
          {
            type: "paragraph" as const,
            content: [
              { type: "text" as const, text: "a" },
              { type: "text" as const, text: "b" },
            ],
          },
        ],
      };

      it("publishes a canonical rich question whose content matches its projection (R1)", async () => {
        const doc = makeRichDoc();
        const richQuestion = makeQuestion("q-rich-ok", {
          type: "text_response",
          content: plainTextProjection(doc),
          contentDocument: doc,
          answerMode: "rich",
          options: [],
          standardAnswer: null,
          rubric: "按要点给分",
        });
        const repo = publishRepo(richQuestion);
        const result = await publishExam(
          repo,
          "exam-1",
          [richQuestion],
          STANDARD_DEPLOYMENT,
        );
        expect(result.status).toBe("published");
      });

      // R2/R3/R4/R5: two trust states × two rich slots (question document /
      // option document). Same classifier path and same exception shape at
      // both slots, so state parity is table-driven; R6/R8 below are the
      // distinct-behavior counterexamples that stay standalone.
      it.each([
        ["corrupt", CORRUPT_DOC, /corrupt/],
        ["unsupported_version", UNSUPPORTED_DOC, /unsupported docVersion/],
      ])(
        "rejects a %s persisted document at the freeze gate with ValidationError in both rich slots (R2/R3 question, R4/R5 option)",
        async (_state, badDoc, message) => {
          const badQuestion = makeQuestion("q-doc-bad", {
            type: "text_response",
            content: "Solve ",
            contentDocument: badDoc,
            answerMode: "rich",
            options: [],
            standardAnswer: null,
          });
          await expect(
            publishExam(
              publishRepo(badQuestion),
              "exam-1",
              [badQuestion],
              STANDARD_DEPLOYMENT,
            ),
          ).rejects.toThrow(ValidationError);
          await expect(
            publishExam(
              publishRepo(badQuestion),
              "exam-1",
              [badQuestion],
              STANDARD_DEPLOYMENT,
            ),
          ).rejects.toThrow(message);

          const badOptionQuestion = makeQuestion("q-opt-bad", {
            type: "single_choice",
            content: "plain prompt",
            contentDocument: null,
            options: [
              { id: "a", content: "A", contentDocument: null },
              { id: "b", content: "B", contentDocument: badDoc },
            ],
          });
          await expect(
            publishExam(
              publishRepo(badOptionQuestion),
              "exam-1",
              [badOptionQuestion],
              STANDARD_DEPLOYMENT,
            ),
          ).rejects.toThrow(ValidationError);
          await expect(
            publishExam(
              publishRepo(badOptionQuestion),
              "exam-1",
              [badOptionQuestion],
              STANDARD_DEPLOYMENT,
            ),
          ).rejects.toThrow(message);
        },
      );

      it("never falls back to the stored content string when the document is corrupt (R6)", async () => {
        const fallback = makeQuestion("q-fallback", {
          type: "text_response",
          // A plausible plain projection that a Plain fallback would accept.
          content: "apparently valid fallback text",
          contentDocument: CORRUPT_DOC,
          answerMode: "rich",
          options: [],
          standardAnswer: null,
        });
        await expect(
          publishExam(
            publishRepo(fallback),
            "exam-1",
            [fallback],
            STANDARD_DEPLOYMENT,
          ),
        ).rejects.toThrow(/corrupt/);
      });

      it("rejects a schema-valid but noncanonical document at the freeze gate even when its projection matches (R8)", async () => {
        const noncanonical = makeQuestion("q-noncanon", {
          type: "text_response",
          // Deliberately the projection of the RAW document: the rejection
          // must come from the canonicality policy, not the projection
          // invariant.
          content: plainTextProjection(NONCANONICAL_DOC),
          contentDocument: NONCANONICAL_DOC,
          answerMode: "rich",
          options: [],
          standardAnswer: null,
          rubric: "按要点给分",
        });
        await expect(
          publishExam(
            publishRepo(noncanonical),
            "exam-1",
            [noncanonical],
            STANDARD_DEPLOYMENT,
          ),
        ).rejects.toThrow(/not canonical Rich/);
      });
    });

    it("transitions draft → published", async () => {
      const repo = makeRepo(makeExam());
      const result = await publishExam(
        repo,
        "exam-1",
        testQuestions,
        STANDARD_DEPLOYMENT,
      );
      expect(result.status).toBe("published");
    });

    // ── Phase A (#291): publish is the freeze gate for timing modes ──
    it("publishes a deadline-mode draft (null duration, closeAt kept)", async () => {
      const repo = makeRepo(
        makeExam({ timingMode: "deadline", durationMinutes: null }),
      );
      const result = await publishExam(
        repo,
        "exam-1",
        testQuestions,
        STANDARD_DEPLOYMENT,
      );
      expect(result.status).toBe("published");
      expect(result.timingMode).toBe("deadline");
    });

    it("publishes an untimed draft (null duration, null closeAt)", async () => {
      const repo = makeRepo(
        makeExam({
          timingMode: "untimed",
          durationMinutes: null,
          closeAt: null,
        }),
      );
      const result = await publishExam(
        repo,
        "exam-1",
        testQuestions,
        STANDARD_DEPLOYMENT,
      );
      expect(result.status).toBe("published");
      expect(result.timingMode).toBe("untimed");
    });

    it("rejects publish of a timed_sync draft (latent mode)", async () => {
      const repo = makeRepo(
        makeExam({
          timingMode: "timed_sync",
          durationMinutes: null,
          closeAt: null,
        }),
      );
      await expect(
        publishExam(repo, "exam-1", testQuestions, STANDARD_DEPLOYMENT),
      ).rejects.toThrow(/timed_sync/);
    });

    // EXSEM-019: `random` selection is reserved vocabulary — readable in
    // storage/enum terms but never publishable (the gate requires manual).
    it("rejects publish of a random-selection draft (latent mode)", async () => {
      const repo = makeRepo(makeExam({ questionSelectionMode: "random" }));
      await expect(
        publishExam(repo, "exam-1", testQuestions, STANDARD_DEPLOYMENT),
      ).rejects.toThrow(/random|manual/i);
    });

    // #1039 (R-T2-1): a historically persisted duplicate in questionIds
    // (the write boundary now rejects duplicates, but pre-fix rows exist)
    // must fail closed at the freeze boundary. The duplicate sum (50+50)
    // deliberately matches totalScore so ONLY the uniqueness guard rejects —
    // proving the snapshot is not frozen via the totalScore check by accident.
    it("rejects publish of a draft whose persisted questionIds contain duplicates", async () => {
      const dirty = makeExam({
        questionIds: ["q1", "q1"],
        totalScore: 100,
      });
      let persisted = { ...dirty };
      const repo: ExamRepository = {
        findById: (id: string) => (id === persisted.id ? persisted : null),
        findByIdForUpdate: (id: string) =>
          id === persisted.id ? persisted : null,
        findByIdForShare: (id: string) =>
          id === persisted.id ? persisted : null,
        update: (_id: string, data: Partial<Exam>) => {
          persisted = { ...persisted, ...data };
          return persisted;
        },
      };
      await expect(
        publishExam(repo, "exam-1", testQuestions, STANDARD_DEPLOYMENT),
      ).rejects.toThrow(/duplicate/i);
      // No half-frozen snapshot: the exam stays a draft with an empty
      // snapshot after the rejection.
      expect(persisted.status).toBe("draft");
      expect(persisted.questionSnapshot).toEqual([]);
    });

    it("captures questionSnapshot with real data", async () => {
      const repo = makeRepo(makeExam());
      const result = await publishExam(
        repo,
        "exam-1",
        testQuestions,
        STANDARD_DEPLOYMENT,
      );
      expect(result.questionSnapshot.length).toBe(2);
      expect(result.questionSnapshot[0]?.content).toBe("Question q1");
      expect(result.questionSnapshot[0]?.standardAnswer).toBe("a");
    });

    it("throws for non-existent exam", async () => {
      const repo = makeRepo(makeExam());
      await expect(
        publishExam(repo, "nonexistent", testQuestions, STANDARD_DEPLOYMENT),
      ).rejects.toThrow(ValidationError);
    });

    it("throws for invalid transition (published → published)", async () => {
      const repo = makeRepo(makeExam({ status: "published" }));
      await expect(
        publishExam(repo, "exam-1", testQuestions, STANDARD_DEPLOYMENT),
      ).rejects.toThrow(InvalidStateTransitionError);
    });

    it("throws when no questions", async () => {
      const repo = makeRepo(makeExam({ questionIds: [] }));
      await expect(
        publishExam(repo, "exam-1", testQuestions, STANDARD_DEPLOYMENT),
      ).rejects.toThrow(ValidationError);
    });

    it("publishes when passingScore is 0 (zero-pass valid)", async () => {
      const repo = makeRepo(makeExam({ passingScore: 0 }));
      const result = await publishExam(
        repo,
        "exam-1",
        testQuestions,
        STANDARD_DEPLOYMENT,
      );
      expect(result.status).toBe("published");
      expect(result.passingScore).toBe(0);
    });

    // P7-M1: passingScore >= 0 is a shape invariant owned by the Zod
    // contract + DB CHECK, not the engine. publishExam no longer re-checks the
    // lower bound; it validates the cross-field relationship (passing <= total)
    // via the canonical validator. A negative passingScore that somehow reached
    // the engine would still satisfy passing<=total, so publish trusts the
    // upstream shape boundary. See docs/contracts/exam-policy-authority.md §9/§10.

    it("throws when passingScore exceeds effective question total", async () => {
      const repo = makeRepo(makeExam({ passingScore: 101, totalScore: 100 }));
      await expect(
        publishExam(repo, "exam-1", testQuestions, STANDARD_DEPLOYMENT),
      ).rejects.toThrow(/passing score cannot exceed total score/i);
    });

    // ── P7-M1: publish revalidation of stale/invalid drafts ─────────
    // Publish is the freeze/acceptance gate: it must reject a draft whose
    // policy is invalid even when the bad combination could only have reached
    // the row via historical/stale data (create/update reject it earlier).

    it("rejects publish of a stale inverted-window draft", async () => {
      const repo = makeRepo(
        makeExam({
          openAt: new Date("2025-01-02T00:00:00Z"),
          closeAt: new Date("2025-01-01T00:00:00Z"),
        }),
      );
      await expect(
        publishExam(repo, "exam-1", testQuestions, STANDARD_DEPLOYMENT),
      ).rejects.toThrow(/openAt must be before closeAt/i);
    });

    it("rejects publish when durationMinutes <= 0 (no DB CHECK backs it)", async () => {
      for (const durationMinutes of [0, -30]) {
        const repo = makeRepo(makeExam({ durationMinutes }));
        await expect(
          publishExam(repo, "exam-1", testQuestions, STANDARD_DEPLOYMENT),
        ).rejects.toThrow(/duration must be positive/i);
      }
    });

    it("rejects publish of a stale strict policy carrying caps", async () => {
      const repo = makeRepo(
        makeExam({
          interruptionTimePolicy: "strict",
          interruptionGracePerIncidentSeconds: 120,
          interruptionGracePerAttemptSeconds: 300,
        }),
      );
      await expect(
        publishExam(repo, "exam-1", testQuestions, STANDARD_DEPLOYMENT),
      ).rejects.toThrow(/require null caps/i);
    });

    it("rejects publish when retakePolicy max_attempts carries maxAttempts < 1", async () => {
      const repo = makeRepo(
        makeExam({ retakePolicy: "max_attempts", maxAttempts: 0 }),
      );
      await expect(
        publishExam(repo, "exam-1", testQuestions, STANDARD_DEPLOYMENT),
      ).rejects.toThrow(/max_attempts.*requires maxAttempts/i);
    });

    // ── #516 product truthfulness: unsupported control flags ───────
    // A historical/stale row may carry flags the runtime never enforced
    // (create/update reject them now). The row stays readable, but publish
    // — the authority/freeze boundary — must fail closed: it can never turn
    // the unsupported flags into a newly authoritative published promise.
    it("rejects publish of a stale row carrying unsupported control flags", async () => {
      const stale = makeExam({
        controlFlags: {
          ...makeExam().controlFlags,
          detectTabSwitch: true,
          requireLockdown: true,
        },
      });
      const repo = makeRepo(stale);
      await expect(
        publishExam(repo, "exam-1", testQuestions, STANDARD_DEPLOYMENT),
      ).rejects.toThrow(/not currently supported/i);
      // The rejection never rewrites the row: historical data stays readable,
      // verbatim (no silent true→false coercion).
      const reread = await repo.findById("exam-1");
      expect(reread?.controlFlags).toEqual(stale.controlFlags);
    });

    // ── P3-L0-5: publish validation ───────────────────────────────

    it("rejects text_response publish when rubric is null", async () => {
      const repo = makeRepo(
        makeExam({ questionIds: ["q-text"], totalScore: 20, passingScore: 10 }),
      );
      const textQ = makeQuestion("q-text", {
        type: "text_response",
        content: "阐述",
        options: [],
        standardAnswer: null,
        rubric: null,
        score: 20,
      });
      await expect(
        publishExam(repo, "exam-1", [textQ], STANDARD_DEPLOYMENT),
      ).rejects.toThrow(/rubric/i);
    });

    it("rejects text_response publish when rubric is a placeholder ('暂无')", async () => {
      const repo = makeRepo(
        makeExam({ questionIds: ["q-text"], totalScore: 20, passingScore: 10 }),
      );
      const textQ = makeQuestion("q-text", {
        type: "text_response",
        content: "阐述",
        options: [],
        standardAnswer: null,
        rubric: "暂无",
        score: 20,
      });
      await expect(
        publishExam(repo, "exam-1", [textQ], STANDARD_DEPLOYMENT),
      ).rejects.toThrow(/rubric/i);
    });

    // ── P2 authoring closeout: text_response publish clarity + freeze ──
    // The publish reject message must name the offending question id so an
    // admin authoring several text_response items can locate the one missing
    // a rubric; and the snapshot must freeze the optional reference answer
    // exactly as authored, independent of later live-question edits.

    it("names the offending question id in the text_response rubric reject message", async () => {
      const repo = makeRepo(
        makeExam({
          questionIds: ["q-text-7"],
          totalScore: 20,
          passingScore: 10,
        }),
      );
      const textQ = makeQuestion("q-text-7", {
        type: "text_response",
        content: "阐述",
        options: [],
        standardAnswer: null,
        rubric: "",
        score: 20,
      });
      await expect(
        publishExam(repo, "exam-1", [textQ], STANDARD_DEPLOYMENT),
      ).rejects.toThrow(/q-text-7/);
    });

    it("freezes the optional text_response reference answer into the snapshot", async () => {
      const repo = makeRepo(
        makeExam({ questionIds: ["q-text"], totalScore: 20, passingScore: 10 }),
      );
      const textQ = makeQuestion("q-text", {
        type: "text_response",
        content: "阐述",
        options: [],
        standardAnswer: "参考要点一\n参考要点二",
        rubric: "按论证完整性给分",
        score: 20,
      });
      const result = await publishExam(
        repo,
        "exam-1",
        [textQ],
        STANDARD_DEPLOYMENT,
      );
      expect(result.status).toBe("published");
      expect(result.questionSnapshot[0]?.standardAnswer).toBe(
        "参考要点一\n参考要点二",
      );
      expect(result.questionSnapshot[0]?.rubric).toBe("按论证完整性给分");
    });

    it("snapshot stays frozen when the live text_response is edited after publish", async () => {
      const repo = makeRepo(
        makeExam({ questionIds: ["q-text"], totalScore: 20, passingScore: 10 }),
      );
      const textQ = makeQuestion("q-text", {
        type: "text_response",
        content: "阐述（原稿）",
        options: [],
        standardAnswer: "原始参考答案",
        rubric: "原始评分标准",
        score: 20,
      });
      const published = await publishExam(
        repo,
        "exam-1",
        [textQ],
        STANDARD_DEPLOYMENT,
      );
      const frozen = published.questionSnapshot[0];

      // Simulate a post-publish live edit: content, rubric, and reference
      // answer all change on the live Question row.
      const editedLive = makeQuestion("q-text", {
        type: "text_response",
        content: "阐述（修改稿）",
        options: [],
        standardAnswer: "修改后的参考答案",
        rubric: "修改后的评分标准",
        score: 20,
      });
      const rebuilt = buildQuestionSnapshot(["q-text"], [editedLive]);

      // The persisted (frozen) snapshot from publish is unchanged by the
      // live edit; only a fresh buildQuestionSnapshot would reflect edits.
      expect(frozen?.rubric).toBe("原始评分标准");
      expect(frozen?.standardAnswer).toBe("原始参考答案");
      expect(frozen?.content).toBe("阐述（原稿）");
      expect(rebuilt[0]?.rubric).toBe("修改后的评分标准");
      expect(rebuilt[0]?.standardAnswer).toBe("修改后的参考答案");
    });

    it("accepts text_response publish when rubric is non-empty", async () => {
      const repo = makeRepo(
        makeExam({ questionIds: ["q-text"], totalScore: 20, passingScore: 10 }),
      );
      const textQ = makeQuestion("q-text", {
        type: "text_response",
        content: "阐述",
        options: [],
        standardAnswer: null,
        rubric: "按逻辑完整性、关键概念、论证质量给分",
        score: 20,
      });
      const result = await publishExam(
        repo,
        "exam-1",
        [textQ],
        STANDARD_DEPLOYMENT,
      );
      expect(result.status).toBe("published");
      expect(result.questionSnapshot[0]?.rubric).toBe(
        "按逻辑完整性、关键概念、论证质量给分",
      );
    });

    it("rejects auto-question (single_choice) publish when standardAnswer is null", async () => {
      const repo = makeRepo(
        makeExam({ questionIds: ["q-auto"], totalScore: 50, passingScore: 25 }),
      );
      const autoQ = makeQuestion("q-auto", {
        type: "single_choice",
        standardAnswer: null,
        score: 50,
      });
      await expect(
        publishExam(repo, "exam-1", [autoQ], STANDARD_DEPLOYMENT),
      ).rejects.toThrow(/standardAnswer/i);
    });

    it("rejects auto-question publish when standardAnswer is a placeholder ('暂无')", async () => {
      const repo = makeRepo(
        makeExam({ questionIds: ["q-auto"], totalScore: 50, passingScore: 25 }),
      );
      const autoQ = makeQuestion("q-auto", {
        type: "single_choice",
        standardAnswer: "暂无",
        score: 50,
      });
      await expect(
        publishExam(repo, "exam-1", [autoQ], STANDARD_DEPLOYMENT),
      ).rejects.toThrow(/standardAnswer/i);
    });
  });

  describe("openExam", () => {
    it("transitions published → open", async () => {
      const repo = makeRepo(makeExam({ status: "published" }));
      const result = await openExam(repo, "exam-1");
      expect(result.status).toBe("open");
    });

    it("throws for draft → open", async () => {
      const repo = makeRepo(makeExam({ status: "draft" }));
      await expect(openExam(repo, "exam-1")).rejects.toThrow(
        InvalidStateTransitionError,
      );
    });
  });

  describe("closeExam", () => {
    it("transitions open → closed", async () => {
      const repo = makeRepo(makeExam({ status: "open" }));
      const result = await closeExam(repo, "exam-1");
      expect(result.status).toBe("closed");
    });

    it("throws for published → closed", async () => {
      const repo = makeRepo(makeExam({ status: "published" }));
      await expect(closeExam(repo, "exam-1")).rejects.toThrow(
        InvalidStateTransitionError,
      );
    });

    // ADR-005 Slice 1 / review decision #2: close is idempotent for `closed`.
    // `closed -> closed` is a no-op returning the current exam, NOT a
    // transition error. The route layer suppresses the duplicate audit.
    it("is idempotent: closed → closed returns the exam unchanged", async () => {
      const repo = makeRepo(makeExam({ status: "closed" }));
      const result = await closeExam(repo, "exam-1");
      expect(result.status).toBe("closed");
    });

    it("throws for draft → closed", async () => {
      const repo = makeRepo(makeExam({ status: "draft" }));
      await expect(closeExam(repo, "exam-1")).rejects.toThrow(
        InvalidStateTransitionError,
      );
    });

    it("throws for archived → closed", async () => {
      const repo = makeRepo(makeExam({ status: "archived" }));
      await expect(closeExam(repo, "exam-1")).rejects.toThrow(
        InvalidStateTransitionError,
      );
    });
  });

  describe("archiveExam", () => {
    it("transitions closed → archived", async () => {
      const repo = makeRepo(makeExam({ status: "closed" }));
      const result = await archiveExam(repo, "exam-1");
      expect(result.status).toBe("archived");
    });

    it("transitions published → archived", async () => {
      const repo = makeRepo(makeExam({ status: "published" }));
      const result = await archiveExam(repo, "exam-1");
      expect(result.status).toBe("archived");
    });

    it("throws for draft → archived", async () => {
      const repo = makeRepo(makeExam({ status: "draft" }));
      await expect(archiveExam(repo, "exam-1")).rejects.toThrow(
        InvalidStateTransitionError,
      );
    });

    it("throws for open → archived", async () => {
      const repo = makeRepo(makeExam({ status: "open" }));
      await expect(archiveExam(repo, "exam-1")).rejects.toThrow(
        InvalidStateTransitionError,
      );
    });
  });

  describe("unpublishExam", () => {
    it("transitions published -> draft", async () => {
      const repo = makeRepo(makeExam({ status: "published" }));
      const result = await unpublishExam(repo, "exam-1");
      expect(result.status).toBe("draft");
    });

    it("throws for draft -> draft (noop rejected)", async () => {
      const repo = makeRepo(makeExam({ status: "draft" }));
      await expect(unpublishExam(repo, "exam-1")).rejects.toThrow(
        InvalidStateTransitionError,
      );
    });

    it("throws for open -> draft", async () => {
      const repo = makeRepo(makeExam({ status: "open" }));
      await expect(unpublishExam(repo, "exam-1")).rejects.toThrow(
        InvalidStateTransitionError,
      );
    });

    it("throws for closed/archived -> draft", async () => {
      const repo = makeRepo(makeExam({ status: "closed" }));
      await expect(unpublishExam(repo, "exam-1")).rejects.toThrow(
        InvalidStateTransitionError,
      );
    });
  });

  describe("cancelExam", () => {
    it("transitions published -> canceled", async () => {
      const repo = makeRepo(makeExam({ status: "published" }));
      const result = await cancelExam(repo, "exam-1");
      expect(result.status).toBe("canceled");
    });

    it("transitions open -> canceled", async () => {
      const repo = makeRepo(makeExam({ status: "open" }));
      const result = await cancelExam(repo, "exam-1");
      expect(result.status).toBe("canceled");
    });

    it("throws for draft -> canceled", async () => {
      const repo = makeRepo(makeExam({ status: "draft" }));
      await expect(cancelExam(repo, "exam-1")).rejects.toThrow(
        InvalidStateTransitionError,
      );
    });

    it("throws for closed -> canceled", async () => {
      const repo = makeRepo(makeExam({ status: "closed" }));
      await expect(cancelExam(repo, "exam-1")).rejects.toThrow(
        InvalidStateTransitionError,
      );
    });

    it("throws for canceled -> canceled (already canceled)", async () => {
      const repo = makeRepo(makeExam({ status: "canceled" }));
      await expect(cancelExam(repo, "exam-1")).rejects.toThrow(
        InvalidStateTransitionError,
      );
    });

    it("throws for archived -> canceled", async () => {
      const repo = makeRepo(makeExam({ status: "archived" }));
      await expect(cancelExam(repo, "exam-1")).rejects.toThrow(
        InvalidStateTransitionError,
      );
    });
  });

  describe("archiveExam canceled", () => {
    it("transitions canceled -> archived", async () => {
      const repo = makeRepo(makeExam({ status: "canceled" }));
      const result = await archiveExam(repo, "exam-1");
      expect(result.status).toBe("archived");
    });
  });

  describe("extendExam", () => {
    const futureClose = new Date(Date.now() + 3600_000);
    const baseExam = (status: string) =>
      makeExam({ status: status as never, closeAt: futureClose });

    it("extends an open exam's closeAt by extendMinutes", async () => {
      const repo = makeRepo(baseExam("open"));
      const result = await extendExam(repo, "exam-1", 15);
      expect(result.status).toBe("open");
      expect(result.closeAt).not.toBeNull();
      expect(new Date(result.closeAt!).getTime()).toBeGreaterThan(
        futureClose.getTime(),
      );
    });

    it("throws for non-open states", async () => {
      for (const status of [
        "draft",
        "published",
        "closed",
        "canceled",
        "archived",
      ]) {
        const repo = makeRepo(baseExam(status));
        await expect(extendExam(repo, "exam-1", 15)).rejects.toThrow(
          InvalidStateTransitionError,
        );
      }
    });

    it("throws for non-positive extendMinutes", async () => {
      const repo = makeRepo(baseExam("open"));
      await expect(extendExam(repo, "exam-1", 0)).rejects.toThrow(
        ValidationError,
      );
      await expect(extendExam(repo, "exam-1", -5)).rejects.toThrow(
        ValidationError,
      );
    });
  });

  describe("checkAndUpdateExamStatus", () => {
    it("transitions published → open when now >= openAt", async () => {
      const openAt = new Date("2025-01-01T10:00:00Z");
      const closeAt = new Date("2025-01-01T12:00:00Z");
      const repo = makeRepo(makeExam({ status: "published", openAt, closeAt }));
      const now = new Date("2025-01-01T10:00:00Z");
      const result = await checkAndUpdateExamStatus(repo, "exam-1", now);
      expect(result?.exam.status).toBe("open");
      expect(result?.transition).toBe("open");
    });

    it("transitions open → closed when now >= closeAt", async () => {
      const openAt = new Date("2025-01-01T10:00:00Z");
      const closeAt = new Date("2025-01-01T12:00:00Z");
      const repo = makeRepo(makeExam({ status: "open", openAt, closeAt }));
      const now = new Date("2025-01-01T12:00:00Z");
      const result = await checkAndUpdateExamStatus(repo, "exam-1", now);
      expect(result?.exam.status).toBe("closed");
      expect(result?.transition).toBe("closed");
    });

    it("does not transition published when now < openAt", async () => {
      const openAt = new Date("2025-01-01T10:00:00Z");
      const closeAt = new Date("2025-01-01T12:00:00Z");
      const repo = makeRepo(makeExam({ status: "published", openAt, closeAt }));
      const now = new Date("2025-01-01T09:59:59Z");
      const result = await checkAndUpdateExamStatus(repo, "exam-1", now);
      expect(result?.exam.status).toBe("published");
      expect(result?.transition).toBeUndefined();
    });

    it("does not auto-open a timed_sync exam at openAt (the operator start owns open)", async () => {
      const openAt = new Date("2025-01-01T10:00:00Z");
      const closeAt = new Date("2025-01-01T12:00:00Z");
      const repo = makeRepo(
        makeExam({
          status: "published",
          timingMode: "timed_sync",
          syncStartedAt: null,
          openAt,
          closeAt,
        }),
      );
      const now = new Date("2025-01-01T10:30:00Z");
      const result = await checkAndUpdateExamStatus(repo, "exam-1", now);
      expect(result?.exam.status).toBe("published");
      expect(result?.transition).toBeUndefined();
    });

    it("still auto-closes an open timed_sync exam at closeAt", async () => {
      const openAt = new Date("2025-01-01T10:00:00Z");
      const closeAt = new Date("2025-01-01T12:00:00Z");
      const repo = makeRepo(
        makeExam({
          status: "open",
          timingMode: "timed_sync",
          syncStartedAt: new Date("2025-01-01T10:05:00Z"),
          openAt,
          closeAt,
        }),
      );
      const now = new Date("2025-01-01T12:00:00Z");
      const result = await checkAndUpdateExamStatus(repo, "exam-1", now);
      expect(result?.exam.status).toBe("closed");
      expect(result?.transition).toBe("closed");
    });

    it("does not transition open when now < closeAt", async () => {
      const openAt = new Date("2025-01-01T10:00:00Z");
      const closeAt = new Date("2025-01-01T12:00:00Z");
      const repo = makeRepo(makeExam({ status: "open", openAt, closeAt }));
      const now = new Date("2025-01-01T11:59:59Z");
      const result = await checkAndUpdateExamStatus(repo, "exam-1", now);
      expect(result?.exam.status).toBe("open");
      expect(result?.transition).toBeUndefined();
    });

    it("does not transition draft exam", async () => {
      const openAt = new Date("2025-01-01T10:00:00Z");
      const closeAt = new Date("2025-01-01T12:00:00Z");
      const repo = makeRepo(makeExam({ status: "draft", openAt, closeAt }));
      const now = new Date("2025-01-01T11:00:00Z");
      const result = await checkAndUpdateExamStatus(repo, "exam-1", now);
      expect(result?.exam.status).toBe("draft");
      expect(result?.transition).toBeUndefined();
    });

    it("does not transition closed exam", async () => {
      const openAt = new Date("2025-01-01T10:00:00Z");
      const closeAt = new Date("2025-01-01T12:00:00Z");
      const repo = makeRepo(makeExam({ status: "closed", openAt, closeAt }));
      const now = new Date("2025-01-01T13:00:00Z");
      const result = await checkAndUpdateExamStatus(repo, "exam-1", now);
      expect(result?.exam.status).toBe("closed");
      expect(result?.transition).toBeUndefined();
    });

    it("does not transition archived exam", async () => {
      const openAt = new Date("2025-01-01T10:00:00Z");
      const closeAt = new Date("2025-01-01T12:00:00Z");
      const repo = makeRepo(makeExam({ status: "archived", openAt, closeAt }));
      const now = new Date("2025-01-01T11:00:00Z");
      const result = await checkAndUpdateExamStatus(repo, "exam-1", now);
      expect(result?.exam.status).toBe("archived");
      expect(result?.transition).toBeUndefined();
    });

    it("returns null when not found", async () => {
      const repo = makeRepo(makeExam());
      const result = await checkAndUpdateExamStatus(
        repo,
        "nonexistent",
        new Date(),
      );
      expect(result).toBeNull();
    });

    it("idempotent: second call after transition returns same status with no transition", async () => {
      const openAt = new Date("2025-01-01T10:00:00Z");
      const closeAt = new Date("2025-01-01T12:00:00Z");
      const repo = makeRepo(makeExam({ status: "published", openAt, closeAt }));
      const now = new Date("2025-01-01T10:00:00Z");
      const first = await checkAndUpdateExamStatus(repo, "exam-1", now);
      expect(first?.exam.status).toBe("open");
      expect(first?.transition).toBe("open");
      const second = await checkAndUpdateExamStatus(repo, "exam-1", now);
      expect(second?.exam.status).toBe("open");
      expect(second?.transition).toBeUndefined();
    });

    it("transitions published → open → closed in one call when past closeAt", async () => {
      const openAt = new Date("2025-01-01T10:00:00Z");
      const closeAt = new Date("2025-01-01T12:00:00Z");
      const repo = makeRepo(makeExam({ status: "published", openAt, closeAt }));
      const now = new Date("2025-01-01T13:00:00Z");
      const result = await checkAndUpdateExamStatus(repo, "exam-1", now);
      expect(result?.exam.status).toBe("closed");
      expect(result?.transition).toBe("closed");
    });
  });

  // P2D-J5a: publishResults unit coverage. Mirrors the route integration
  // tests but isolates the pure engine logic from the DB/HTTP layer.
  describe("publishResults", () => {
    const publishTime = new Date("2025-06-01T10:00:00Z");

    it("sets resultsPublishedAt on a published exam and reports alreadyPublished=false", async () => {
      const repo = makeRepo(
        makeExam({ status: "published", resultsPublishedAt: null }),
      );
      const result = await publishResults(repo, "exam-1", publishTime);
      expect(result.exam.resultsPublishedAt).toBe(publishTime);
      expect(result.alreadyPublished).toBe(false);
    });

    it("accepts open and closed states", async () => {
      for (const status of ["open", "closed"] as const) {
        const repo = makeRepo(makeExam({ status, resultsPublishedAt: null }));
        const result = await publishResults(repo, "exam-1", publishTime);
        expect(result.exam.resultsPublishedAt).toBe(publishTime);
        expect(result.alreadyPublished).toBe(false);
      }
    });

    it("is idempotent: a repeat call returns alreadyPublished=true and leaves the timestamp unchanged", async () => {
      const firstAt = new Date("2025-06-01T10:00:00Z");
      const repo = makeRepo(
        makeExam({ status: "published", resultsPublishedAt: firstAt }),
      );
      const result = await publishResults(
        repo,
        "exam-1",
        new Date("2025-07-01T10:00:00Z"),
      );
      expect(result.exam.resultsPublishedAt).toBe(firstAt);
      expect(result.alreadyPublished).toBe(true);
    });

    it("rejects draft, canceled, and archived states with InvalidStateTransitionError", async () => {
      for (const status of ["draft", "canceled", "archived"] as const) {
        const repo = makeRepo(makeExam({ status }));
        await expect(
          publishResults(repo, "exam-1", publishTime),
        ).rejects.toThrow(InvalidStateTransitionError);
      }
    });

    it("throws ValidationError when the exam does not exist", async () => {
      const repo = makeRepo(makeExam());
      await expect(
        publishResults(repo, "missing", publishTime),
      ).rejects.toThrow(ValidationError);
    });
  });
});
