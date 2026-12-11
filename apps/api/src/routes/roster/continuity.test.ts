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
 * W-01 credential natural expiry (ADR-030 D3, #645; review-notes §1.5),
 * covering the F-08 fix: the TTL judgement lives INSIDE the consume CAS.
 *
 * S0 — credential expired before redemption: rejected, no session. Staff
 *      reissue (new operationId) restores the path.
 * S1 — already redeemed: the credential's TTL no longer matters; the
 *      admission session carries continuity (queue + start still work after
 *      the credential itself has expired — nobody gets kicked out).
 *
 * W-02 断线重连 (ADR-030 D3 wait-matrix "断线重连" row, #645 W6-c): the
 * SAME admission-session token reconnects after a real server-clock gap at
 * every stage — S0 re-presents the unconsumed credential; S1's protected
 * read keeps working inside the session's absolute cap with no credential
 * re-issue and no second session; S2's queue surface returns the SAME
 * admission with the correct state and start still works; S3's holder keeps
 * the original lease (same attemptId, confirmed answers, same effective
 * deadline, same lease generation) and reaches the unique terminal state.
 * No device change, no cookie clearing, no second redemption, no admin
 * re-authorization anywhere in these paths.
 *
 * The server clock is the only time authority: `ctx.setNow` drives
 * fastify.now() for both the issue and the redemption paths (no sleeps).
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
    name: "W01 Course",
    code: `W01-${courseId.slice(0, 4)}`,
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

/** Published roster+queue exam with a wide closeAt (session TTL headroom). */
async function seedRosterExam(): Promise<string> {
  const now = new Date();
  const id = randomUUID();
  await ctx.db.insert(schema.exams).values({
    id,
    organizationId: ctx.org.id,
    title: `W01 Exam ${id.slice(0, 4)}`,
    description: "",
    courseId,
    status: "published",
    timingMode: "timed_window",
    durationMinutes: 60,
    openAt: now,
    closeAt: new Date(now.getTime() + 6 * 3_600_000),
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
    payload: { registrationKey: key, snapshot: { name: "W01 考生" } },
    ...adminCookies(),
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().id as string;
}

async function issueCredential(
  examId: string,
  rosterEntryId: string,
  ttlSeconds = 60,
): Promise<string> {
  const res = await ctx.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/admission-credentials`,
    payload: {
      rosterEntryId,
      operationId: `op-${randomUUID()}`,
      ttlSeconds,
    },
    ...adminCookies(),
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().token as string;
}

function sessionCookieFrom(response: {
  headers: Record<string, unknown>;
}): string {
  return cookieFrom(response, "admission-session");
}

function cookieFrom(
  response: { headers: Record<string, unknown> },
  name: string,
): string {
  const setCookie = response.headers["set-cookie"] as unknown;
  const lines = Array.isArray(setCookie) ? setCookie : [setCookie];
  const line = lines.find((entry) => String(entry).startsWith(`${name}=`)) as
    | string
    | undefined;
  if (!line) throw new Error(`${name} cookie missing from response`);
  return line.split(";")[0]!.split("=").slice(1).join("=");
}

/** Staff enrolls the roster profile materialized at redemption (setup). */
async function adminEnrollProfile(
  examId: string,
  rosterEntryId: string,
): Promise<void> {
  const entry = (
    await ctx.db
      .select()
      .from(schema.examRosterEntries)
      .where(eq(schema.examRosterEntries.id, rosterEntryId))
  )[0]!;
  const enroll = await ctx.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/enrollments`,
    payload: { candidateIds: [entry.candidateProfileId] },
    ...adminCookies(),
  });
  expect(enroll.statusCode, enroll.body).toBe(200);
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
  ctx.setNow(null);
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

describe("W-01 S0 — credential expired before redemption", () => {
  it("rejects the expired credential (same shape), leaves no session, and a staff reissue restores the path", async () => {
    const examId = await seedRosterExam();
    const entryId = await registerEntry(examId, "w01-s0");
    const token = await issueCredential(examId, entryId, 60);

    const t0 = new Date();
    ctx.setNow(t0);
    // Advance past the credential TTL (server clock is the authority).
    ctx.setNow(new Date(t0.getTime() + 2 * 60_000));

    const expired = await ctx.app.inject({
      method: "POST",
      url: "/api/admission-sessions/redeem",
      payload: { token },
    });
    const unknown = await ctx.app.inject({
      method: "POST",
      url: "/api/admission-sessions/redeem",
      payload: { token: "w01-unknown-token-000000000000" },
    });
    expect(expired.statusCode).toBe(409);
    expect(unknown.statusCode).toBe(409);
    const strip = (body: string) => {
      const parsed = JSON.parse(body) as { error: Record<string, unknown> };
      delete (parsed.error as Record<string, unknown>).requestId;
      return parsed.error;
    };
    expect(strip(expired.body)).toEqual(strip(unknown.body));

    // EV-DB: the expired credential is untouched (not consumed) and no
    // session was created from it.
    const credentials = await ctx.db
      .select()
      .from(schema.admissionCredentials)
      .where(eq(schema.admissionCredentials.examId, examId));
    expect(credentials).toHaveLength(1);
    expect(credentials[0]!.consumedAt).toBeNull();
    const sessions = await ctx.db
      .select()
      .from(schema.admissionSessions)
      .where(eq(schema.admissionSessions.examId, examId));
    expect(sessions).toHaveLength(0);

    // Reissue: a NEW credential (new operationId) redeems successfully at
    // the same advanced clock.
    const fresh = await issueCredential(examId, entryId, 3_600);
    const redeemed = await ctx.app.inject({
      method: "POST",
      url: "/api/admission-sessions/redeem",
      payload: { token: fresh },
    });
    expect(redeemed.statusCode, redeemed.body).toBe(200);
    const after = await ctx.db
      .select()
      .from(schema.admissionSessions)
      .where(eq(schema.admissionSessions.examId, examId));
    expect(after).toHaveLength(1);
    ctx.setNow(null);
  });
});

describe("W-01 S1 — an already-redeemed candidate is never kicked by credential TTL", () => {
  it("keeps queueing and starting after the credential itself has expired", async () => {
    const examId = await seedRosterExam();
    const entryId = await registerEntry(examId, "w01-s1");
    const token = await issueCredential(examId, entryId, 60);

    const t0 = new Date();
    ctx.setNow(t0);
    const redeem = await ctx.app.inject({
      method: "POST",
      url: "/api/admission-sessions/redeem",
      payload: { token },
    });
    expect(redeem.statusCode, redeem.body).toBe(200);
    const session = sessionCookieFrom(redeem);

    // Advance past the credential TTL (but well inside the session TTL,
    // which covers closeAt + late buffer).
    ctx.setNow(new Date(t0.getTime() + 5 * 60_000));

    const queue = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/queue`,
      cookies: { "admission-session": session },
    });
    expect(queue.statusCode, queue.body).toBe(200);
    expect(queue.json().status).toBe("ready");

    const start = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/start`,
      cookies: { "admission-session": session },
    });
    expect(start.statusCode, start.body).toBe(201);

    // EV-DB: the credential stays consumed (TTL never rewrites it), the
    // session stays active, and the admission is consumed with the attempt.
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
    const admissions = await ctx.db
      .select()
      .from(schema.examAdmissions)
      .where(eq(schema.examAdmissions.examId, examId));
    expect(admissions).toHaveLength(1);
    expect(admissions[0]!.consumedAt).not.toBeNull();
    expect(admissions[0]!.consumedAttemptId).toBe(start.json().id);
    ctx.setNow(null);
  });
});

describe("W-02 断线重连 — the same session token reconnects at every stage", () => {
  it("S0 — re-presenting the unconsumed credential after a disconnect gap still redeems (within TTL)", async () => {
    const examId = await seedRosterExam();
    const entryId = await registerEntry(examId, "w02-s0");
    // Wide TTL: the disconnect gap below must not be a TTL judgement (the
    // expiry path is W-01 S0's own cell).
    const token = await issueCredential(examId, entryId, 3_600);

    const t0 = new Date();
    ctx.setNow(t0);
    // Disconnect: the candidate closes the browser before redeeming, then
    // comes back 10 minutes later (server-clock gap, no sleep).
    ctx.setNow(new Date(t0.getTime() + 10 * 60_000));

    // Re-present the (still unconsumed) credential → redemption succeeds.
    const redeem = await ctx.app.inject({
      method: "POST",
      url: "/api/admission-sessions/redeem",
      payload: { token },
    });
    expect(redeem.statusCode, redeem.body).toBe(200);
    const session = sessionCookieFrom(redeem);

    // The freshly minted session is immediately usable: staff enrollment
    // (normal setup, the profile materializes at redemption) makes the exam
    // visible on the session's protected list.
    await adminEnrollProfile(examId, entryId);
    const list = await ctx.app.inject({
      method: "GET",
      url: "/api/candidate/exams",
      cookies: { "admission-session": session },
    });
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json().map((e: { examId: string }) => e.examId)).toEqual([
      examId,
    ]);

    // EV-DB: exactly one consumption and one session — the re-presentation
    // did not create a second anything.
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
    ctx.setNow(null);
  });

  it("S1 — a redeemed, not-queued session reconnects with the SAME token inside the absolute cap; no credential re-issue, no second session", async () => {
    const examId = await seedRosterExam();
    const entryId = await registerEntry(examId, "w02-s1");
    const token = await issueCredential(examId, entryId, 60);

    const t0 = new Date();
    ctx.setNow(t0);
    const redeem = await ctx.app.inject({
      method: "POST",
      url: "/api/admission-sessions/redeem",
      payload: { token },
    });
    expect(redeem.statusCode, redeem.body).toBe(200);
    const session = sessionCookieFrom(redeem);
    // Staff enrollment is normal exam setup (S1 = redeemed, NOT queued — the
    // durable admission row only appears at the queue join).
    await adminEnrollProfile(examId, entryId);
    const sessionBefore = (
      await ctx.db
        .select()
        .from(schema.admissionSessions)
        .where(eq(schema.admissionSessions.examId, examId))
    )[0]!;
    const credentialBefore = (
      await ctx.db
        .select()
        .from(schema.admissionCredentials)
        .where(eq(schema.admissionCredentials.examId, examId))
    )[0]!;

    // Disconnect gap: 5 minutes — past the 60s credential TTL, far inside
    // the session's absolute cap (closeAt + 30min late-entry buffer; the
    // exam window is 6h). Continuity is the session's, not the
    // credential's.
    ctx.setNow(new Date(t0.getTime() + 5 * 60_000));

    // Reconnect with the SAME session token: the protected read succeeds.
    const list = await ctx.app.inject({
      method: "GET",
      url: "/api/candidate/exams",
      cookies: { "admission-session": session },
    });
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json().map((e: { examId: string }) => e.examId)).toEqual([
      examId,
    ]);

    // 不重发凭证 / 不铸第二会话: the credential row and the session row are
    // unchanged — no new credential was issued for the reconnect and no
    // second session exists. (As-built note: admission sessions carry no
    // persisted last_seen column, so the ADR's "刷新 lastSeen" has no
    // writable carrier; the reconnect is a side-effect-free re-authentication
    // and leaves the row byte-identical, which is what updatedAt pins here.)
    const credentialAfter = (
      await ctx.db
        .select()
        .from(schema.admissionCredentials)
        .where(eq(schema.admissionCredentials.examId, examId))
    )[0]!;
    expect(credentialAfter.consumedAt).toEqual(credentialBefore.consumedAt);
    expect(credentialAfter.updatedAt).toEqual(credentialBefore.updatedAt);
    const sessionsAfter = await ctx.db
      .select()
      .from(schema.admissionSessions)
      .where(eq(schema.admissionSessions.examId, examId));
    expect(sessionsAfter).toHaveLength(1);
    expect(sessionsAfter[0]!.id).toBe(sessionBefore.id);
    expect(sessionsAfter[0]!.revokedAt).toBeNull();
    expect(sessionsAfter[0]!.updatedAt).toEqual(sessionBefore.updatedAt);
    ctx.setNow(null);
  });

  it("S2 — queued disconnect: the reconnected queue surface returns the SAME admission with the correct state, start then works, and nothing extra exists", async () => {
    const examId = await seedRosterExam();
    const entryId = await registerEntry(examId, "w02-s2");
    const token = await issueCredential(examId, entryId, 3_600);

    const t0 = new Date();
    ctx.setNow(t0);
    const redeem = await ctx.app.inject({
      method: "POST",
      url: "/api/admission-sessions/redeem",
      payload: { token },
    });
    expect(redeem.statusCode, redeem.body).toBe(200);
    const session = sessionCookieFrom(redeem);

    // Queue join (batchSize=1 / interval=1s: the first joiner is released
    // immediately) — the candidate is now S2: a durable admission row
    // exists, no attempt yet.
    const queueBefore = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/queue`,
      cookies: { "admission-session": session },
    });
    expect(queueBefore.statusCode, queueBefore.body).toBe(200);
    expect(queueBefore.json().status).toBe("ready");
    const admissionBefore = (
      await ctx.db
        .select()
        .from(schema.examAdmissions)
        .where(eq(schema.examAdmissions.examId, examId))
    )[0]!;
    expect(admissionBefore.admittedAt).not.toBeNull();
    expect(admissionBefore.consumedAt).toBeNull();

    // Disconnect gap while queued.
    ctx.setNow(new Date(t0.getTime() + 2 * 60_000));

    // Reconnect: the same session token re-queues onto the SAME admission
    // with the correct state (released batch 1 → ready, alone → position 1).
    const queueAfter = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/queue`,
      cookies: { "admission-session": session },
    });
    expect(queueAfter.statusCode, queueAfter.body).toBe(200);
    expect(queueAfter.json().status).toBe("ready");
    expect(queueAfter.json().position).toBe(1);

    // EV-DB: the reconnect reused the one admission row (no second join, no
    // terminal transition) — same id, same admitted fact, still unconsumed;
    // no terminated history exists for this exam.
    const admissionsAfter = await ctx.db
      .select()
      .from(schema.examAdmissions)
      .where(eq(schema.examAdmissions.examId, examId));
    expect(admissionsAfter).toHaveLength(1);
    expect(admissionsAfter[0]!.id).toBe(admissionBefore.id);
    expect(admissionsAfter[0]!.admittedAt).toEqual(admissionBefore.admittedAt);
    expect(admissionsAfter[0]!.consumedAt).toBeNull();
    expect(
      await ctx.db
        .select()
        .from(schema.examAdmissionTerminations)
        .where(eq(schema.examAdmissionTerminations.examId, examId)),
    ).toHaveLength(0);

    // The reconnected candidate then takes the paper normally.
    const start = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/start`,
      cookies: { "admission-session": session },
    });
    expect(start.statusCode, start.body).toBe(201);
    const attemptId = start.json().id as string;

    // EV-DB: exactly one admission (consumed, paired) and exactly one
    // attempt — the disconnect/reconnect added nothing.
    const admissionsFinal = await ctx.db
      .select()
      .from(schema.examAdmissions)
      .where(eq(schema.examAdmissions.examId, examId));
    expect(admissionsFinal).toHaveLength(1);
    expect(admissionsFinal[0]!.consumedAt).not.toBeNull();
    expect(admissionsFinal[0]!.consumedAttemptId).toBe(attemptId);
    const attempts = await ctx.db
      .select()
      .from(schema.examAttempts)
      .where(eq(schema.examAttempts.examId, examId));
    expect(attempts).toHaveLength(1);
    expect(attempts[0]!.id).toBe(attemptId);
    ctx.setNow(null);
  });

  it("S3 — answering disconnect: same attemptId, confirmed answers, same deadline and lease generation; continue and submit to the unique terminal state", async () => {
    const examId = await seedRosterExam();
    const entryId = await registerEntry(examId, "w02-s3");
    const token = await issueCredential(examId, entryId, 3_600);

    const t0 = new Date();
    ctx.setNow(t0);
    const redeem = await ctx.app.inject({
      method: "POST",
      url: "/api/admission-sessions/redeem",
      payload: { token },
    });
    expect(redeem.statusCode, redeem.body).toBe(200);
    const session = sessionCookieFrom(redeem);
    const queue = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/queue`,
      cookies: { "admission-session": session },
    });
    expect(queue.statusCode, queue.body).toBe(200);
    expect(queue.json().status).toBe("ready");

    const start = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/start`,
      cookies: { "admission-session": session },
    });
    expect(start.statusCode, start.body).toBe(201);
    const attemptId = start.json().id as string;
    // The lease holder token rides the start response cookie.
    const leaseToken = cookieFrom(start, `attempt-lease.${attemptId}`);
    const sessionLeaseCookies = {
      "admission-session": session,
      [`attempt-lease.${attemptId}`]: leaseToken,
    };

    // Save an identifiable answer and get its confirmation.
    const save = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${attemptId}/answers/${questionId}`,
      payload: {
        attemptId,
        questionId,
        answer: "b",
        clientSeq: 1,
        clientSavedAt: new Date().toISOString(),
        baseVersion: 0,
      },
      cookies: sessionLeaseCookies,
    });
    expect(save.statusCode, save.body).toBe(200);
    expect(save.json().accepted).toBe(true);

    const attemptBefore = (
      await ctx.db
        .select()
        .from(schema.examAttempts)
        .where(eq(schema.examAttempts.id, attemptId))
    )[0]!;
    expect(attemptBefore.status).toBe("in_progress");
    expect(attemptBefore.deadlineAt).not.toBeNull();
    const leaseBefore = (
      await ctx.db
        .select()
        .from(schema.attemptLeases)
        .where(eq(schema.attemptLeases.attemptId, attemptId))
    )[0]!;
    expect(leaseBefore.generation).toBe(0);
    expect(leaseBefore.revokedAt).toBeNull();
    expect(leaseBefore.supersededAt).toBeNull();

    // Disconnect gap mid-exam (well inside the window and the lease's
    // hygiene bound).
    ctx.setNow(new Date(t0.getTime() + 3 * 60_000));

    // Reconnect: same session token AND the original lease token — the
    // holder keeps the SAME attempt with its confirmed answers.
    const load = await ctx.app.inject({
      method: "GET",
      url: `/api/attempts/${attemptId}`,
      cookies: sessionLeaseCookies,
    });
    expect(load.statusCode, load.body).toBe(200);
    expect(load.json().id).toBe(attemptId);
    const confirmed = (
      load.json().answers as Array<{ questionId: string; answer: unknown }>
    ).find((a) => a.questionId === questionId);
    expect(confirmed?.answer).toBe("b");

    // Same effective deadline and the original lease generation: the
    // reconnect neither rewrote timing nor advanced the lease.
    const attemptAfter = (
      await ctx.db
        .select()
        .from(schema.examAttempts)
        .where(eq(schema.examAttempts.id, attemptId))
    )[0]!;
    expect(attemptAfter.status).toBe("in_progress");
    expect(attemptAfter.deadlineAt).toEqual(attemptBefore.deadlineAt);
    expect(attemptAfter.leaseGeneration).toBe(0);
    const leasesAfter = await ctx.db
      .select()
      .from(schema.attemptLeases)
      .where(eq(schema.attemptLeases.attemptId, attemptId));
    expect(leasesAfter).toHaveLength(1);
    expect(leasesAfter[0]!.id).toBe(leaseBefore.id);
    expect(leasesAfter[0]!.generation).toBe(0);
    expect(leasesAfter[0]!.tokenDigest).toBe(leaseBefore.tokenDigest);
    expect(leasesAfter[0]!.revokedAt).toBeNull();
    expect(leasesAfter[0]!.supersededAt).toBeNull();

    // Continue answering on the reconnected session (versioned update).
    const saveAgain = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${attemptId}/answers/${questionId}`,
      payload: {
        attemptId,
        questionId,
        answer: "b",
        clientSeq: 2,
        clientSavedAt: new Date().toISOString(),
        baseVersion: 1,
      },
      cookies: sessionLeaseCookies,
    });
    expect(saveAgain.statusCode, saveAgain.body).toBe(200);
    expect(saveAgain.json().accepted).toBe(true);

    // Submit → the unique terminal state (auto-graded single choice).
    const submit = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${attemptId}/submit`,
      payload: { attemptId },
      cookies: sessionLeaseCookies,
    });
    expect(submit.statusCode, submit.body).toBe(200);
    expect(submit.json().status).toBe("graded");

    const attemptsFinal = await ctx.db
      .select()
      .from(schema.examAttempts)
      .where(eq(schema.examAttempts.examId, examId));
    expect(attemptsFinal).toHaveLength(1);
    expect(attemptsFinal[0]!.id).toBe(attemptId);
    expect(attemptsFinal[0]!.status).toBe("graded");
    expect(attemptsFinal[0]!.submittedAt).not.toBeNull();
    ctx.setNow(null);
  });
});
