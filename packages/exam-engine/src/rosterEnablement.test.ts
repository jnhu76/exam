import { describe, expect, it } from "vitest";
import {
  MINIMAL_PRODUCT_CONFIGURATION,
  STANDARD_PRODUCT_CONFIGURATION,
  SUPPORTED_PRODUCT_CAPABILITIES,
  resolveDeploymentProductConfiguration,
  type Exam,
  type ProductCapabilityId,
  type Question,
  type QuestionSnapshot,
  type ResolvedProductConfiguration,
  ValidationError,
} from "@exam/domain";
import {
  assertRosterEnablementOnFrozenSnapshot,
  findRosterAttachmentViolations,
} from "./rosterEnablement.js";
import { publishExam, type ExamRepository } from "./examCommands.js";

/**
 * ADR-030 D3/D8 + Q4-d (#645): the two enablement ORDERS both judge the
 * ACTUAL paper —
 *   1. "enable roster first, then publish": `publishExam` rejects a
 *      roster-enabled draft whose material carries question-level
 *      attachments, and derives the roster pair
 *      (admission.roster + attempt.single_device) against the deployment
 *      ceiling exactly like requireQueue⇒admission.queue;
 *   2. "enable roster on a published paper": the enablement command judges
 *      the ALREADY-FROZEN snapshot (assertRosterEnablementOnFrozenSnapshot).
 * Ordinary account exams (requireRosterAdmission=false) keep the current
 * attachment rules in every scenario.
 */

function makeExam(overrides: Partial<Exam> = {}): Exam {
  return {
    id: "exam-1",
    organizationId: "org-1",
    title: "Roster Exam",
    description: "",
    courseId: "course-1",
    status: "draft",
    timingMode: "timed_window",
    durationMinutes: 60,
    openAt: new Date(),
    closeAt: new Date(Date.now() + 86_400_000),
    passingScore: 0,
    totalScore: 50,
    questionSelectionMode: "manual",
    questionIds: ["q1"],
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

function makeSnapshot(
  id: string,
  attachments: QuestionSnapshot["attachments"],
): QuestionSnapshot {
  return {
    originalQuestionId: id,
    type: "single_choice",
    content: `Question ${id}`,
    contentDocument: null,
    answerMode: null,
    attachments,
    options: [
      { id: "a", content: "A" },
      { id: "b", content: "B" },
    ],
    standardAnswer: "a",
    score: 50,
    gradingRule: {
      multiSelectScoring: "all_correct_full",
      fillBlankMatchMode: "exact",
    },
    order: 0,
    rubric: null,
  };
}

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

function rosterPairCeiling(): ResolvedProductConfiguration {
  // Standard ⊕ the bootstrap appendix pair (the exact shape the composition
  // root resolves for a deployment that appended the trial pair).
  return resolveDeploymentProductConfiguration({
    ...STANDARD_PRODUCT_CONFIGURATION,
    enabled: [
      ...STANDARD_PRODUCT_CONFIGURATION.enabled,
      "admission.roster",
      "attempt.single_device",
    ],
  });
}

function ceilingWithout(disabled: readonly ProductCapabilityId[]) {
  return resolveDeploymentProductConfiguration({
    preset: "standard",
    revision: 1,
    presentation: "standard",
    enabled: SUPPORTED_PRODUCT_CAPABILITIES.filter(
      (capability) => !disabled.includes(capability),
    ),
  });
}

describe("publishExam roster enablement — forward order (Q4-d)", () => {
  it("rejects a roster-enabled draft with attachment-bearing material, naming the offending questions", async () => {
    const question = makeQuestion("q1", {
      attachments: [
        {
          url: "https://example.com/f.pdf",
          type: "file" as const,
          name: "formula.pdf",
        },
      ],
    });
    const repo = makeRepo(
      makeExam({
        controlFlags: {
          ...makeExam().controlFlags,
          requireRosterAdmission: true,
        },
      }),
    );
    await expect(
      publishExam(repo, "exam-1", [question], rosterPairCeiling()),
    ).rejects.toThrow(/attachment-free.*q1/);
  });

  it("publishes a roster-enabled attachment-free draft under the appended pair ceiling", async () => {
    const question = makeQuestion("q1");
    // Enable roster via the draft's controlFlags (draft-editable), then
    // publish against the appended-pair ceiling.
    const draft = makeExam({
      controlFlags: {
        ...makeExam().controlFlags,
        requireRosterAdmission: true,
      },
    });
    const repo2 = makeRepo(draft);
    const published = await publishExam(
      repo2,
      "exam-1",
      [question],
      rosterPairCeiling(),
    );
    expect(published.status).toBe("published");
    expect(published.controlFlags.requireRosterAdmission).toBe(true);
  });

  it("derives the roster pair against the ceiling: missing admission.roster rejects with the pair named", async () => {
    const question = makeQuestion("q1");
    const exam = makeExam({
      controlFlags: {
        ...makeExam().controlFlags,
        requireRosterAdmission: true,
      },
    });
    await expect(
      publishExam(
        makeRepo(exam),
        "exam-1",
        [question],
        ceilingWithout(["admission.roster", "attempt.single_device"]),
      ),
    ).rejects.toThrow(
      /deployment product ceiling: admission\.roster, attempt\.single_device/,
    );
  });

  it("an ordinary account exam keeps the current attachment rules (attachments publish fine without roster)", async () => {
    const question = makeQuestion("q1", {
      attachments: [
        {
          url: "https://example.com/f.pdf",
          type: "file" as const,
          name: "formula.pdf",
        },
      ],
    });
    const published = await publishExam(
      makeRepo(makeExam()),
      "exam-1",
      [question],
      resolveDeploymentProductConfiguration(STANDARD_PRODUCT_CONFIGURATION),
    );
    expect(published.status).toBe("published");
  });

  it("the pair is judged even on Minimal-appended deployments (both capabilities present)", async () => {
    const question = makeQuestion("q1");
    const minimalWithPair = resolveDeploymentProductConfiguration({
      ...MINIMAL_PRODUCT_CONFIGURATION,
      enabled: [
        ...MINIMAL_PRODUCT_CONFIGURATION.enabled,
        "admission.roster",
        "attempt.single_device",
      ],
    });
    const exam = makeExam({
      controlFlags: {
        ...makeExam().controlFlags,
        requireRosterAdmission: true,
      },
    });
    const published = await publishExam(
      makeRepo(exam),
      "exam-1",
      [question],
      minimalWithPair,
    );
    expect(published.status).toBe("published");
  });
});

describe("roster enablement on a PUBLISHED paper — reverse order (Q4-d)", () => {
  it("findRosterAttachmentViolations lists the frozen-snapshot offenders in order", () => {
    const snapshot = [
      makeSnapshot("q1", []),
      makeSnapshot("q2", [
        { url: "https://e.com/a.pdf", type: "file" as const, name: "a.pdf" },
      ]),
      makeSnapshot("q3", [
        { url: "https://e.com/b.pdf", type: "file" as const, name: "b.pdf" },
      ]),
    ];
    expect(findRosterAttachmentViolations(snapshot)).toEqual(["q2", "q3"]);
    expect(findRosterAttachmentViolations([makeSnapshot("q1", [])])).toEqual(
      [],
    );
  });

  it("assertRosterEnablementOnFrozenSnapshot rejects naming the frozen questions with attachments", () => {
    const exam = makeExam({
      status: "published",
      questionSnapshot: [
        makeSnapshot("q1", []),
        makeSnapshot("q2", [
          { url: "https://e.com/a.pdf", type: "file" as const, name: "a.pdf" },
        ]),
      ],
    });
    expect(() => assertRosterEnablementOnFrozenSnapshot(exam)).toThrow(
      ValidationError,
    );
    expect(() => assertRosterEnablementOnFrozenSnapshot(exam)).toThrow(
      /frozen snapshot questions with attachments: q2/,
    );
  });

  it("passes for an attachment-free frozen snapshot (the publish path guarantees this shape for roster drafts)", () => {
    const exam = makeExam({
      status: "published",
      controlFlags: {
        ...makeExam().controlFlags,
        requireRosterAdmission: true,
      },
      questionSnapshot: [makeSnapshot("q1", [])],
    });
    expect(() => assertRosterEnablementOnFrozenSnapshot(exam)).not.toThrow();
  });
});
