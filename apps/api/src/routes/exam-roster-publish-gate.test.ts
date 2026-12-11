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
} from "./attempts/__tests__/attempts.testHelpers.js";

/**
 * Q4-d (ADR-030 D3/D7, #645) — the `requireRosterAdmission` publish gate,
 * sibling of the single-device gate in exam-single-device-publish.test.ts:
 * "enable roster first, then publish" freezes `requireRosterAdmission`, which
 * limits the paper to attachment-free questions. A violating paper is
 * rejected BEFORE anything is frozen, and the rejection names the offending
 * question in the machine `details` — the same wire shape as the
 * single-device rejection, so a client never has to parse the message prose.
 */

const ORIGINAL_PRESET = process.env.PRODUCT_PRESET;
const ORIGINAL_APPEND = process.env.PRODUCT_CAPABILITIES_APPEND;

let ctx: TestContext;

function usePairAppended(): void {
  process.env.PRODUCT_CAPABILITIES_APPEND =
    "admission.roster,attempt.single_device";
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
}

async function seedCourseAndQuestion(): Promise<{
  courseId: string;
  attachedQuestionId: string;
}> {
  const now = new Date();
  const courseId = randomUUID();
  await ctx.db.insert(schema.courses).values({
    id: courseId,
    organizationId: ctx.org.id,
    name: "Roster Publish Gate Course",
    code: `RP-${courseId.slice(0, 4)}`,
    description: "",
    createdAt: now,
    updatedAt: now,
  });
  const attachedQuestionId = randomUUID();
  await ctx.db.insert(schema.questions).values({
    id: attachedQuestionId,
    organizationId: ctx.org.id,
    courseId,
    type: "true_false",
    content: "见附图：1+1=2",
    contentDocument: null,
    answerMode: null,
    options: [],
    standardAnswer: "true",
    attachments: [
      {
        url: "https://files.example.test/chart.png",
        type: "image",
        name: "chart.png",
      },
    ],
    score: 50,
    difficulty: 1,
    tags: [],
    gradingRule: {
      multiSelectScoring: "all_correct_full",
      fillBlankMatchMode: "exact",
    },
    rubric: null,
    createdAt: now,
    updatedAt: now,
  } as never);
  return { courseId, attachedQuestionId };
}

beforeAll(async () => {
  usePairAppended();
  ctx = await buildTestApp(async (fastify) => {
    await fastify.register(courseRoutes);
    await fastify.register(questionRoutes);
    await fastify.register(examRoutes, { prefix: "" });
    await fastify.register(attemptRoutes);
  });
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

describe("Q4-d — requireRosterAdmission publish gate", () => {
  it("rejects an attachment-bearing paper at publish, naming the question in details, and materializes no snapshot", async () => {
    const ids = await seedCourseAndQuestion();
    const created = await ctx.app.inject({
      method: "POST",
      url: "/api/exams",
      payload: buildExamPayload({
        title: `Roster Publish Gate Exam ${randomUUID().slice(0, 8)}`,
        courseId: ids.courseId,
        questionIds: [ids.attachedQuestionId],
        totalScore: 50,
        passingScore: 0,
        controlFlags: {
          ...DEFAULT_CONTROL_FLAGS,
          requireRosterAdmission: true,
        },
      }),
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(created.statusCode, created.body).toBe(201);
    const examId = created.json().id as string;

    const rejected = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/publish`,
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(rejected.statusCode, rejected.body).toBe(400);
    // The same machine shape as the single-device rejection.
    expect(rejected.json().error.details).toEqual({
      questions: [ids.attachedQuestionId],
    });

    const rows = await ctx.db
      .select()
      .from(schema.exams)
      .where(eq(schema.exams.id, examId));
    expect(rows[0]!.status).toBe("draft");
    expect(rows[0]!.questionSnapshot).toEqual([]);
  });
});
