import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { schema } from "@exam/db/schema/pg";
import { resetRuntimeConfigForTest } from "../../config/runtimeConfig.js";
import { resetResolvedProductConfigurationForTest } from "../../product/compositionRoot.js";
import type { TestContext } from "../testHelpers.js";
import { buildTestApp } from "../testHelpers.js";
import admissionRosterRoutes from "../admissionRoster.js";
import admissionRedemptionRoutes from "../admissionRedemption.js";
import attemptRoutes from "../attempts.js";
import courseRoutes from "../course.js";
import questionRoutes from "../question.js";
import examRoutes from "../exam.js";

/**
 * Single-holder invariants at the HTTP layer (ADR-030 D3, #645; S5 scope 1):
 *
 *   N-02④ — TWO independent HTTP redemptions of the same credential race;
 *           exactly one wins, the loser is indistinguishable from an unknown
 *           token, and the DB records one consumption + one session (and no
 *           lease — leases are W3).
 *   W-04 S1/S2 — a consumed credential's replay mints no second session, no
 *           second admission row and no second roster profile.
 *   N-06 — two independent HTTP starts against the same released admission
 *           converge on ONE attempt and ONE consumed admission row (paired
 *           consumed_at/consumed_attempt_id), no duplicate consumption.
 *
 * Both requests of each race are full `app.inject` pipelines settled with
 * Promise.allSettled; the PostgreSQL single-statement CAS / row locks are the
 * schedule (no sleeps, no retries).
 */

const ORIGINAL_PRESET = process.env.PRODUCT_PRESET;
const ORIGINAL_APPEND = process.env.PRODUCT_CAPABILITIES_APPEND;

let ctx: TestContext;
let courseId: string;
let questionId: string;

function adminCookies() {
  return { cookies: { "auth-token": ctx.adminToken } };
}

function usePairAppended(): void {
  process.env.PRODUCT_CAPABILITIES_APPEND =
    "admission.roster,attempt.single_device";
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
}

async function seedCourseAndQuestion(): Promise<void> {
  const now = new Date();
  courseId = randomUUID();
  await ctx.db.insert(schema.courses).values({
    id: courseId,
    organizationId: ctx.org.id,
    name: "Race Course",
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
    type: "single_choice",
    content: "1+1=?",
    contentDocument: null,
    answerMode: null,
    options: [
      { id: "a", content: "1" },
      { id: "b", content: "2" },
    ],
    standardAnswer: "b",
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
}

async function seedRosterQueueExam(): Promise<string> {
  const now = new Date();
  const id = randomUUID();
  await ctx.db.insert(schema.exams).values({
    id,
    organizationId: ctx.org.id,
    title: `Race Exam ${id.slice(0, 4)}`,
    description: "",
    courseId,
    status: "published",
    timingMode: "timed_window",
    durationMinutes: 60,
    openAt: now,
    closeAt: new Date(now.getTime() + 86_400_000),
    passingScore: 0,
    totalScore: 50,
    questionSelectionMode: "manual",
    questionIds: [questionId],
    questionSnapshot: [
      {
        originalQuestionId: questionId,
        type: "single_choice",
        content: "1+1=?",
        contentDocument: null,
        answerMode: null,
        attachments: [],
        options: [
          { id: "a", content: "1" },
          { id: "b", content: "2" },
        ],
        standardAnswer: "b",
        score: 50,
        gradingRule: {
          multiSelectScoring: "all_correct_full",
          fillBlankMatchMode: "exact",
        },
        order: 0,
        rubric: null,
      },
    ],
    controlFlags: {
      shuffleQuestions: false,
      shuffleOptions: false,
      detectTabSwitch: false,
      disableCopyPaste: false,
      requireQueue: true,
      requireRosterAdmission: true,
      requireSingleActiveDevice: false,
      batchSize: 1,
      batchInterval: 1,
      restrictIp: false,
      requireLockdown: false,
      showResultImmediately: true,
    },
    retakePolicy: "unlimited",
    scoreStrategy: "highest",
    maxAttempts: 3,
    latestStartOffsetMinutes: null,
    minSubmitAfterStartMinutes: null,
    resultPublicationMode: "immediate",
    resultsPublishedAt: null,
    interruptionTimePolicy: "strict",
    interruptionGracePerIncidentSeconds: null,
    interruptionGracePerAttemptSeconds: null,
    syncStartedAt: null,
    createdAt: now,
    updatedAt: now,
  } as never);
  return id;
}

async function registerEntry(examId: string, key: string): Promise<string> {
  const res = await ctx.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/roster`,
    payload: { registrationKey: key, snapshot: { name: "Race 考生" } },
    ...adminCookies(),
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().id as string;
}

async function issueCredential(
  examId: string,
  rosterEntryId: string,
): Promise<string> {
  const res = await ctx.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/admission-credentials`,
    payload: {
      rosterEntryId,
      operationId: `op-${randomUUID()}`,
      ttlSeconds: 3_600,
    },
    ...adminCookies(),
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().token as string;
}

function sessionCookieFrom(response: {
  headers: Record<string, unknown>;
}): string {
  const setCookie = response.headers["set-cookie"] as unknown;
  const line = (Array.isArray(setCookie) ? setCookie[0] : setCookie) as string;
  return line.split(";")[0]!.split("=").slice(1).join("=");
}

function stripRequestId(body: string): Record<string, unknown> {
  const parsed = JSON.parse(body) as { error: Record<string, unknown> };
  delete (parsed.error as Record<string, unknown>).requestId;
  return parsed.error;
}

function redeem(token: string) {
  return ctx.app.inject({
    method: "POST",
    url: "/api/admission-sessions/redeem",
    payload: { token },
  });
}

beforeAll(async () => {
  usePairAppended();
  ctx = await buildTestApp(async (fastify) => {
    await fastify.register(courseRoutes);
    await fastify.register(questionRoutes);
    await fastify.register(examRoutes, { prefix: "" });
    await fastify.register(admissionRosterRoutes);
    await fastify.register(admissionRedemptionRoutes);
    await fastify.register(attemptRoutes);
  });
  await seedCourseAndQuestion();
}, 120_000);

afterAll(async () => {
  await ctx.cleanup();
  if (ORIGINAL_PRESET === undefined) {
    delete process.env.PRODUCT_PRESET;
  } else {
    process.env.PRODUCT_PRESET = ORIGINAL_PRESET;
  }
  if (ORIGINAL_APPEND === undefined) {
    delete process.env.PRODUCT_CAPABILITIES_APPEND;
  } else {
    process.env.PRODUCT_CAPABILITIES_APPEND = ORIGINAL_APPEND;
  }
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
}, 60_000);

describe("N-02④ — concurrent redemption of one credential (two HTTP requests)", () => {
  it("exactly one redemption wins; the loser is indistinguishable from an unknown token; DB records one consumption and one session", async () => {
    const examId = await seedRosterQueueExam();
    const entryId = await registerEntry(examId, "race-n02");
    const token = await issueCredential(examId, entryId);

    const settled = await Promise.allSettled([redeem(token), redeem(token)]);
    const responses = settled.map((s) => {
      expect(s.status).toBe("fulfilled");
      return (s as PromiseFulfilledResult<Awaited<ReturnType<typeof redeem>>>)
        .value;
    });
    const statuses = responses.map((r) => r.statusCode).sort();
    expect(statuses).toEqual([200, 409]);

    const winner = responses.find((r) => r.statusCode === 200)!;
    expect(winner.json()).toEqual({ redeemed: true, examId });
    // Cookie-only delivery on the winning response.
    expect(String(winner.headers["set-cookie"])).toContain(
      "admission-session=",
    );

    const loser = responses.find((r) => r.statusCode === 409)!;
    const unknown = await redeem("n02-unknown-token-000000000000");
    expect(unknown.statusCode).toBe(409);
    expect(stripRequestId(loser.body)).toEqual(stripRequestId(unknown.body));

    // EV-DB: one consumption, one session.
    const credentials = await ctx.db
      .select()
      .from(schema.admissionCredentials)
      .where(eq(schema.admissionCredentials.examId, examId));
    expect(credentials).toHaveLength(1);
    expect(credentials[0]!.consumedAt).not.toBeNull();
    const sessions = await ctx.db
      .select()
      .from(schema.admissionSessions)
      .where(eq(schema.admissionSessions.examId, examId));
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.revokedAt).toBeNull();

    // Leases are attempt-level objects: redemption (pre-attempt) must not
    // mint one. W3 delivered the storage table; the fact is now asserted as
    // zero rows instead of table absence.
    const leases = await ctx.db
      .select()
      .from(schema.attemptLeases)
      .where(eq(schema.attemptLeases.organizationId, ctx.org.id));
    expect(leases).toHaveLength(0);
  });
});

describe("W-04 S1/S2 — replaying a consumed credential mints nothing", () => {
  it("rejects the replay (same shape) with no second session, admission row or profile", async () => {
    const examId = await seedRosterQueueExam();
    const entryId = await registerEntry(examId, "race-w04");
    const token = await issueCredential(examId, entryId);

    const redeemOnce = await redeem(token);
    expect(redeemOnce.statusCode, redeemOnce.body).toBe(200);
    const session = sessionCookieFrom(redeemOnce);
    const queue = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/queue`,
      cookies: { "admission-session": session },
    });
    expect(queue.statusCode, queue.body).toBe(200);

    const rosterProfilesBefore = await ctx.db
      .select()
      .from(schema.candidateProfiles)
      .where(
        and(
          eq(schema.candidateProfiles.organizationId, ctx.org.id),
          eq(schema.candidateProfiles.source, "roster"),
        ),
      );

    // S1/S2 replay: the same plaintext is already consumed.
    const replay = await redeem(token);
    const unknown = await redeem("w04-unknown-token-000000000000");
    expect(replay.statusCode).toBe(409);
    expect(stripRequestId(replay.body)).toEqual(stripRequestId(unknown.body));

    const sessions = await ctx.db
      .select()
      .from(schema.admissionSessions)
      .where(eq(schema.admissionSessions.examId, examId));
    expect(sessions).toHaveLength(1);
    const admissions = await ctx.db
      .select()
      .from(schema.examAdmissions)
      .where(eq(schema.examAdmissions.examId, examId));
    expect(admissions).toHaveLength(1);
    expect(admissions[0]!.consumedAt).toBeNull();
    // S2 means queued but still no attempt: the replay must not have started
    // this admission (an attempt would consume the admission row).
    const attempts = await ctx.db
      .select()
      .from(schema.examAttempts)
      .where(eq(schema.examAttempts.examId, examId));
    expect(attempts).toHaveLength(0);
    const rosterProfilesAfter = await ctx.db
      .select()
      .from(schema.candidateProfiles)
      .where(
        and(
          eq(schema.candidateProfiles.organizationId, ctx.org.id),
          eq(schema.candidateProfiles.source, "roster"),
        ),
      );
    expect(rosterProfilesAfter).toHaveLength(rosterProfilesBefore.length);
  });
});

describe("N-06 — concurrent start after release converges on one attempt and one consumption", () => {
  it("two HTTP starts settle on the SAME attempt; the admission row is consumed exactly once with paired columns", async () => {
    const examId = await seedRosterQueueExam();
    const entryId = await registerEntry(examId, "race-n06");
    const token = await issueCredential(examId, entryId);
    const redeemOnce = await redeem(token);
    expect(redeemOnce.statusCode).toBe(200);
    const session = sessionCookieFrom(redeemOnce);
    const queue = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/queue`,
      cookies: { "admission-session": session },
    });
    expect(queue.statusCode, queue.body).toBe(200);
    expect(queue.json().status).toBe("ready");

    const start = () =>
      ctx.app.inject({
        method: "POST",
        url: `/api/attempts/${examId}/start`,
        cookies: { "admission-session": session },
      });
    const settled = await Promise.allSettled([start(), start()]);
    const responses = settled.map((s) => {
      expect(s.status).toBe("fulfilled");
      return (s as PromiseFulfilledResult<Awaited<ReturnType<typeof start>>>)
        .value;
    });
    // Both requests are fulfilled by the engine's serialized lock seam: the
    // first creates (201), the second resumes the SAME attempt (200).
    const statuses = responses.map((r) => r.statusCode).sort();
    expect(statuses).toEqual([200, 201]);
    const attemptIds = new Set(responses.map((r) => r.json().id as string));
    expect(attemptIds.size).toBe(1);
    const attemptId = [...attemptIds][0]!;

    // EV-DB: ONE attempt row; ONE consumed admission with the paired
    // consumed_at/consumed_attempt_id columns (the DB CHECK pins the pair);
    // no second consumption.
    const attempts = await ctx.db
      .select()
      .from(schema.examAttempts)
      .where(eq(schema.examAttempts.examId, examId));
    expect(attempts).toHaveLength(1);
    expect(attempts[0]!.id).toBe(attemptId);
    const admissions = await ctx.db
      .select()
      .from(schema.examAdmissions)
      .where(eq(schema.examAdmissions.examId, examId));
    expect(admissions).toHaveLength(1);
    expect(admissions[0]!.consumedAt).not.toBeNull();
    expect(admissions[0]!.consumedAttemptId).toBe(attemptId);
  });
});

describe("W-03 S2 — session revoke races start on the released admission (ADR-030 D3)", () => {
  it("the admission lands in exactly ONE terminal state: consumed (attempt started, S3 semantics) or canceled (no attempt)", async () => {
    const examId = await seedRosterQueueExam();
    const entryId = await registerEntry(examId, "race-w03s2");
    const token = await issueCredential(examId, entryId);
    const redeemOnce = await redeem(token);
    expect(redeemOnce.statusCode).toBe(200);
    const session = sessionCookieFrom(redeemOnce);
    const queue = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/queue`,
      cookies: { "admission-session": session },
    });
    expect(queue.statusCode, queue.body).toBe(200);
    expect(queue.json().status).toBe("ready");
    const sessionRow = (
      await ctx.db
        .select()
        .from(schema.admissionSessions)
        .where(eq(schema.admissionSessions.examId, examId))
    )[0]!;

    // Race the staff revoke against the candidate start. The two CAS writes
    // (consume_active vs cancel_active) are the schedule — whichever wins,
    // the membership ends in exactly one terminal family:
    //   revoke first  → start fails closed (canceled row, zero attempts);
    //   start first   → attempt exists, membership consumed, revoke is the
    //                   S3 no-op (attempt stays in_progress — revoke ≠ submit).
    const revoke = () =>
      ctx.app.inject({
        method: "DELETE",
        url: `/api/exams/${examId}/admission-sessions/${sessionRow.id}`,
        ...adminCookies(),
      });
    const start = () =>
      ctx.app.inject({
        method: "POST",
        url: `/api/attempts/${examId}/start`,
        cookies: { "admission-session": session },
      });
    const settled = await Promise.allSettled([revoke(), start()]);
    for (const s of settled) {
      expect(s.status).toBe("fulfilled");
    }
    const responses = settled.map(
      (s) =>
        (s as PromiseFulfilledResult<Awaited<ReturnType<typeof start>>>).value,
    );
    // The revoke command always succeeds (session revocation is its own
    // CAS); the start's outcome depends on the interleaving (401 revoked
    // session at authenticate; 409 queue gate after the cancel; 400 the
    // consume CAS losing to the cancel; 201 the start winning outright).
    expect(responses[0]!.statusCode).toBe(200);
    expect([201, 400, 409, 401]).toContain(responses[1]!.statusCode);

    const attempts = await ctx.db
      .select()
      .from(schema.examAttempts)
      .where(eq(schema.examAttempts.examId, examId));
    const [liveAdmissions, terminated] = await Promise.all([
      ctx.db
        .select()
        .from(schema.examAdmissions)
        .where(eq(schema.examAdmissions.examId, examId)),
      ctx.db
        .select()
        .from(schema.examAdmissionTerminations)
        .where(eq(schema.examAdmissionTerminations.examId, examId)),
    ]);
    // Exactly one terminal family: the live consumed row OR the archived
    // termination written by the winning DELETE.
    expect(liveAdmissions.length + terminated.length).toBe(1);
    let terminatedAdmissionId: string | null = null;

    if (terminated.length === 1) {
      // Revoke won: terminal cancel archived under the admission id, nothing
      // consumable left live, no attempt.
      const admission = terminated[0]!;
      expect(admission.canceledAt).not.toBeNull();
      expect(liveAdmissions).toHaveLength(0);
      expect(attempts).toHaveLength(0);
      terminatedAdmissionId = admission.id;
    } else {
      // Start won: terminal consumption paired with the attempt; the revoke
      // degraded to the S3 no-op (session revoked, attempt untouched).
      const admission = liveAdmissions[0]!;
      expect(admission.consumedAt).not.toBeNull();
      expect(terminated).toHaveLength(0);
      expect(attempts).toHaveLength(1);
      expect(attempts[0]!.id).toBe(admission.consumedAttemptId);
      expect(attempts[0]!.status).toBe("in_progress");
      expect(attempts[0]!.submittedAt).toBeNull();
    }
    // The session is revoked either way; the command audited once with the
    // termination fact visible iff a cancel happened.
    const sessionAfter = (
      await ctx.db
        .select()
        .from(schema.admissionSessions)
        .where(eq(schema.admissionSessions.id, sessionRow.id))
    )[0]!;
    expect(sessionAfter.revokedAt).not.toBeNull();
    const audits = await ctx.db
      .select()
      .from(schema.auditLogs)
      .where(
        and(
          eq(schema.auditLogs.action, "admission.session.revoke"),
          eq(schema.auditLogs.targetId, sessionRow.id),
        ),
      );
    expect(audits).toHaveLength(1);
    expect(audits[0]!.metadata).toMatchObject({
      examId,
      sessionId: sessionRow.id,
      terminatedAdmissionId,
    });
  });
});
