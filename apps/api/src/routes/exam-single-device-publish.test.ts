import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { schema } from "@exam/db/schema/pg";
import { resetRuntimeConfigForTest } from "../config/runtimeConfig.js";
import { resetResolvedProductConfigurationForTest } from "../product/compositionRoot.js";
import { buildTestApp } from "./testHelpers.js";
import type { TestContext } from "./testHelpers.js";
import courseRoutes from "./course.js";
import questionRoutes from "./question.js";
import examRoutes from "./exam.js";
import attemptRoutes from "./attempts.js";
import {
  DEFAULT_CONTROL_FLAGS,
  buildExamPayload,
  ensureCandidateProfile,
  enrollCandidateForExam,
} from "./attempts/__tests__/attempts.testHelpers.js";

/**
 * M-02 (ADR-030 D8 / Q4-d, #645) — `requireSingleActiveDevice` publish
 * validation and freeze:
 *   1. flag=true + question-level attachment → publish rejected, naming the
 *      offending question, DB stays draft with no frozen snapshot;
 *   2. attachment-free paper → publish succeeds, the flag freezes with
 *      controlFlags;
 *   3. published exams cannot change the flag (schedule-only PATCH);
 *   4. the deployment ceiling must admit `attempt.single_device` for the
 *      publish commitment (requireQueue⇒admission.queue paradigm).
 */

const ORIGINAL_PRESET = process.env.PRODUCT_PRESET;
const ORIGINAL_APPEND = process.env.PRODUCT_CAPABILITIES_APPEND;

let ctx: TestContext;
let candidateProfileId: string;

function usePairAppended(): void {
  process.env.PRODUCT_CAPABILITIES_APPEND =
    "admission.roster,attempt.single_device";
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
}

function useDefaultCeiling(): void {
  delete process.env.PRODUCT_CAPABILITIES_APPEND;
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
}

function adminCookies() {
  return { cookies: { "auth-token": ctx.adminToken } };
}

interface SeedIds {
  courseId: string;
  plainQuestionId: string;
  attachedQuestionId: string;
}

async function seedCourseAndQuestions(): Promise<SeedIds> {
  const now = new Date();
  const courseId = randomUUID();
  await ctx.db.insert(schema.courses).values({
    id: courseId,
    organizationId: ctx.org.id,
    name: "Single Device Course",
    code: `SD-${courseId.slice(0, 4)}`,
    description: "",
    createdAt: now,
    updatedAt: now,
  });
  const base = {
    organizationId: ctx.org.id,
    courseId,
    type: "true_false" as const,
    contentDocument: null,
    answerMode: null,
    options: [],
    standardAnswer: "true",
    attachments: [],
    score: 50,
    difficulty: 1,
    tags: [],
    gradingRule: {
      multiSelectScoring: "all_correct_full" as const,
      fillBlankMatchMode: "exact" as const,
    },
    rubric: null,
    createdAt: now,
    updatedAt: now,
  };
  const plainQuestionId = randomUUID();
  await ctx.db.insert(schema.questions).values({
    ...base,
    id: plainQuestionId,
    content: "1+1=2",
  } as never);
  const attachedQuestionId = randomUUID();
  await ctx.db.insert(schema.questions).values({
    ...base,
    id: attachedQuestionId,
    content: "见附图：1+1=2",
    attachments: [
      {
        url: "https://files.example.test/chart.png",
        type: "image",
        name: "chart.png",
      },
    ],
  } as never);
  return { courseId, plainQuestionId, attachedQuestionId };
}

async function createDraftExam(
  ids: SeedIds,
  questionIds: string[],
): Promise<string> {
  const res = await ctx.app.inject({
    method: "POST",
    url: "/api/exams",
    payload: buildExamPayload({
      title: `Single Device Exam ${randomUUID().slice(0, 8)}`,
      courseId: ids.courseId,
      questionIds,
      totalScore: questionIds.length * 50,
      passingScore: 0,
      controlFlags: {
        ...DEFAULT_CONTROL_FLAGS,
        requireSingleActiveDevice: true,
      },
    }),
    ...adminCookies(),
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().id as string;
}

async function publish(examId: string) {
  return ctx.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/publish`,
    ...adminCookies(),
  });
}

async function examRow(examId: string) {
  const rows = await ctx.db
    .select()
    .from(schema.exams)
    .where(eq(schema.exams.id, examId));
  return rows[0]!;
}

beforeAll(async () => {
  usePairAppended();
  ctx = await buildTestApp(async (fastify) => {
    await fastify.register(courseRoutes);
    await fastify.register(questionRoutes);
    await fastify.register(examRoutes, { prefix: "" });
    await fastify.register(attemptRoutes);
  });
  candidateProfileId = await ensureCandidateProfile(ctx);
}, 180_000);

afterAll(async () => {
  await ctx.cleanup();
  if (ORIGINAL_PRESET === undefined) delete process.env.PRODUCT_PRESET;
  else process.env.PRODUCT_PRESET = ORIGINAL_PRESET;
  if (ORIGINAL_APPEND === undefined) {
    delete process.env.PRODUCT_CAPABILITIES_APPEND;
  } else {
    process.env.PRODUCT_CAPABILITIES_APPEND = ORIGINAL_APPEND;
  }
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
});

describe("M-02 — requireSingleActiveDevice publish gate", () => {
  it("rejects an attachment-bearing paper at publish, naming the question, and materializes no snapshot", async () => {
    const ids = await seedCourseAndQuestions();
    const examId = await createDraftExam(ids, [ids.attachedQuestionId]);

    const rejected = await publish(examId);
    expect(rejected.statusCode, rejected.body).toBe(400);
    expect(rejected.json().error.details).toEqual({
      questions: [ids.attachedQuestionId],
    });

    const row = await examRow(examId);
    expect(row.status).toBe("draft");
    expect(row.questionSnapshot).toEqual([]);
  });

  it("publishes an attachment-free paper and freezes the flag; published edits are rejected", async () => {
    const ids = await seedCourseAndQuestions();
    const examId = await createDraftExam(ids, [ids.plainQuestionId]);
    const published = await publish(examId);
    expect(published.statusCode, published.body).toBe(200);

    let row = await examRow(examId);
    expect(row.status).toBe("published");
    expect(row.questionSnapshot).toHaveLength(1);
    expect(
      (row.controlFlags as { requireSingleActiveDevice: boolean })
        .requireSingleActiveDevice,
    ).toBe(true);

    const patch = await ctx.app.inject({
      method: "PATCH",
      url: `/api/exams/${examId}`,
      payload: {
        controlFlags: { requireSingleActiveDevice: false },
      },
      ...adminCookies(),
    });
    expect(patch.statusCode, patch.body).toBeGreaterThanOrEqual(400);
    row = await examRow(examId);
    expect(
      (row.controlFlags as { requireSingleActiveDevice: boolean })
        .requireSingleActiveDevice,
    ).toBe(true);

    // An in-flight attempt created under the frozen policy keeps working:
    // the exam-level freeze is the attempt's policy authority.
    await enrollCandidateForExam(ctx, candidateProfileId, examId);
    const start = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/start`,
      cookies: { "auth-token": ctx.candidateToken },
    });
    expect(start.statusCode, start.body).toBe(201);
    const take = await ctx.app.inject({
      method: "GET",
      url: `/api/candidate/attempts/${start.json().id}/take`,
      cookies: { "auth-token": ctx.candidateToken },
    });
    expect(take.statusCode, take.body).toBe(200);
  });

  it("rejects the publish commitment when the deployment ceiling does not admit attempt.single_device", async () => {
    const ids = await seedCourseAndQuestions();
    const examId = await createDraftExam(ids, [ids.plainQuestionId]);

    useDefaultCeiling();
    try {
      const rejected = await publish(examId);
      expect(rejected.statusCode, rejected.body).toBe(400);
      const row = await examRow(examId);
      expect(row.status).toBe("draft");
    } finally {
      usePairAppended();
    }

    const admitted = await publish(examId);
    expect(admitted.statusCode, admitted.body).toBe(200);
  });
});
