import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { schema } from "@exam/db/schema/pg";
import { hashPassword } from "@exam/auth/password";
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
  disruptAttempt,
  ensureCandidateProfile,
  enrollCandidateForExam,
} from "./__tests__/attempts.testHelpers.js";
import { scanDatabaseForDisruptedAttempts } from "../../plugins/heartbeat.js";
import { scanDatabaseForExpiredAttempts } from "../../plugins/deadlineScanner.js";

/**
 * W3-b per-entry holder proof matrix (ADR-030 D8, #645):
 *   - save: replay before generation rejection; LEASE_REVOKED on the 200 reason
 *     channel; non-holders trigger no answer write;
 *   - take/GET/start-resume/heartbeat/restore/submit: 409 LEASE_REVOKED at the
 *     mandated insertion points, owner 404 first, terminal read exemption;
 *   - status-derivation surfaces hide a non-holder's attempt status/actions;
 *   - no-store on every response returning attempt/paper/answers;
 *   - A-01/A-02/A-03/A-04/A-08/A-10 terminal-state evidence.
 *
 * All assertions are real-PostgreSQL terminal state, not only HTTP codes.
 */

const ORIGINAL_PRESET = process.env.PRODUCT_PRESET;
const ORIGINAL_APPEND = process.env.PRODUCT_CAPABILITIES_APPEND;

let ctx: TestContext;
let courseId: string;
let questionId: string;
let candidateProfileId: string;
let T0: Date;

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

function secondSessionToken(): string {
  return signJWT(
    {
      actorId: ctx.candidate.id,
      role: "Candidate",
      organizationId: ctx.org.id,
      authEpoch: 0,
    },
    getRuntimeConfig().authSecret.jwtSecret,
    { jwtid: `lease-entry-${randomUUID()}` },
  );
}

async function createSingleDeviceExam(
  overrides: { title?: string; closeAt?: Date } = {},
): Promise<string> {
  const res = await ctx.app.inject({
    method: "POST",
    url: "/api/exams",
    payload: buildExamPayload({
      title: overrides.title ?? `Lease Entry ${randomUUID().slice(0, 8)}`,
      courseId,
      questionIds: [questionId],
      totalScore: 50,
      passingScore: 0,
      ...(overrides.closeAt
        ? { closeAt: overrides.closeAt.toISOString() }
        : {}),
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

interface Started {
  examId: string;
  attemptId: string;
  leaseToken: string;
}

async function startAttempt(
  overrides: { closeAt?: Date } = {},
): Promise<Started> {
  const examId = await createSingleDeviceExam(overrides);
  const start = await ctx.app.inject({
    method: "POST",
    url: `/api/attempts/${examId}/start`,
    ...candidateCookies(),
  });
  expect(start.statusCode, start.body).toBe(201);
  return {
    examId,
    attemptId: start.json().id as string,
    leaseToken: leaseCookieFrom(start),
  };
}

async function takeoverAndClaim(
  attemptId: string,
  newSessionToken = secondSessionToken(),
): Promise<{
  requestId: string;
  leaseToken: string;
  sessionToken: string;
}> {
  const request = await ctx.app.inject({
    method: "POST",
    url: `/api/attempts/${attemptId}/lease/takeover-request`,
    ...candidateCookies(newSessionToken),
  });
  expect(request.statusCode, request.body).toBe(200);
  const requestId = request.json().requestId as string;
  const takeover = await ctx.app.inject({
    method: "POST",
    url: `/api/attempts/${attemptId}/lease/takeover`,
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
    url: `/api/attempts/${attemptId}/lease/claim`,
    payload: { requestId },
    ...candidateCookies(newSessionToken),
  });
  expect(claim.statusCode, claim.body).toBe(200);
  return {
    requestId,
    leaseToken: leaseCookieFrom(claim),
    sessionToken: newSessionToken,
  };
}

async function takeoverRequest(
  attemptId: string,
  token = secondSessionToken(),
): Promise<{ requestId: string; token: string }> {
  const res = await ctx.app.inject({
    method: "POST",
    url: `/api/attempts/${attemptId}/lease/takeover-request`,
    ...candidateCookies(token),
  });
  expect(res.statusCode, res.body).toBe(200);
  return { requestId: res.json().requestId as string, token };
}

function staffTakeover(
  attemptId: string,
  input: {
    requestId: string;
    expectedGeneration: number;
    operationId?: string;
  },
) {
  return ctx.app.inject({
    method: "POST",
    url: `/api/attempts/${attemptId}/lease/takeover`,
    payload: {
      operationId: input.operationId ?? randomUUID(),
      mode: "handoff",
      expectedGeneration: input.expectedGeneration,
      requestId: input.requestId,
      basis: "verified device replacement",
    },
    ...adminCookies(),
  });
}

async function save(
  attemptId: string,
  body: {
    answer: unknown;
    clientSeq: number;
    baseVersion: number;
  },
  cookies: Record<string, string>,
) {
  return ctx.app.inject({
    method: "POST",
    url: `/api/attempts/${attemptId}/answers/${questionId}`,
    payload: {
      attemptId,
      questionId,
      answer: body.answer,
      clientSeq: body.clientSeq,
      clientSavedAt: new Date().toISOString(),
      baseVersion: body.baseVersion,
    },
    cookies,
  });
}

async function attemptRow(attemptId: string) {
  const rows = await ctx.db
    .select()
    .from(schema.examAttempts)
    .where(eq(schema.examAttempts.id, attemptId));
  return rows[0]!;
}

async function receipts(attemptId: string) {
  return ctx.db
    .select()
    .from(schema.examAnswerSaveReceipts)
    .where(eq(schema.examAnswerSaveReceipts.attemptId, attemptId));
}

async function commandReceipts(attemptId: string) {
  return ctx.db
    .select()
    .from(schema.attemptCommandReceipts)
    .where(eq(schema.attemptCommandReceipts.attemptId, attemptId));
}

async function activeLease(attemptId: string) {
  const rows = await ctx.db
    .select()
    .from(schema.attemptLeases)
    .where(eq(schema.attemptLeases.attemptId, attemptId));
  return rows.find((l) => l.revokedAt === null && l.supersededAt === null);
}

beforeAll(async () => {
  usePairAppended();
  ctx = await buildTestApp(async (fastify) => {
    await fastify.register(courseRoutes);
    await fastify.register(questionRoutes);
    await fastify.register(examRoutes, { prefix: "" });
    await fastify.register(attemptRoutes);
  });
  T0 = new Date();

  const now = new Date();
  courseId = randomUUID();
  await ctx.db.insert(schema.courses).values({
    id: courseId,
    organizationId: ctx.org.id,
    name: "Lease Entry Course",
    code: `LE-${courseId.slice(0, 4)}`,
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
  ctx.setNow(null);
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

describe("save — A-01/A-02 persistence-boundary proof", () => {
  it("freezes the old end's new writes but keeps confirmed answers and replays the old receipt", async () => {
    const started = await startAttempt();
    const oldCookies = {
      "auth-token": ctx.candidateToken,
      ...leaseCookie(started.attemptId, started.leaseToken),
    };

    const s1 = await save(
      started.attemptId,
      { answer: true, clientSeq: 1, baseVersion: 0 },
      oldCookies,
    );
    expect(s1.statusCode, s1.body).toBe(200);
    expect(s1.json()).toMatchObject({ accepted: true, serverVersion: 1 });

    const {
      requestId,
      leaseToken: newLease,
      sessionToken: newSession,
    } = await takeoverAndClaim(started.attemptId);
    const newCookies = {
      "auth-token": newSession,
      ...leaseCookie(started.attemptId, newLease),
    };
    // A-01: the new holder's take shows the confirmed answer and the SAME
    // deadline as before the takeover.
    const deadlineBefore = (await attemptRow(started.attemptId)).deadlineAt;
    const newTake = await ctx.app.inject({
      method: "GET",
      url: `/api/candidate/attempts/${started.attemptId}/take`,
      cookies: newCookies,
    });
    expect(newTake.statusCode, newTake.body).toBe(200);
    const takenQuestion = (
      newTake.json().questions as Array<Record<string, unknown>>
    ).find((q) => q.id === questionId)!;
    expect(takenQuestion.answerValue).toBe(true);
    expect(newTake.json().effectiveDeadline).toBe(
      deadlineBefore!.toISOString(),
    );

    // A-02: identical replay of the known receipt on the OLD end returns the
    // original accepted result (no witness call, no LEASE_REVOKED).
    const replay = await save(
      started.attemptId,
      { answer: true, clientSeq: 1, baseVersion: 0 },
      oldCookies,
    );
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.json()).toMatchObject({
      accepted: true,
      serverVersion: s1.json().serverVersion,
      savedAt: s1.json().savedAt,
    });

    // A-01: a NEW clientSeq on the old end hits the persistence-boundary
    // witness and is rejected on the 200 reason channel.
    const oldNew = await save(
      started.attemptId,
      { answer: false, clientSeq: 2, baseVersion: 1 },
      oldCookies,
    );
    expect(oldNew.statusCode, oldNew.body).toBe(200);
    expect(oldNew.json()).toMatchObject({
      accepted: false,
      reason: "LEASE_REVOKED",
    });

    // The new end (holding the new lease) can save and advances the version.
    const newSave = await save(
      started.attemptId,
      { answer: false, clientSeq: 2, baseVersion: 1 },
      newCookies,
    );
    expect(newSave.statusCode, newSave.body).toBe(200);
    expect(newSave.json()).toMatchObject({ accepted: true, serverVersion: 2 });

    // DB: answers reflect only the accepted new-end save; receipts only S1 + S3.
    const row = await attemptRow(started.attemptId);
    const answer = (
      row.answers as Array<{ questionId: string; answer: unknown }>
    ).find((a) => a.questionId === questionId);
    expect(answer?.answer).toBe(false);
    const receiptRows = await receipts(started.attemptId);
    expect(receiptRows.map((r) => r.clientSeq).sort()).toEqual([1, 2]);
    expect(receiptRows.every((r) => r.attemptId === started.attemptId)).toBe(
      true,
    );
    const lease = await activeLease(started.attemptId);
    expect(lease?.generation).toBe(1);
    expect(lease?.holderSessionId).toBeTruthy();
    const handoff = await ctx.db
      .select()
      .from(schema.attemptLeaseHandoffs)
      .where(
        and(
          eq(schema.attemptLeaseHandoffs.attemptId, started.attemptId),
          eq(schema.attemptLeaseHandoffs.requestId, requestId),
        ),
      );
    expect(handoff[0]!.consumedAt).not.toBeNull();
  });

  it("A-08: a non-holder save past the deadline triggers reconciliation but writes no answer/receipt", async () => {
    const started = await startAttempt();
    const deadline = new Date(T0.getTime() + 60_000);
    await ctx.db
      .update(schema.examAttempts)
      .set({ deadlineAt: deadline })
      .where(eq(schema.examAttempts.id, started.attemptId));
    await takeoverAndClaim(started.attemptId);

    ctx.setNow(new Date(deadline.getTime() + 1_000));
    try {
      const oldSave = await save(
        started.attemptId,
        { answer: false, clientSeq: 1, baseVersion: 0 },
        {
          "auth-token": ctx.candidateToken,
          ...leaseCookie(started.attemptId, started.leaseToken),
        },
      );
      expect(oldSave.statusCode, oldSave.body).toBe(200);
      expect(oldSave.json().accepted).toBe(false);
      expect([
        "DEADLINE_EXCEEDED",
        "ATTEMPT_ALREADY_SUBMITTED",
        "LEASE_REVOKED",
      ]).toContain(oldSave.json().reason);

      const row = await attemptRow(started.attemptId);
      // Auto-gradable papers finalize inline during reconciliation; a manual
      // paper would hold at submitted. Both are terminal deadline freezes.
      expect(["submitted", "graded"]).toContain(row.status);
      expect(row.submissionReason).toBe("deadline");
      expect(row.answers).toEqual([]);
      expect(await receipts(started.attemptId)).toHaveLength(0);
      const lease = await activeLease(started.attemptId);
      expect(lease?.generation).toBe(1);
    } finally {
      ctx.setNow(null);
    }
  });
});

describe("per-entry holder proof — old end vs new end", () => {
  it("denies every protected entry on the old end and allows the new holder", async () => {
    const started = await startAttempt();
    const newToken = secondSessionToken();
    const { leaseToken: newLease } = await takeoverAndClaim(
      started.attemptId,
      newToken,
    );
    const oldCookies = {
      "auth-token": ctx.candidateToken,
      ...leaseCookie(started.attemptId, started.leaseToken),
    };
    const newCookies = {
      "auth-token": newToken,
      ...leaseCookie(started.attemptId, newLease),
    };

    const getOld = await ctx.app.inject({
      method: "GET",
      url: `/api/attempts/${started.attemptId}`,
      cookies: oldCookies,
    });
    expect(getOld.statusCode, getOld.body).toBe(409);
    expect(getOld.json().error.code).toBe("LEASE_REVOKED");

    const takeOld = await ctx.app.inject({
      method: "GET",
      url: `/api/candidate/attempts/${started.attemptId}/take`,
      cookies: oldCookies,
    });
    expect(takeOld.statusCode, takeOld.body).toBe(409);
    expect(takeOld.json().error.code).toBe("LEASE_REVOKED");
    // Non-holder take runs BEFORE reconciliation: the attempt is still
    // in_progress (no freeze/reconcile write was triggered).
    expect((await attemptRow(started.attemptId)).status).toBe("in_progress");

    const startOld = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${started.examId}/start`,
      cookies: oldCookies,
    });
    expect(startOld.statusCode, startOld.body).toBe(409);
    expect(startOld.json().error.code).toBe("LEASE_REVOKED");

    const heartbeatOld = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${started.attemptId}/heartbeat`,
      cookies: oldCookies,
    });
    expect(heartbeatOld.statusCode, heartbeatOld.body).toBe(409);
    expect(heartbeatOld.json().error.code).toBe("LEASE_REVOKED");

    const restoreOld = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${started.attemptId}/restore`,
      cookies: oldCookies,
    });
    expect(restoreOld.statusCode, restoreOld.body).toBe(409);
    expect(restoreOld.json().error.code).toBe("LEASE_REVOKED");

    const submitOld = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${started.attemptId}/submit`,
      cookies: oldCookies,
    });
    expect(submitOld.statusCode, submitOld.body).toBe(409);
    expect(submitOld.json().error.code).toBe("LEASE_REVOKED");
    expect((await attemptRow(started.attemptId)).status).toBe("in_progress");

    // New holder: every entry works.
    const getNew = await ctx.app.inject({
      method: "GET",
      url: `/api/attempts/${started.attemptId}`,
      cookies: newCookies,
    });
    expect(getNew.statusCode, getNew.body).toBe(200);
    expect(getNew.headers["cache-control"]).toBe("no-store");

    const takeNew = await ctx.app.inject({
      method: "GET",
      url: `/api/candidate/attempts/${started.attemptId}/take`,
      cookies: newCookies,
    });
    expect(takeNew.statusCode, takeNew.body).toBe(200);
    expect(takeNew.headers["cache-control"]).toBe("no-store");

    const heartbeatNew = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${started.attemptId}/heartbeat`,
      cookies: newCookies,
    });
    expect(heartbeatNew.statusCode, heartbeatNew.body).toBe(200);

    const startNew = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${started.examId}/start`,
      cookies: newCookies,
    });
    expect(startNew.statusCode, startNew.body).toBe(200);
    expect(startNew.headers["cache-control"]).toBe("no-store");

    const restoreNew = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${started.attemptId}/restore`,
      cookies: newCookies,
    });
    expect(restoreNew.statusCode, restoreNew.body).toBe(200);
    expect(restoreNew.headers["cache-control"]).toBe("no-store");
  });

  it("hides a non-holder's attempt status/actions on the list and detail surfaces", async () => {
    const started = await startAttempt();
    const newToken = secondSessionToken();
    const { leaseToken: newLease } = await takeoverAndClaim(
      started.attemptId,
      newToken,
    );

    const oldList = await ctx.app.inject({
      method: "GET",
      url: "/api/candidate/exams",
      cookies: {
        "auth-token": ctx.candidateToken,
        ...leaseCookie(started.attemptId, started.leaseToken),
      },
    });
    expect(oldList.statusCode, oldList.body).toBe(200);
    expect(oldList.headers["cache-control"]).toBe("no-store");
    const oldEntry = (oldList.json() as Array<Record<string, unknown>>).find(
      (e) => e.examId === started.examId,
    )!;
    expect(oldEntry.availabilityStatus).toBe("unavailable");
    expect(oldEntry.primaryAction).toBe("none");
    expect(oldEntry.latestAttemptId).toBeUndefined();
    expect(oldEntry.latestAttemptStatus).toBeUndefined();

    const oldDetail = await ctx.app.inject({
      method: "GET",
      url: `/api/candidate/exams/${started.examId}`,
      cookies: {
        "auth-token": ctx.candidateToken,
        ...leaseCookie(started.attemptId, started.leaseToken),
      },
    });
    expect(oldDetail.statusCode, oldDetail.body).toBe(200);
    expect(oldDetail.headers["cache-control"]).toBe("no-store");
    expect(oldDetail.json()).toMatchObject({
      availabilityStatus: "unavailable",
      primaryAction: "none",
      canStartNewAttempt: false,
      activeAttemptId: started.attemptId,
    });

    const newDetail = await ctx.app.inject({
      method: "GET",
      url: `/api/candidate/exams/${started.examId}`,
      cookies: {
        "auth-token": newToken,
        ...leaseCookie(started.attemptId, newLease),
      },
    });
    expect(newDetail.statusCode, newDetail.body).toBe(200);
    expect(newDetail.json()).toMatchObject({
      availabilityStatus: "in_progress",
      primaryAction: "resume",
      activeAttemptId: started.attemptId,
    });
  });

  it("owner failure precedes the holder proof (non-owner gets 404 even with a forged lease)", async () => {
    const started = await startAttempt();
    const outsiderId = randomUUID();
    const now = new Date();
    await ctx.db.insert(schema.users).values({
      id: outsiderId,
      organizationId: ctx.org.id,
      username: `lease-outsider-${outsiderId.slice(0, 8)}`,
      passwordHash: await hashPassword("password123"),
      name: "Lease Outsider",
      role: "Candidate",
      isActive: true,
      createdAt: now,
      updatedAt: now,
    });
    await ctx.db.insert(schema.userRoleAssignments).values({
      id: randomUUID(),
      organizationId: ctx.org.id,
      userId: outsiderId,
      role: "Candidate",
      isPrimary: true,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    });
    await ctx.db.insert(schema.candidateProfiles).values({
      id: randomUUID(),
      organizationId: ctx.org.id,
      userId: outsiderId,
      fields: {},
      createdAt: now,
      updatedAt: now,
    });
    const outsiderToken = signJWT(
      {
        actorId: outsiderId,
        role: "Candidate",
        organizationId: ctx.org.id,
        authEpoch: 0,
      },
      getRuntimeConfig().authSecret.jwtSecret,
    );
    const forged = "forged-lease-token";

    for (const [method, url] of [
      ["GET", `/api/attempts/${started.attemptId}`],
      ["GET", `/api/candidate/attempts/${started.attemptId}/take`],
      ["POST", `/api/attempts/${started.attemptId}/heartbeat`],
      ["POST", `/api/attempts/${started.attemptId}/restore`],
      ["POST", `/api/attempts/${started.attemptId}/submit`],
    ] as const) {
      const res = await ctx.app.inject({
        method,
        url,
        cookies: {
          "auth-token": outsiderToken,
          ...leaseCookie(started.attemptId, forged),
        },
      });
      expect(res.statusCode, `${method} ${url}: ${res.body}`).toBe(404);
    }
  });

  it("terminal read surfaces are exempt from the lease proof", async () => {
    const started = await startAttempt();
    const { leaseToken: newLease, sessionToken: newSession } =
      await takeoverAndClaim(started.attemptId);

    const submit = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${started.attemptId}/submit`,
      cookies: {
        "auth-token": newSession,
        ...leaseCookie(started.attemptId, newLease),
      },
    });
    expect(submit.statusCode, submit.body).toBe(200);

    // The OLD end and a cookie-less read both see the terminal attempt:
    // terminal read surfaces keep authenticate + capability + ownership only.
    for (const cookies of [
      {
        "auth-token": ctx.candidateToken,
        ...leaseCookie(started.attemptId, started.leaseToken),
      },
      { "auth-token": ctx.candidateToken },
    ]) {
      const get = await ctx.app.inject({
        method: "GET",
        url: `/api/attempts/${started.attemptId}`,
        cookies,
      });
      expect(get.statusCode, get.body).toBe(200);
      const take = await ctx.app.inject({
        method: "GET",
        url: `/api/candidate/attempts/${started.attemptId}/take`,
        cookies,
      });
      expect(take.statusCode, take.body).toBe(200);
    }
  });
});

describe("A-03/A-04 — submit race and crash-recovery grading", () => {
  it("A-03: submit-first terminal takeover, then the old end's replay is idempotent", async () => {
    const started = await startAttempt();
    const newToken = secondSessionToken();
    const request = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${started.attemptId}/lease/takeover-request`,
      ...candidateCookies(newToken),
    });
    const requestId = request.json().requestId as string;
    const firstSubmit = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${started.attemptId}/submit`,
      cookies: {
        "auth-token": ctx.candidateToken,
        ...leaseCookie(started.attemptId, started.leaseToken),
      },
    });
    expect(firstSubmit.statusCode, firstSubmit.body).toBe(200);
    expect(firstSubmit.headers["cache-control"]).toBe("no-store");

    const operationId = randomUUID();
    const takeover = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${started.attemptId}/lease/takeover`,
      payload: {
        operationId,
        mode: "handoff",
        expectedGeneration: 0,
        requestId,
        basis: "terminal attempt",
      },
      ...adminCookies(),
    });
    expect(takeover.statusCode, takeover.body).toBe(200);
    expect(takeover.json().resultPayload.terminal).toBe(true);
    expect(takeover.json().resultPayload.handoffId).toBeNull();
    expect((await attemptRow(started.attemptId)).leaseGeneration).toBe(0);

    // A-03c: the SAME operationId replayed after the terminal transition
    // returns the stored terminal fact — no new receipt, no handoff.
    const takeoverReplay = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${started.attemptId}/lease/takeover`,
      payload: {
        operationId,
        mode: "handoff",
        expectedGeneration: 0,
        requestId,
        basis: "terminal attempt",
      },
      ...adminCookies(),
    });
    expect(takeoverReplay.statusCode, takeoverReplay.body).toBe(200);
    expect(takeoverReplay.json().disposition).toBe("idempotent_replay");
    expect(takeoverReplay.json().resultPayload.terminal).toBe(true);
    expect(
      (await commandReceipts(started.attemptId)).filter(
        (r) => r.commandType === "lease_takeover",
      ),
    ).toHaveLength(1);
    const handoffs = await ctx.db
      .select()
      .from(schema.attemptLeaseHandoffs)
      .where(eq(schema.attemptLeaseHandoffs.attemptId, started.attemptId));
    expect(handoffs).toHaveLength(0);

    const replay = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${started.attemptId}/submit`,
      cookies: {
        "auth-token": ctx.candidateToken,
        ...leaseCookie(started.attemptId, started.leaseToken),
      },
    });
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.headers["cache-control"]).toBe("no-store");
    expect(replay.json().status).toMatch(/submitted|graded/);
  });

  it("A-03d: the graded pure replay is lease-independent for the superseded old end", async () => {
    const started = await startAttempt();
    const oldCookies = {
      "auth-token": ctx.candidateToken,
      ...leaseCookie(started.attemptId, started.leaseToken),
    };
    const s1 = await save(
      started.attemptId,
      { answer: true, clientSeq: 1, baseVersion: 0 },
      oldCookies,
    );
    expect(s1.statusCode, s1.body).toBe(200);
    expect(s1.json()).toMatchObject({ accepted: true, serverVersion: 1 });

    const newToken = secondSessionToken();
    const { leaseToken: newLease } = await takeoverAndClaim(
      started.attemptId,
      newToken,
    );
    const newSubmit = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${started.attemptId}/submit`,
      cookies: {
        "auth-token": newToken,
        ...leaseCookie(started.attemptId, newLease),
      },
    });
    expect(newSubmit.statusCode, newSubmit.body).toBe(200);
    expect(newSubmit.json().status).toBe("graded");
    expect((await activeLease(started.attemptId))?.generation).toBe(1);

    // The old end's generation-0 lease is superseded; `graded` is the ONE
    // pure idempotent return (no write, no holder proof), so its submit is
    // 200 with the ORIGINAL frozen facts — not LEASE_REVOKED.
    const before = await attemptRow(started.attemptId);
    const entriesFor = () =>
      ctx.db
        .select()
        .from(schema.attemptGradingEntries)
        .where(eq(schema.attemptGradingEntries.attemptId, started.attemptId));
    const entriesBefore = await entriesFor();
    expect(entriesBefore).toHaveLength(1);
    const oldReplay = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${started.attemptId}/submit`,
      cookies: oldCookies,
    });
    expect(oldReplay.statusCode, oldReplay.body).toBe(200);
    expect(oldReplay.headers["cache-control"]).toBe("no-store");
    expect(oldReplay.json().status).toBe("graded");

    const after = await attemptRow(started.attemptId);
    expect(after.submittedAt).toEqual(before.submittedAt);
    expect(after.score).toEqual(before.score);
    expect(after.leaseGeneration).toBe(1);
    expect(await entriesFor()).toHaveLength(entriesBefore.length);
    const leases = await ctx.db
      .select()
      .from(schema.attemptLeases)
      .where(eq(schema.attemptLeases.attemptId, started.attemptId));
    const oldLease = leases.find((lease) => lease.generation === 0)!;
    expect(oldLease.supersededAt).not.toBeNull();
  });

  it("A-04: a submitted crash-recovery grading write is denied to the old end and completed once by the new holder", async () => {
    const started = await startAttempt();
    const newToken = secondSessionToken();
    const { leaseToken: newLease } = await takeoverAndClaim(
      started.attemptId,
      newToken,
    );
    const now = new Date();
    await ctx.db
      .update(schema.examAttempts)
      .set({
        status: "submitted",
        gradingStatus: "auto_graded",
        submittedAt: now,
        submissionReason: "candidate",
      })
      .where(eq(schema.examAttempts.id, started.attemptId));
    await ctx.db.insert(schema.attemptGradingEntries).values({
      id: randomUUID(),
      organizationId: ctx.org.id,
      attemptId: started.attemptId,
      questionId,
      gradingMode: "auto",
      status: "completed_auto",
      maxScore: 50,
      earnedScore: 50,
      candidateAnswer: true,
      standardAnswer: true,
      correct: true,
      createdAt: now,
      updatedAt: now,
    } as never);

    const oldSubmit = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${started.attemptId}/submit`,
      cookies: {
        "auth-token": ctx.candidateToken,
        ...leaseCookie(started.attemptId, started.leaseToken),
      },
    });
    expect(oldSubmit.statusCode, oldSubmit.body).toBe(409);
    expect(oldSubmit.json().error.code).toBe("LEASE_REVOKED");
    expect((await attemptRow(started.attemptId)).status).toBe("submitted");
    expect((await attemptRow(started.attemptId)).gradedAt).toBeNull();

    const newSubmit = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${started.attemptId}/submit`,
      cookies: {
        "auth-token": newToken,
        ...leaseCookie(started.attemptId, newLease),
      },
    });
    expect(newSubmit.statusCode, newSubmit.body).toBe(200);
    expect(newSubmit.headers["cache-control"]).toBe("no-store");
    const graded = await attemptRow(started.attemptId);
    expect(graded.status).toBe("graded");
    expect(graded.gradedAt).not.toBeNull();
  });
});

describe("A-10 — takeover refreshes lastActivityAt monotonically", () => {
  it("keeps the high-water mark and the heartbeat scanner does not disrupt", async () => {
    const started = await startAttempt();
    const highWater = new Date(T0.getTime() + 12_000);
    await ctx.db
      .update(schema.examAttempts)
      .set({ lastActivityAt: highWater })
      .where(eq(schema.examAttempts.id, started.attemptId));

    // Delayed takeover request sample: now < stored high-water. With
    // `greatest` the stored fact must NOT regress (mutation sensitivity: a
    // plain assignment would write T0+10s and fail the equality below).
    ctx.setNow(new Date(T0.getTime() + 10_000));
    try {
      const { leaseToken: newLease, sessionToken: newSession } =
        await takeoverAndClaim(started.attemptId);
      const afterTakeover = await attemptRow(started.attemptId);
      expect(afterTakeover.lastActivityAt).toEqual(highWater);

      // 14s since the high-water mark: below the 15s heartbeat timeout.
      ctx.setNow(new Date(T0.getTime() + 26_000));
      await scanDatabaseForDisruptedAttempts(
        ctx.app,
        new Date(T0.getTime() + 26_000),
        15,
      );
      const stillActive = await attemptRow(started.attemptId);
      expect(stillActive.status).toBe("in_progress");
      const interruptions = await ctx.db
        .select()
        .from(schema.attemptInterruptions)
        .where(eq(schema.attemptInterruptions.attemptId, started.attemptId));
      expect(interruptions).toHaveLength(0);

      const heartbeat = await ctx.app.inject({
        method: "POST",
        url: `/api/attempts/${started.attemptId}/heartbeat`,
        cookies: {
          "auth-token": newSession,
          ...leaseCookie(started.attemptId, newLease),
        },
      });
      expect(heartbeat.statusCode, heartbeat.body).toBe(200);
      expect((await attemptRow(started.attemptId)).lastActivityAt).toEqual(
        new Date(T0.getTime() + 26_000),
      );
    } finally {
      ctx.setNow(null);
    }
  });
});

describe("A-07/A-09b — deadline interleavings and existing-outcome fail-closed", () => {
  async function gradingEntries(attemptId: string) {
    return ctx.db
      .select()
      .from(schema.attemptGradingEntries)
      .where(eq(schema.attemptGradingEntries.attemptId, attemptId));
  }

  it("A-07a: candidate submit first; the deadline scanner is a no-op", async () => {
    const t0 = new Date();
    const closeAt = new Date(t0.getTime() + 120_000);
    ctx.setNow(t0);
    try {
      const started = await startAttempt({ closeAt });
      ctx.setNow(new Date(closeAt.getTime() - 1_000));
      const submit = await ctx.app.inject({
        method: "POST",
        url: `/api/attempts/${started.attemptId}/submit`,
        cookies: {
          "auth-token": ctx.candidateToken,
          ...leaseCookie(started.attemptId, started.leaseToken),
        },
      });
      expect(submit.statusCode, submit.body).toBe(200);
      expect(submit.headers["cache-control"]).toBe("no-store");
      const beforeScan = await attemptRow(started.attemptId);
      // As-built candidate-submit reason vocabulary is `manual`.
      expect(beforeScan.submissionReason).toBe("manual");

      ctx.setNow(new Date(closeAt.getTime() + 1_000));
      await scanDatabaseForExpiredAttempts(
        ctx.app,
        () => new Date(closeAt.getTime() + 1_000),
      );
      const afterScan = await attemptRow(started.attemptId);
      expect(["submitted", "graded"]).toContain(afterScan.status);
      expect(afterScan.submissionReason).toBe("manual");
      expect(afterScan.submittedAt).toEqual(beforeScan.submittedAt);
      expect(await gradingEntries(started.attemptId)).toHaveLength(1);
    } finally {
      ctx.setNow(null);
    }
  }, 15_000);

  it("A-07b: scanner freeze first; submit returns the idempotent terminal result", async () => {
    const t0 = new Date();
    const closeAt = new Date(t0.getTime() + 120_000);
    ctx.setNow(t0);
    try {
      const started = await startAttempt({ closeAt });
      ctx.setNow(new Date(closeAt.getTime() + 1_000));
      await scanDatabaseForExpiredAttempts(
        ctx.app,
        () => new Date(closeAt.getTime() + 1_000),
      );
      const frozen = await attemptRow(started.attemptId);
      expect(["submitted", "graded"]).toContain(frozen.status);
      expect(frozen.submissionReason).toBe("deadline");
      expect(frozen.submittedAt).toEqual(closeAt);
      expect(await gradingEntries(started.attemptId)).toHaveLength(1);

      const submit = await ctx.app.inject({
        method: "POST",
        url: `/api/attempts/${started.attemptId}/submit`,
        cookies: {
          "auth-token": ctx.candidateToken,
          ...leaseCookie(started.attemptId, started.leaseToken),
        },
      });
      expect(submit.statusCode, submit.body).toBe(200);
      expect(submit.headers["cache-control"]).toBe("no-store");
      const after = await attemptRow(started.attemptId);
      expect(after.submissionReason).toBe("deadline");
      expect(after.submittedAt).toEqual(frozen.submittedAt);
      expect(await gradingEntries(started.attemptId)).toHaveLength(1);
    } finally {
      ctx.setNow(null);
    }
  }, 15_000);

  it("A-07c: takeover reconciles first (terminal, no advance); old submit is not LEASE_REVOKED", async () => {
    const t0 = new Date();
    const closeAt = new Date(t0.getTime() + 120_000);
    ctx.setNow(t0);
    try {
      const started = await startAttempt({ closeAt });
      const request = await takeoverRequest(started.attemptId);
      ctx.setNow(new Date(closeAt.getTime() + 1_000));
      const takeover = await staffTakeover(started.attemptId, {
        requestId: request.requestId,
        expectedGeneration: 0,
      });
      expect(takeover.statusCode, takeover.body).toBe(200);
      expect(takeover.json().disposition).toBe("no_change");
      expect(takeover.json().resultPayload.terminal).toBe(true);
      expect(takeover.json().resultPayload.handoffId).toBeNull();
      const afterTakeover = await attemptRow(started.attemptId);
      expect(afterTakeover.leaseGeneration).toBe(0);

      const oldSubmit = await ctx.app.inject({
        method: "POST",
        url: `/api/attempts/${started.attemptId}/submit`,
        cookies: {
          "auth-token": ctx.candidateToken,
          ...leaseCookie(started.attemptId, started.leaseToken),
        },
      });
      expect(oldSubmit.statusCode, oldSubmit.body).toBe(200);
      expect(oldSubmit.json().status).toMatch(/submitted|graded/);
      const final = await attemptRow(started.attemptId);
      expect(final.submissionReason).toBe("deadline");
      expect(final.leaseGeneration).toBe(0);

      const handoffs = await ctx.db
        .select()
        .from(schema.attemptLeaseHandoffs)
        .where(eq(schema.attemptLeaseHandoffs.attemptId, started.attemptId));
      expect(handoffs).toHaveLength(0);
      expect(await gradingEntries(started.attemptId)).toHaveLength(1);
    } finally {
      ctx.setNow(null);
    }
  }, 15_000);

  it("A-07c-scanner: scanner freeze first, then takeover returns terminal", async () => {
    const t0 = new Date();
    const closeAt = new Date(t0.getTime() + 120_000);
    ctx.setNow(t0);
    try {
      const started = await startAttempt({ closeAt });
      const request = await takeoverRequest(started.attemptId);
      ctx.setNow(new Date(closeAt.getTime() + 1_000));
      await scanDatabaseForExpiredAttempts(
        ctx.app,
        () => new Date(closeAt.getTime() + 1_000),
      );
      const takeover = await staffTakeover(started.attemptId, {
        requestId: request.requestId,
        expectedGeneration: 0,
      });
      expect(takeover.statusCode, takeover.body).toBe(200);
      expect(takeover.json().disposition).toBe("no_change");
      expect(takeover.json().resultPayload.terminal).toBe(true);
      expect((await attemptRow(started.attemptId)).leaseGeneration).toBe(0);
      const handoffs = await ctx.db
        .select()
        .from(schema.attemptLeaseHandoffs)
        .where(eq(schema.attemptLeaseHandoffs.attemptId, started.attemptId));
      expect(handoffs).toHaveLength(0);
    } finally {
      ctx.setNow(null);
    }
  }, 15_000);

  it("A-09b: an existing interruption outcome makes takeover fail closed", async () => {
    const started = await startAttempt();
    const request = await takeoverRequest(started.attemptId);
    await disruptAttempt(ctx.db, ctx.org.id, started.attemptId, {
      policy: "strict",
    });
    const disrupted = await attemptRow(started.attemptId);
    const interruptionId = disrupted.currentInterruptionId!;
    expect(interruptionId).toBeTruthy();
    // Simulate a half-recovered episode: the current interruption already has
    // a restored outcome while the attempt is (again) disrupted.
    await ctx.db.insert(schema.attemptInterruptionEvents).values({
      id: randomUUID(),
      organizationId: ctx.org.id,
      attemptId: started.attemptId,
      interruptionId,
      eventType: "restored",
      occurredAt: new Date(),
      observedLastActivityAt: null,
      detectionSource: null,
      timeoutSeconds: null,
      policy: "strict",
      eligibleSeconds: 0,
      timeAdjustmentId: null,
      actorId: null,
      reasonCode: "strict_zero_grant",
    } as never);

    const takeover = await staffTakeover(started.attemptId, {
      requestId: request.requestId,
      expectedGeneration: 0,
    });
    expect(takeover.statusCode, takeover.body).toBe(400);
    expect(takeover.json().error.code).toBe("VALIDATION_ERROR");

    const after = await attemptRow(started.attemptId);
    expect(after.status).toBe("disrupted");
    expect(after.leaseGeneration).toBe(0);
    const handoffs = await ctx.db
      .select()
      .from(schema.attemptLeaseHandoffs)
      .where(eq(schema.attemptLeaseHandoffs.attemptId, started.attemptId));
    expect(handoffs).toHaveLength(0);
    expect(
      (await commandReceipts(started.attemptId)).filter(
        (r) => r.commandType === "lease_takeover",
      ),
    ).toHaveLength(0);
    const leases = await ctx.db
      .select()
      .from(schema.attemptLeases)
      .where(eq(schema.attemptLeases.attemptId, started.attemptId));
    expect(
      leases.filter((l) => l.revokedAt === null && l.supersededAt === null),
    ).toHaveLength(1);
    const events = await ctx.db
      .select()
      .from(schema.attemptInterruptionEvents)
      .where(
        eq(schema.attemptInterruptionEvents.interruptionId, interruptionId),
      );
    expect(events.filter((e) => e.eventType === "restored")).toHaveLength(1);
    expect(events.filter((e) => e.eventType === "detected")).toHaveLength(1);
    await ctx.drainAuditWrites();
    const audits = await ctx.db
      .select()
      .from(schema.auditLogs)
      .where(
        and(
          eq(schema.auditLogs.targetId, started.attemptId),
          eq(schema.auditLogs.action, "attempt.lease.takeover"),
        ),
      );
    expect(audits).toHaveLength(0);
  }, 15_000);
});

describe("#645 L2 — repeated takeover requests are idempotent per attempt+session", () => {
  it("returns the same non-bearer request id and stores one pending row", async () => {
    const started = await startAttempt();
    const token = secondSessionToken();

    const first = await takeoverRequest(started.attemptId, token);
    const second = await takeoverRequest(started.attemptId, token);

    expect(second.requestId).toBe(first.requestId);

    const rows = await ctx.db
      .select()
      .from(schema.attemptLeaseTakeoverRequests)
      .where(
        eq(schema.attemptLeaseTakeoverRequests.attemptId, started.attemptId),
      );
    expect(rows).toHaveLength(1);
  }, 15_000);

  it("converges two concurrent requests from the same session on one pending row", async () => {
    const started = await startAttempt();
    const token = secondSessionToken();

    const [first, second] = await Promise.all([
      takeoverRequest(started.attemptId, token),
      takeoverRequest(started.attemptId, token),
    ]);

    expect(second.requestId).toBe(first.requestId);

    const rows = await ctx.db
      .select()
      .from(schema.attemptLeaseTakeoverRequests)
      .where(
        eq(schema.attemptLeaseTakeoverRequests.attemptId, started.attemptId),
      );
    expect(rows).toHaveLength(1);
  }, 15_000);
});
