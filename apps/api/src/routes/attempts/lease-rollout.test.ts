import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { schema } from "@exam/db/schema/pg";
import { signJWT } from "@exam/auth/session";
import {
  getRuntimeConfig,
  resetRuntimeConfigForTest,
} from "../../config/runtimeConfig.js";
import { resetResolvedProductConfigurationForTest } from "../../product/compositionRoot.js";
import { buildTestApp } from "../testHelpers.js";
import type { TestContext } from "../testHelpers.js";
import courseRoutes from "../course.js";
import questionRoutes from "../question.js";
import examRoutes from "../exam.js";
import attemptRoutes from "../attempts.js";
import {
  DEFAULT_CONTROL_FLAGS,
  buildExamPayload,
  ensureCandidateProfile,
  enrollCandidateForExam,
} from "./__tests__/attempts.testHelpers.js";

/**
 * M-01 (ADR-030 D7 step 6, review-notes §1.9) — deploy-time in-flight
 * attempts have no lease. Their FIRST protected request must mint one for the
 * current session (the request IS the first holder); a second device must be
 * routed to the authorized takeover flow, never locked out with a 500/404.
 *
 * The test deletes the lease row created by `start` to construct exactly the
 * pre-deployment shape (attempt in_progress, generation 0, zero lease rows).
 */

const ORIGINAL_PRESET = process.env.PRODUCT_PRESET;
const ORIGINAL_APPEND = process.env.PRODUCT_CAPABILITIES_APPEND;

let ctx: TestContext;
let courseId: string;
let questionId: string;
let candidateProfileId: string;

function usePairAppended(): void {
  process.env.PRODUCT_CAPABILITIES_APPEND =
    "admission.roster,attempt.single_device";
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
}

function adminCookies() {
  return { cookies: { "auth-token": ctx.adminToken } };
}

function leaseCookieFrom(response: {
  headers: Record<string, unknown>;
}): string {
  const setCookie = response.headers["set-cookie"] as unknown;
  const lines = Array.isArray(setCookie) ? setCookie : [setCookie];
  const line = lines.find((entry) =>
    String(entry).startsWith("attempt-lease."),
  ) as string | undefined;
  if (!line) throw new Error("attempt-lease cookie missing from response");
  return line.split(";")[0]!.split("=").slice(1).join("=");
}

function leaseCookie(attemptId: string, token: string): Record<string, string> {
  return { [`attempt-lease.${attemptId}`]: token };
}

function secondDeviceToken(): string {
  return signJWT(
    {
      actorId: ctx.candidate.id,
      role: "Candidate",
      organizationId: ctx.org.id,
      authEpoch: 0,
    },
    getRuntimeConfig().authSecret.jwtSecret,
    { jwtid: `rollout-device-${randomUUID()}` },
  );
}

beforeAll(async () => {
  usePairAppended();
  ctx = await buildTestApp(async (fastify) => {
    await fastify.register(courseRoutes);
    await fastify.register(questionRoutes);
    await fastify.register(examRoutes, { prefix: "" });
    await fastify.register(attemptRoutes);
  });
  const now = new Date();
  courseId = randomUUID();
  await ctx.db.insert(schema.courses).values({
    id: courseId,
    organizationId: ctx.org.id,
    name: "Rollout Course",
    code: `RC-${courseId.slice(0, 4)}`,
    description: "",
    createdAt: now,
    updatedAt: now,
  });
  questionId = randomUUID();
  await ctx.db.insert(schema.questions).values({
    id: questionId,
    organizationId: ctx.org.id,
    courseId,
    type: "true_false",
    content: "1+1=2",
    contentDocument: null,
    answerMode: null,
    options: [],
    standardAnswer: "true",
    attachments: [],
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

describe("M-01 — in-flight attempt rollout (generation-0 first holder)", () => {
  it("mints the first lease on the first protected request and routes a second device to takeover", async () => {
    const exam = await ctx.app.inject({
      method: "POST",
      url: "/api/exams",
      payload: buildExamPayload({
        title: `Rollout Exam ${randomUUID().slice(0, 8)}`,
        courseId,
        questionIds: [questionId],
        totalScore: 50,
        passingScore: 0,
        controlFlags: {
          ...DEFAULT_CONTROL_FLAGS,
          requireSingleActiveDevice: true,
        },
      }),
      ...adminCookies(),
    });
    expect(exam.statusCode, exam.body).toBe(201);
    const examId = exam.json().id as string;
    const publish = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/publish`,
      ...adminCookies(),
    });
    expect(publish.statusCode, publish.body).toBe(200);
    await enrollCandidateForExam(ctx, candidateProfileId, examId);

    const start = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/start`,
      cookies: { "auth-token": ctx.candidateToken },
    });
    expect(start.statusCode, start.body).toBe(201);
    const attemptId = start.json().id as string;

    // Construct the deploy-time shape: in_progress attempt, generation 0,
    // ZERO lease rows (as if created before the lease layer existed).
    await ctx.db
      .delete(schema.attemptLeases)
      .where(eq(schema.attemptLeases.attemptId, attemptId));
    const before = await ctx.db
      .select()
      .from(schema.examAttempts)
      .where(eq(schema.examAttempts.id, attemptId));
    expect(before[0]!.status).toBe("in_progress");
    expect(before[0]!.leaseGeneration).toBe(0);

    // First protected request: the SPA's take read. It mints the first lease
    // for the CURRENT session — no lockout, no 409.
    const take = await ctx.app.inject({
      method: "GET",
      url: `/api/candidate/attempts/${attemptId}/take`,
      cookies: { "auth-token": ctx.candidateToken },
    });
    expect(take.statusCode, take.body).toBe(200);
    const firstLease = leaseCookieFrom(take);

    const leases = await ctx.db
      .select()
      .from(schema.attemptLeases)
      .where(eq(schema.attemptLeases.attemptId, attemptId));
    expect(leases).toHaveLength(1);
    expect(leases[0]!.generation).toBe(0);
    expect(leases[0]!.holderKind).toBe("account_session");
    expect(leases[0]!.revokedAt).toBeNull();
    expect(leases[0]!.supersededAt).toBeNull();

    // The holder keeps working (same cookie on take).
    const secondTake = await ctx.app.inject({
      method: "GET",
      url: `/api/candidate/attempts/${attemptId}/take`,
      cookies: {
        "auth-token": ctx.candidateToken,
        ...leaseCookie(attemptId, firstLease),
      },
    });
    expect(secondTake.statusCode, secondTake.body).toBe(200);
    const stillOne = await ctx.db
      .select()
      .from(schema.attemptLeases)
      .where(eq(schema.attemptLeases.attemptId, attemptId));
    expect(stillOne).toHaveLength(1);

    // Second device: a different server-derived session cannot claim the
    // generation-0 lease. Start resume returns the semantic 409 (never a
    // 500/404 lockout) so the device is routed to the authorized takeover.
    const deviceB = secondDeviceToken();
    const secondDeviceStart = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/start`,
      cookies: { "auth-token": deviceB },
    });
    expect(secondDeviceStart.statusCode, secondDeviceStart.body).toBe(409);
    expect(secondDeviceStart.json().error.code).toBe("LEASE_REVOKED");

    const afterSecondDevice = await ctx.db
      .select()
      .from(schema.attemptLeases)
      .where(eq(schema.attemptLeases.attemptId, attemptId));
    expect(afterSecondDevice).toHaveLength(1);
    const attemptAfter = await ctx.db
      .select()
      .from(schema.examAttempts)
      .where(eq(schema.examAttempts.id, attemptId));
    expect(attemptAfter[0]!.status).toBe("in_progress");
    expect(attemptAfter[0]!.leaseGeneration).toBe(0);

    // The first holder can still resume with its lease.
    const resume = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/start`,
      cookies: {
        "auth-token": ctx.candidateToken,
        ...leaseCookie(attemptId, firstLease),
      },
    });
    expect(resume.statusCode, resume.body).toBe(200);
    expect(resume.json().id).toBe(attemptId);
  });
});
