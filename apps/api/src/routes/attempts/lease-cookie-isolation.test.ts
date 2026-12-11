import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { LightMyRequestResponse } from "fastify";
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
 * ADR-030 D8 (#645) — the lease cookie is scoped to ONE attempt.
 *
 * A single browser-wide `attempt-lease` cookie lets starting exam B evict the
 * holder proof for an in-progress exam A: the next save on A presents B's
 * token and is rejected with LEASE_REVOKED. The delivery cookie must carry
 * the attemptId (`attempt-lease.<attemptId>`) so two attempts on the same
 * browser keep independent proofs.
 *
 * Real PostgreSQL; the assertions are the actual save decision, not only the
 * Set-Cookie name.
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

function candidateCookies(token = ctx.candidateToken) {
  return { cookies: { "auth-token": token } };
}

/** A second login session for the SAME candidate account (different JWT). */
function secondSessionToken(): string {
  return signJWT(
    {
      actorId: ctx.candidate.id,
      role: "Candidate",
      organizationId: ctx.org.id,
      authEpoch: 0,
    },
    getRuntimeConfig().authSecret.jwtSecret,
    { jwtid: `lease-cookie-isolation-${randomUUID()}` },
  );
}

async function createSingleDeviceExam(): Promise<string> {
  const res = await ctx.app.inject({
    method: "POST",
    url: "/api/exams",
    payload: buildExamPayload({
      title: `Lease Cookie Isolation ${randomUUID().slice(0, 8)}`,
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
  expect(res.statusCode, res.body).toBe(201);
  const examId = res.json().id as string;
  const publish = await ctx.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/publish`,
    ...adminCookies(),
  });
  expect(publish.statusCode, publish.body).toBe(200);
  await enrollCandidateForExam(ctx, candidateProfileId, examId);
  return examId;
}

interface StartedAttempt {
  examId: string;
  attemptId: string;
  start: LightMyRequestResponse;
}

async function startAttempt(
  token = ctx.candidateToken,
): Promise<StartedAttempt> {
  const examId = await createSingleDeviceExam();
  const start = await ctx.app.inject({
    method: "POST",
    url: `/api/attempts/${examId}/start`,
    ...candidateCookies(token),
  });
  expect(start.statusCode, start.body).toBe(201);
  return { examId, attemptId: start.json().id as string, start };
}

/**
 * Emulates a browser cookie jar for the lease-delivery cookies: Set-Cookie
 * with the same name replaces the previous value, and only the names the
 * server actually writes survive. Before the fix both attempts use the same
 * `attempt-lease` name, so starting B necessarily replaces A's proof.
 */
function applyLeaseCookies(
  jar: Map<string, string>,
  response: LightMyRequestResponse,
): void {
  for (const cookie of response.cookies) {
    if (!cookie.name.startsWith("attempt-lease")) continue;
    if (cookie.value === "") jar.delete(cookie.name);
    else jar.set(cookie.name, cookie.value);
  }
}

function cookieHeader(jar: Map<string, string>): Record<string, string> {
  return Object.fromEntries(jar);
}

function leaseTokenFrom(
  response: LightMyRequestResponse,
  attemptId: string,
): string {
  const name = `attempt-lease.${attemptId}`;
  const cookie = response.cookies.find((entry) => entry.name === name);
  expect(cookie?.value, name).toBeTruthy();
  return cookie!.value as string;
}

function expectClearedLeaseCookie(
  response: LightMyRequestResponse,
  attemptId: string,
): void {
  const name = `attempt-lease.${attemptId}`;
  const cookie = response.cookies.find((entry) => entry.name === name);
  expect(cookie, name).toBeDefined();
  expect(cookie!.value, name).toBe("");
  expect(
    cookie!.expires instanceof Date && cookie!.expires.getTime() < Date.now(),
    `${name} must carry a past expiry`,
  ).toBe(true);
}

async function saveAnswer(input: {
  attemptId: string;
  token: string;
  jar: Map<string, string>;
}): Promise<LightMyRequestResponse> {
  return ctx.app.inject({
    method: "POST",
    url: `/api/attempts/${input.attemptId}/answers/${questionId}`,
    payload: {
      attemptId: input.attemptId,
      questionId,
      answer: true,
      clientSeq: 1,
      clientSavedAt: new Date().toISOString(),
      baseVersion: 0,
    },
    cookies: { "auth-token": input.token, ...cookieHeader(input.jar) },
  });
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
    name: "Lease Cookie Isolation Course",
    code: `LC-${courseId.slice(0, 4)}`,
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
}, 60_000);

interface CrossExamBrowser {
  attemptA: string;
  attemptB: string;
  deviceToken: string;
  jar: Map<string, string>;
}

/**
 * Builds the red-first scenario: exam A was taken over to generation 1 on a
 * new device, then that same browser starts exam B. The returned jar is the
 * browser's attempt-lease cookie state after both starts.
 */
async function prepareCrossExamBrowser(): Promise<CrossExamBrowser> {
  const examA = await startAttempt();
  const deviceToken = secondSessionToken();

  // Authorized device replacement for exam A: the new device obtains a
  // generation-1 lease through the takeover request -> staff handoff ->
  // claim flow.
  const request = await ctx.app.inject({
    method: "POST",
    url: `/api/attempts/${examA.attemptId}/lease/takeover-request`,
    ...candidateCookies(deviceToken),
  });
  expect(request.statusCode, request.body).toBe(200);
  const requestId = request.json().requestId as string;
  const takeover = await ctx.app.inject({
    method: "POST",
    url: `/api/attempts/${examA.attemptId}/lease/takeover`,
    payload: {
      operationId: randomUUID(),
      mode: "handoff",
      expectedGeneration: 0,
      requestId,
      basis: "verified device replacement",
    },
    ...adminCookies(),
  });
  expect(takeover.statusCode, takeover.body).toBe(200);
  const claim = await ctx.app.inject({
    method: "POST",
    url: `/api/attempts/${examA.attemptId}/lease/claim`,
    payload: { requestId },
    ...candidateCookies(deviceToken),
  });
  expect(claim.statusCode, claim.body).toBe(200);

  const jar = new Map<string, string>();
  applyLeaseCookies(jar, claim);

  // The same browser now starts exam B. Its Set-Cookie must not evict the
  // attempt-A proof from the jar.
  const examB = await createSingleDeviceExam();
  const startB = await ctx.app.inject({
    method: "POST",
    url: `/api/attempts/${examB}/start`,
    cookies: { "auth-token": deviceToken, ...cookieHeader(jar) },
  });
  expect(startB.statusCode, startB.body).toBe(201);
  applyLeaseCookies(jar, startB);

  return {
    attemptA: examA.attemptId,
    attemptB: startB.json().id as string,
    deviceToken,
    jar,
  };
}

describe("attempt-lease cookie isolation", () => {
  it("delivers the lease under a per-attempt cookie name", async () => {
    const examId = await createSingleDeviceExam();
    const start = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/start`,
      ...candidateCookies(),
    });
    expect(start.statusCode, start.body).toBe(201);
    const attemptId = start.json().id as string;

    const named = start.cookies.find(
      (cookie: { name: string; value: string }) =>
        cookie.name === `attempt-lease.${attemptId}`,
    );
    expect(
      named?.value,
      `Set-Cookie names: ${start.cookies.map((cookie: { name: string }) => cookie.name).join(", ")}`,
    ).toBeTruthy();
  });

  it("still serves the returned-to attempt once the same browser starts another exam", async () => {
    const { attemptA, deviceToken, jar } = await prepareCrossExamBrowser();

    // Protected D8 entry: before the per-attempt cookie this presents B's
    // token and answers 409 LEASE_REVOKED.
    const loadA = await ctx.app.inject({
      method: "GET",
      url: `/api/attempts/${attemptA}`,
      cookies: { "auth-token": deviceToken, ...cookieHeader(jar) },
    });
    expect(loadA.statusCode, loadA.body).toBe(200);
  });

  it("keeps exam A's lease when the same browser starts exam B after an authorized device takeover", async () => {
    const { attemptA, attemptB, deviceToken, jar } =
      await prepareCrossExamBrowser();

    // Returning to exam A: the save must still present A's own proof.
    const saveA = await saveAnswer({
      attemptId: attemptA,
      token: deviceToken,
      jar,
    });
    expect(saveA.statusCode, saveA.body).toBe(200);
    expect(saveA.json(), saveA.body).toMatchObject({ accepted: true });

    // Both attempts keep an independent holder proof in the browser.
    expect([...jar.keys()]).toEqual(
      expect.arrayContaining([
        `attempt-lease.${attemptA}`,
        `attempt-lease.${attemptB}`,
      ]),
    );
  });

  it("clears the attempt-scoped lease cookie when the attempt reaches a terminal state", async () => {
    const started = await startAttempt();
    const leaseToken = leaseTokenFrom(started.start, started.attemptId);

    const submit = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${started.attemptId}/submit`,
      cookies: {
        "auth-token": ctx.candidateToken,
        [`attempt-lease.${started.attemptId}`]: leaseToken,
      },
    });
    expect(submit.statusCode, submit.body).toBe(200);
    expect(submit.json().status).toMatch(/submitted|graded/);

    // The terminal proof is useless now; leaving it in the browser would
    // accumulate one cookie per completed attempt.
    expectClearedLeaseCookie(submit, started.attemptId);
  });

  it("clears the attempt-scoped lease cookie on a terminal read", async () => {
    const started = await startAttempt();
    const leaseToken = leaseTokenFrom(started.start, started.attemptId);

    const submit = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${started.attemptId}/submit`,
      cookies: {
        "auth-token": ctx.candidateToken,
        [`attempt-lease.${started.attemptId}`]: leaseToken,
      },
    });
    expect(submit.statusCode, submit.body).toBe(200);

    // A stale terminal proof presented on a read is cleared by the response.
    const load = await ctx.app.inject({
      method: "GET",
      url: `/api/attempts/${started.attemptId}`,
      cookies: {
        "auth-token": ctx.candidateToken,
        [`attempt-lease.${started.attemptId}`]: leaseToken,
      },
    });
    expect(load.statusCode, load.body).toBe(200);
    expectClearedLeaseCookie(load, started.attemptId);
  });
});
