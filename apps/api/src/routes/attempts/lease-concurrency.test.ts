import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPostgresDatabase } from "@exam/db/postgres";
import { setupIsolatedTestDb } from "@exam/db/testIsolation";
import { resolveTestDbUrl } from "@exam/db/testDb";
import { schema } from "@exam/db/schema/pg";
import { signJWT } from "@exam/auth/session";
import { resetRuntimeConfigForTest } from "../../config/runtimeConfig.js";
import { getRuntimeConfig } from "../../config/runtimeConfig.js";
import { resetResolvedProductConfigurationForTest } from "../../product/compositionRoot.js";
import { createDeferred } from "../../testing/barrier.js";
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
 * A-06 / A-11 (ADR-030 D8, W3-c) — TRUE-overlap concurrency and handoff
 * lifecycle on real PostgreSQL.
 *
 * A-06 uses an EXTERNAL gate transaction that holds the ENROLLMENT row
 * (canonical lock order E→A→Exam), two concurrent `app.inject` takeover
 * commands, and a `pg_locks` witness that both backends are waiting. After the
 * gate releases, exactly one instruction applies; the other conflicts. No
 * second handoff, no second applied receipt, no second applied audit.
 *
 * A-11 pins the one-time handoff: session mismatch, concurrent claim, expiry +
 * re-issue with a NEW operationId, old-operationId replay, and console claim.
 */

const ORIGINAL_PRESET = process.env.PRODUCT_PRESET;
const ORIGINAL_APPEND = process.env.PRODUCT_CAPABILITIES_APPEND;

let iso: Awaited<ReturnType<typeof setupIsolatedTestDb>>;
let ctx: TestContext;
/**
 * A SECOND app instance over the SAME isolated schema. Each app's DB handle
 * pins max:1 for search-path isolation, so true overlap needs two handles;
 * both apps share the schema, users, JWT secret and tokens.
 */
let secondApp: TestContext;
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
    String(entry).startsWith("attempt-lease="),
  ) as string | undefined;
  if (!line) throw new Error("attempt-lease cookie missing from response");
  return line.split(";")[0]!.split("=").slice(1).join("=");
}

function sessionToken(): string {
  return signJWT(
    {
      actorId: ctx.candidate.id,
      role: "Candidate",
      organizationId: ctx.org.id,
      authEpoch: 0,
    },
    getRuntimeConfig().authSecret.jwtSecret,
    { jwtid: `lease-conc-${randomUUID()}` },
  );
}

interface Started {
  examId: string;
  attemptId: string;
  enrollmentId: string;
  leaseToken: string;
}

async function startAttempt(): Promise<Started> {
  const exam = await ctx.app.inject({
    method: "POST",
    url: "/api/exams",
    payload: buildExamPayload({
      title: `Lease Conc ${randomUUID().slice(0, 8)}`,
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
  const rows = await ctx.db
    .select()
    .from(schema.examAttempts)
    .where(eq(schema.examAttempts.id, attemptId));
  return {
    examId,
    attemptId,
    enrollmentId: rows[0]!.enrollmentId,
    leaseToken: leaseCookieFrom(start),
  };
}

async function takeoverRequest(
  attemptId: string,
  token = sessionToken(),
): Promise<{ requestId: string; token: string }> {
  const res = await ctx.app.inject({
    method: "POST",
    url: `/api/attempts/${attemptId}/lease/takeover-request`,
    cookies: { "auth-token": token },
  });
  expect(res.statusCode, res.body).toBe(200);
  return { requestId: res.json().requestId as string, token };
}

async function takeOver(
  attemptId: string,
  input: {
    requestId: string;
    operationId: string;
    expectedGeneration: number;
  },
) {
  return ctx.app.inject({
    method: "POST",
    url: `/api/attempts/${attemptId}/lease/takeover`,
    payload: {
      operationId: input.operationId,
      mode: "handoff",
      expectedGeneration: input.expectedGeneration,
      requestId: input.requestId,
      basis: "verified device replacement",
    },
    ...adminCookies(),
  });
}

async function claim(attemptId: string, requestId: string, token: string) {
  return ctx.app.inject({
    method: "POST",
    url: `/api/attempts/${attemptId}/lease/claim`,
    payload: { requestId },
    cookies: { "auth-token": token },
  });
}

async function leaseRows(attemptId: string) {
  return ctx.db
    .select()
    .from(schema.attemptLeases)
    .where(eq(schema.attemptLeases.attemptId, attemptId));
}

async function handoffRows(attemptId: string) {
  return ctx.db
    .select()
    .from(schema.attemptLeaseHandoffs)
    .where(eq(schema.attemptLeaseHandoffs.attemptId, attemptId));
}

async function receiptRows(attemptId: string) {
  return ctx.db
    .select()
    .from(schema.attemptCommandReceipts)
    .where(eq(schema.attemptCommandReceipts.attemptId, attemptId));
}

/** Waits (bounded) for N distinct backends waiting on an ungranted lock. */
async function waitForUngrantedLockWaiters(
  sql: { unsafe(query: string, params?: unknown[]): Promise<unknown[]> },
  count: number,
  timeoutMs = 8_000,
): Promise<number[]> {
  const deadline = Date.now() + timeoutMs;
  let pids: number[] = [];
  while (Date.now() < deadline) {
    const rows = (await sql.unsafe(
      `SELECT DISTINCT pid FROM pg_locks WHERE NOT granted AND pid <> pg_backend_pid()`,
    )) as Array<{ pid: number }>;
    pids = rows.map((r) => Number(r.pid)).filter((pid) => pid > 0);
    if (pids.length >= count) return pids;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(
    `expected ${count} lock waiters, observed ${pids.length}: ${pids.join(",")}`,
  );
}

beforeAll(async () => {
  usePairAppended();
  iso = await setupIsolatedTestDb({
    namespace: "lease-conc",
    databaseUrl: resolveTestDbUrl(),
  });
  ctx = await buildTestApp(
    async (fastify) => {
      await fastify.register(courseRoutes);
      await fastify.register(questionRoutes);
      await fastify.register(examRoutes, { prefix: "" });
      await fastify.register(attemptRoutes);
    },
    { databaseUrl: iso.databaseUrl, schemaName: iso.schemaName },
  );
  secondApp = await buildTestApp(
    async (fastify) => {
      await fastify.register(courseRoutes);
      await fastify.register(questionRoutes);
      await fastify.register(examRoutes, { prefix: "" });
      await fastify.register(attemptRoutes);
    },
    { databaseUrl: iso.databaseUrl, schemaName: iso.schemaName },
  );
  const now = new Date();
  courseId = randomUUID();
  await ctx.db.insert(schema.courses).values({
    id: courseId,
    organizationId: ctx.org.id,
    name: "Lease Conc Course",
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
  ctx.setNow(null);
  await secondApp.cleanup();
  await ctx.cleanup();
  await iso.cleanup();
  if (ORIGINAL_PRESET === undefined) delete process.env.PRODUCT_PRESET;
  else process.env.PRODUCT_PRESET = ORIGINAL_PRESET;
  if (ORIGINAL_APPEND === undefined) {
    delete process.env.PRODUCT_CAPABILITIES_APPEND;
  } else {
    process.env.PRODUCT_CAPABILITIES_APPEND = ORIGINAL_APPEND;
  }
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
}, 30_000);

/** Starts an attempt, then removes its lease to emulate a deploy-time row. */
async function preLeaseAttempt(): Promise<Started> {
  const started = await startAttempt();
  await ctx.db
    .delete(schema.attemptLeases)
    .where(eq(schema.attemptLeases.attemptId, started.attemptId));
  return started;
}

function takeRequest(attemptId: string, token: string) {
  return ctx.app.inject({
    method: "GET",
    url: `/api/candidate/attempts/${attemptId}/take`,
    cookies: { "auth-token": token },
  });
}

function takeRequestOnSecondApp(attemptId: string, token: string) {
  return secondApp.app.inject({
    method: "GET",
    url: `/api/candidate/attempts/${attemptId}/take`,
    cookies: { "auth-token": token },
  });
}

function saveRequest(attemptId: string, token: string, onSecondApp = false) {
  const inject = (onSecondApp ? secondApp.app : ctx.app).inject;
  return inject({
    method: "POST",
    url: `/api/attempts/${attemptId}/answers/${questionId}`,
    payload: {
      attemptId,
      questionId,
      answer: true,
      clientSeq: 1,
      clientSavedAt: new Date().toISOString(),
      baseVersion: 0,
    },
    cookies: { "auth-token": token },
  });
}

function submitRequest(attemptId: string, token: string, onSecondApp = false) {
  const inject = (onSecondApp ? secondApp.app : ctx.app).inject;
  return inject({
    method: "POST",
    url: `/api/attempts/${attemptId}/submit`,
    cookies: { "auth-token": token },
  });
}

/**
 * Runs two concurrent `app.inject` calls behind an EXTERNAL enrollment-row
 * gate, so both transactions snapshot BEFORE either can mint and both are
 * proven to be waiting (pg_locks). Releasing the gate makes the race real:
 * the first mints, the second must converge through the 40001 retry (the
 * attempt-row version touch), not through a unique violation.
 */
async function overlapBehindEnrollmentGate<T>(
  enrollmentId: string,
  start: () => Promise<T>,
): Promise<T> {
  const gate = await createPostgresDatabase(iso.databaseUrl, iso.schemaName);
  const observer = await createPostgresDatabase(
    iso.databaseUrl,
    iso.schemaName,
  );
  const held = createDeferred<void>("f1-gate-held");
  const release = createDeferred<void>("f1-release-gate");
  let tx: Promise<unknown> | null = null;
  try {
    tx = gate.sql.begin(async (inner) => {
      await inner.unsafe(
        `SELECT 1 FROM "exam_enrollments" WHERE "id" = $1 FOR UPDATE`,
        [enrollmentId],
      );
      held.resolve();
      await release.promise;
    });
    await held.promise;
    const pending = start();
    const waiters = await waitForUngrantedLockWaiters(observer.sql, 2);
    expect(waiters.length).toBeGreaterThanOrEqual(2);
    release.resolve();
    await tx;
    return await pending;
  } finally {
    release.resolve();
    await tx?.catch(() => undefined);
    await gate.sql.end();
    await observer.sql.end();
  }
}

describe("F1/M-01 — generation-0 concurrent first requests converge on one lease", () => {
  it("take×take: both succeed through the retry/bootstrap path, exactly one lease", async () => {
    const started = await preLeaseAttempt();
    const [a, b] = await overlapBehindEnrollmentGate(started.enrollmentId, () =>
      Promise.all([
        takeRequest(started.attemptId, ctx.candidateToken),
        takeRequestOnSecondApp(started.attemptId, ctx.candidateToken),
      ]),
    );
    expect(a.statusCode, a.body).toBe(200);
    expect(b.statusCode, b.body).toBe(200);
    const leases = await leaseRows(started.attemptId);
    expect(leases).toHaveLength(1);
    expect(leases[0]!.generation).toBe(0);
    expect(
      (
        await ctx.db
          .select()
          .from(schema.examAttempts)
          .where(eq(schema.examAttempts.id, started.attemptId))
      )[0]!.status,
    ).toBe("in_progress");
  }, 15_000);

  it("take×save: both succeed, exactly one lease, the answer is persisted", async () => {
    const started = await preLeaseAttempt();
    const [take, save] = await overlapBehindEnrollmentGate(
      started.enrollmentId,
      () =>
        Promise.all([
          takeRequest(started.attemptId, ctx.candidateToken),
          saveRequest(started.attemptId, ctx.candidateToken, true),
        ]),
    );
    expect(take.statusCode, take.body).toBe(200);
    expect(save.statusCode, save.body).toBe(200);
    expect(save.json().accepted).toBe(true);
    const leases = await leaseRows(started.attemptId);
    expect(leases).toHaveLength(1);
    const answers = (
      await ctx.db
        .select()
        .from(schema.examAttempts)
        .where(eq(schema.examAttempts.id, started.attemptId))
    )[0]!.answers;
    expect(
      (answers as Array<{ questionId: string; answer: unknown }>).find(
        (a) => a.questionId === questionId,
      )?.answer,
    ).toBe(true);
  }, 15_000);

  it("take×submit: both succeed, exactly one lease, no 500", async () => {
    const started = await preLeaseAttempt();
    const [take, submit] = await overlapBehindEnrollmentGate(
      started.enrollmentId,
      () =>
        Promise.all([
          takeRequest(started.attemptId, ctx.candidateToken),
          submitRequest(started.attemptId, ctx.candidateToken, true),
        ]),
    );
    expect(take.statusCode, take.body).toBe(200);
    expect(submit.statusCode, submit.body).toBe(200);
    const leases = await leaseRows(started.attemptId);
    expect(leases).toHaveLength(1);
    const status = (
      await ctx.db
        .select()
        .from(schema.examAttempts)
        .where(eq(schema.examAttempts.id, started.attemptId))
    )[0]!.status;
    expect(["in_progress", "submitted", "graded"]).toContain(status);
  }, 15_000);
});

describe("A-06 — two takeover instructions on one old generation", () => {
  it("blocks both on the enrollment gate, then applies exactly one", async () => {
    const started = await startAttempt();
    const requestA = await takeoverRequest(started.attemptId);
    const requestB = await takeoverRequest(started.attemptId);
    const opA = randomUUID();
    const opB = randomUUID();

    const gate = await createPostgresDatabase(iso.databaseUrl, iso.schemaName);
    const observer = await createPostgresDatabase(
      iso.databaseUrl,
      iso.schemaName,
    );
    const gateHeld = createDeferred<void>("lease-a06-gate-held");
    const releaseGate = createDeferred<void>("lease-a06-release-gate");
    let gateTx: Promise<unknown> | null = null;
    try {
      gateTx = gate.sql.begin(async (tx) => {
        await tx.unsafe(
          `SELECT 1 FROM "exam_enrollments" WHERE "id" = $1 FOR UPDATE`,
          [started.enrollmentId],
        );
        gateHeld.resolve();
        await releaseGate.promise;
      });
      await gateHeld.promise;

      // Fire both commands while the enrollment row is held. Both block in
      // lockEnrollmentAndAttempt's Enrollment FOR UPDATE.
      const pA = takeOver(started.attemptId, {
        requestId: requestA.requestId,
        operationId: opA,
        expectedGeneration: 0,
      });
      const pB = secondApp.app.inject({
        method: "POST",
        url: `/api/attempts/${started.attemptId}/lease/takeover`,
        payload: {
          operationId: opB,
          mode: "handoff",
          expectedGeneration: 0,
          requestId: requestB.requestId,
          basis: "verified device replacement",
        },
        ...adminCookies(),
      });

      const waiters = await waitForUngrantedLockWaiters(observer.sql, 2);
      expect(waiters.length).toBeGreaterThanOrEqual(2);

      releaseGate.resolve();
      await gateTx;
      const [a, b] = await Promise.all([pA, pB]);
      const statuses = [a.statusCode, b.statusCode].sort();
      expect(statuses).toEqual([200, 409]);
      const winner = a.statusCode === 200 ? a : b;
      const loser = a.statusCode === 409 ? a : b;
      expect(winner.json().disposition).toBe("applied");
      expect(winner.json().resultPayload.generation).toBe(1);
      expect(loser.json().error.code).toBe("LEASE_CONFLICT");
      const winningRequest =
        winner.json().operationId === opA ? requestA : requestB;

      const claimed = await claim(
        started.attemptId,
        winningRequest.requestId,
        winningRequest.token,
      );
      expect(claimed.statusCode, claimed.body).toBe(200);

      const attempt = (
        await ctx.db
          .select()
          .from(schema.examAttempts)
          .where(eq(schema.examAttempts.id, started.attemptId))
      )[0]!;
      expect(attempt.status).toBe("in_progress");
      expect(attempt.leaseGeneration).toBe(1);

      const leases = await leaseRows(started.attemptId);
      const active = leases.filter(
        (l) => l.revokedAt === null && l.supersededAt === null,
      );
      expect(active).toHaveLength(1);
      expect(active[0]!.generation).toBe(1);

      const handoffs = await handoffRows(started.attemptId);
      expect(handoffs).toHaveLength(1);
      expect(handoffs[0]!.consumedAt).not.toBeNull();

      const receipts = (await receiptRows(started.attemptId)).filter(
        (r) => r.commandType === "lease_takeover",
      );
      expect(receipts).toHaveLength(1);
      expect(receipts[0]!.outcome).toBe("applied");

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
      expect(audits).toHaveLength(1);
    } finally {
      releaseGate.resolve();
      await gateTx?.catch(() => undefined);
      await gate.sql.end();
      await observer.sql.end();
    }
  }, 30_000);
});

describe("A-11 — handoff lifecycle", () => {
  it("a) binds the claim to the requesting session", async () => {
    const started = await startAttempt();
    const b1 = await takeoverRequest(started.attemptId);
    const b2 = await takeoverRequest(started.attemptId);
    const applied = await takeOver(started.attemptId, {
      requestId: b1.requestId,
      operationId: randomUUID(),
      expectedGeneration: 0,
    });
    expect(applied.statusCode, applied.body).toBe(200);

    const wrongSession = await claim(started.attemptId, b1.requestId, b2.token);
    expect(wrongSession.statusCode, wrongSession.body).toBe(409);
    const handoffs = await handoffRows(started.attemptId);
    expect(handoffs).toHaveLength(1);
    expect(handoffs[0]!.consumedAt).toBeNull();
    const leases = await leaseRows(started.attemptId);
    expect(
      leases.every((l) => l.revokedAt !== null || l.supersededAt !== null),
    ).toBe(true);
  });

  it("b) consumes the handoff exactly once under concurrent claims", async () => {
    const started = await startAttempt();
    const b1 = await takeoverRequest(started.attemptId);
    const applied = await takeOver(started.attemptId, {
      requestId: b1.requestId,
      operationId: randomUUID(),
      expectedGeneration: 0,
    });
    expect(applied.statusCode, applied.body).toBe(200);

    const [first, second] = await Promise.all([
      claim(started.attemptId, b1.requestId, b1.token),
      claim(started.attemptId, b1.requestId, b1.token),
    ]);
    expect([first.statusCode, second.statusCode].sort()).toEqual([200, 409]);
    const handoffs = await handoffRows(started.attemptId);
    expect(handoffs).toHaveLength(1);
    expect(handoffs[0]!.consumedAt).not.toBeNull();
    const active = (await leaseRows(started.attemptId)).filter(
      (l) => l.revokedAt === null && l.supersededAt === null,
    );
    expect(active).toHaveLength(1);
    expect(active[0]!.generation).toBe(1);
  });

  it("c) refuses an expired handoff, re-issues with a new operationId, and replays the old one", async () => {
    const started = await startAttempt();
    const t0 = new Date();
    ctx.setNow(t0);
    try {
      const b1 = await takeoverRequest(started.attemptId);
      const firstOp = randomUUID();
      const applied = await takeOver(started.attemptId, {
        requestId: b1.requestId,
        operationId: firstOp,
        expectedGeneration: 0,
      });
      expect(applied.statusCode, applied.body).toBe(200);
      const firstHandoffId = applied.json().resultPayload.handoffId as string;

      // 301s later the 300s handoff is expired; the claim refuses WITHOUT
      // consuming it, and the attempt is not locked permanently.
      ctx.setNow(new Date(t0.getTime() + 301_000));
      const expired = await claim(started.attemptId, b1.requestId, b1.token);
      expect(expired.statusCode, expired.body).toBe(409);
      let handoffs = await handoffRows(started.attemptId);
      expect(handoffs).toHaveLength(1);
      expect(handoffs[0]!.consumedAt).toBeNull();

      const b2 = await takeoverRequest(started.attemptId, b1.token);
      const secondOp = randomUUID();
      const reissued = await takeOver(started.attemptId, {
        requestId: b2.requestId,
        operationId: secondOp,
        expectedGeneration: 1,
      });
      expect(reissued.statusCode, reissued.body).toBe(200);
      expect(reissued.json().resultPayload.generation).toBe(2);
      const claimed = await claim(started.attemptId, b2.requestId, b2.token);
      expect(claimed.statusCode, claimed.body).toBe(200);

      // The OLD operationId replay returns its stored immutable fact and
      // creates no third handoff.
      const replay = await takeOver(started.attemptId, {
        requestId: b1.requestId,
        operationId: firstOp,
        expectedGeneration: 0,
      });
      expect(replay.statusCode, replay.body).toBe(200);
      expect(replay.json().disposition).toBe("idempotent_replay");
      expect(replay.json().resultPayload.handoffId).toBe(firstHandoffId);

      handoffs = await handoffRows(started.attemptId);
      expect(handoffs).toHaveLength(2);
      const active = (await leaseRows(started.attemptId)).filter(
        (l) => l.revokedAt === null && l.supersededAt === null,
      );
      expect(active).toHaveLength(1);
      expect(active[0]!.generation).toBe(2);
      expect(
        (
          await ctx.db
            .select()
            .from(schema.examAttempts)
            .where(eq(schema.examAttempts.id, started.attemptId))
        )[0]!.status,
      ).toBe("in_progress");
    } finally {
      ctx.setNow(null);
    }
  });

  it("d) refuses a console/Admin claim", async () => {
    const started = await startAttempt();
    const b1 = await takeoverRequest(started.attemptId);
    const applied = await takeOver(started.attemptId, {
      requestId: b1.requestId,
      operationId: randomUUID(),
      expectedGeneration: 0,
    });
    expect(applied.statusCode, applied.body).toBe(200);

    const consoleClaim = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${started.attemptId}/lease/claim`,
      payload: { requestId: b1.requestId },
      ...adminCookies(),
    });
    // The console principal lacks the candidate-runtime capability (and is
    // not the attempt owner), so it is refused BEFORE the handoff CAS.
    expect(consoleClaim.statusCode, consoleClaim.body).toBe(403);
    expect(consoleClaim.json().error.code).toBe("PERMISSION_DENIED");
    const handoffs = await handoffRows(started.attemptId);
    expect(handoffs[0]!.consumedAt).toBeNull();
    expect(
      (await leaseRows(started.attemptId)).every(
        (l) => l.revokedAt !== null || l.supersededAt !== null,
      ),
    ).toBe(true);
  });

  it("W-05 S0–S2: a takeover for a nonexistent attempt is a plain 404 with no facts", async () => {
    const missingAttemptId = randomUUID();
    const res = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${missingAttemptId}/lease/takeover`,
      payload: {
        operationId: randomUUID(),
        mode: "handoff",
        expectedGeneration: 0,
        requestId: randomUUID(),
        basis: "no attempt exists",
      },
      ...adminCookies(),
    });
    expect(res.statusCode, res.body).toBe(404);
    expect(await leaseRows(missingAttemptId)).toHaveLength(0);
    expect(await handoffRows(missingAttemptId)).toHaveLength(0);
    expect(await receiptRows(missingAttemptId)).toHaveLength(0);
  });
});
