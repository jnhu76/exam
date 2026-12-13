import { randomUUID } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { schema } from "@exam/db/schema/pg";
import { setupIsolatedTestDb } from "@exam/db/testIsolation";
import { resolveTestDbUrl } from "@exam/db/testDb";
import { resetRuntimeConfigForTest } from "../../config/runtimeConfig.js";
import {
  getResolvedProductConfiguration,
  resetResolvedProductConfigurationForTest,
} from "../../product/compositionRoot.js";
import { buildTestApp } from "../testHelpers.js";
import type { TestContext } from "../testHelpers.js";
import courseRoutes from "../course.js";
import questionRoutes from "../question.js";
import examRoutes from "../exam.js";
import attemptRoutes from "../attempts.js";
import admissionRosterRoutes from "../admissionRoster.js";
import admissionRedemptionRoutes from "../admissionRedemption.js";
import admissionRecoveryRoutes from "../admissionRecovery.js";
import { exportRoutes } from "../export.js";
import {
  DEFAULT_CONTROL_FLAGS,
  buildExamPayload,
} from "../attempts/__tests__/attempts.testHelpers.js";

/**
 * W4-b (#645 / Q9 R2, Owner ruling 4) — the withdrawal rehearsal on real
 * PostgreSQL.
 *
 * The static bootstrap configuration is read ONCE per app construction
 * (`apps/api/src/product/compositionRoot.ts`), so a "restart" is expressed by
 * a SECOND app instance over the SAME database: instance A starts with
 * `PRODUCT_CAPABILITIES_APPEND=admission.roster,attempt.single_device` and
 * prepares three roster candidates; instance B starts with the append list
 * REMOVED (all acceptance runs through B). The process-level composition-root
 * memory is dropped through `resetResolvedProductConfigurationForTest()` — the
 * documented test seam — before B is constructed; no request on A is issued
 * after the restart. This is the as-built constraint, not a runtime flag
 * flip: B is a new app/route graph that resolves the new environment.
 *
 * Candidates (Owner ruling 4):
 *   a) valid credential, NEVER redeemed  → B must reject redemption with the
 *      same shape as an unknown token and write nothing;
 *   b) redeemed + admitted in the queue, NO attempt → B must still release
 *      (idempotent queue) and start the paper, minting the lease from the
 *      exam's FROZEN requireSingleActiveDevice policy;
 *   c) redeemed + started + answer saved → B must still show the saved answer
 *      and original deadline, allow Admin takeover → new-device claim, and
 *      submit before that deadline.
 * Finally: manual grading, result publication and the score CSV export.
 */

const ORIGINAL_PRESET = process.env.PRODUCT_PRESET;
const ORIGINAL_APPEND = process.env.PRODUCT_CAPABILITIES_APPEND;

const KEY_A = "r2-a-unredeemed";
const KEY_B = "r2-b-queued";
const KEY_C = "r2-c-answered";
const TEXT_ANSWER_B = "b-answer-before-withdrawal";
const TEXT_ANSWER_C = "c-answer-before-withdrawal";

let iso: Awaited<ReturnType<typeof setupIsolatedTestDb>>;
let appA: TestContext;
let appB: TestContext | null = null;
let courseId: string;
let questionId: string;
let examId: string;
let closeAt: Date;

interface RosterCandidate {
  rosterEntryId: string;
  candidateProfileId: string;
  credentialId: string;
  credentialToken: string;
}

interface Prepared {
  a: RosterCandidate;
  b: RosterCandidate;
  c: RosterCandidate;
  bSession: string;
  cSession: string;
  cLease: string;
  cAttemptId: string;
  cDeadline: Date;
}

let prepared: Prepared;

const routePlugin: FastifyPluginAsync = async (fastify) => {
  await fastify.register(courseRoutes);
  await fastify.register(questionRoutes);
  await fastify.register(examRoutes, { prefix: "" });
  await fastify.register(attemptRoutes);
  await fastify.register(admissionRosterRoutes);
  await fastify.register(admissionRedemptionRoutes);
  await fastify.register(admissionRecoveryRoutes);
  await fastify.register(exportRoutes);
};

function usePairAppended(): void {
  process.env.PRODUCT_PRESET = "standard";
  process.env.PRODUCT_CAPABILITIES_APPEND =
    "admission.roster,attempt.single_device";
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
}

function adminCookies(app: TestContext) {
  return { cookies: { "auth-token": app.adminToken } };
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

async function registerRosterEntry(
  app: TestContext,
  registrationKey: string,
  name: string,
): Promise<RosterCandidate> {
  const register = await app.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/roster`,
    payload: {
      registrationKey,
      snapshot: { name, externalId: registrationKey.toUpperCase() },
    },
    ...adminCookies(app),
  });
  expect(register.statusCode, register.body).toBe(201);
  const body = register.json();
  const issue = await app.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/admission-credentials`,
    payload: {
      rosterEntryId: body.id,
      operationId: `r2-issue-${randomUUID()}`,
      ttlSeconds: 3_600,
    },
    ...adminCookies(app),
  });
  expect(issue.statusCode, issue.body).toBe(201);
  return {
    rosterEntryId: body.id as string,
    candidateProfileId: body.candidateProfileId as string,
    credentialId: issue.json().credentialId as string,
    credentialToken: issue.json().token as string,
  };
}

async function redeem(
  app: TestContext,
  token: string,
): Promise<{
  statusCode: number;
  body: string;
  response: Awaited<ReturnType<TestContext["app"]["inject"]>>;
}> {
  const response = await app.app.inject({
    method: "POST",
    url: "/api/admission-sessions/redeem",
    payload: { token },
  });
  return { statusCode: response.statusCode, body: response.body, response };
}

async function queue(app: TestContext, session: string) {
  return app.app.inject({
    method: "POST",
    url: `/api/attempts/${examId}/queue`,
    cookies: { "admission-session": session },
  });
}

async function startWithSession(app: TestContext, session: string) {
  return app.app.inject({
    method: "POST",
    url: `/api/attempts/${examId}/start`,
    cookies: { "admission-session": session },
  });
}

async function attemptRow(app: TestContext, attemptId: string) {
  const rows = await app.db
    .select()
    .from(schema.examAttempts)
    .where(eq(schema.examAttempts.id, attemptId));
  return rows[0]!;
}

async function saveReceipts(app: TestContext, attemptId: string) {
  return app.db
    .select()
    .from(schema.examAnswerSaveReceipts)
    .where(eq(schema.examAnswerSaveReceipts.attemptId, attemptId));
}

async function gradingEntries(app: TestContext, attemptId: string) {
  return app.db
    .select()
    .from(schema.attemptGradingEntries)
    .where(eq(schema.attemptGradingEntries.attemptId, attemptId));
}

async function leaseRows(app: TestContext, attemptId: string) {
  return app.db
    .select()
    .from(schema.attemptLeases)
    .where(eq(schema.attemptLeases.attemptId, attemptId));
}

async function handoffRows(app: TestContext, attemptId: string) {
  return app.db
    .select()
    .from(schema.attemptLeaseHandoffs)
    .where(eq(schema.attemptLeaseHandoffs.attemptId, attemptId));
}

async function commandReceipts(app: TestContext, attemptId: string) {
  return app.db
    .select()
    .from(schema.attemptCommandReceipts)
    .where(eq(schema.attemptCommandReceipts.attemptId, attemptId));
}

async function rosterState(app: TestContext, candidate: RosterCandidate) {
  const sessions = await app.db
    .select()
    .from(schema.admissionSessions)
    .where(
      and(
        eq(schema.admissionSessions.organizationId, app.org.id),
        eq(
          schema.admissionSessions.candidateProfileId,
          candidate.candidateProfileId,
        ),
      ),
    );
  const admissions = await app.db
    .select()
    .from(schema.examAdmissions)
    .where(
      and(
        eq(schema.examAdmissions.examId, examId),
        eq(schema.examAdmissions.candidateId, candidate.candidateProfileId),
      ),
    );
  const attempts = await app.db
    .select()
    .from(schema.examAttempts)
    .where(
      and(
        eq(schema.examAttempts.examId, examId),
        eq(schema.examAttempts.candidateId, candidate.candidateProfileId),
      ),
    );
  return { sessions, admissions, attempts };
}

beforeAll(async () => {
  usePairAppended();
  iso = await setupIsolatedTestDb({
    namespace: "r2-withdrawal",
    databaseUrl: resolveTestDbUrl(),
  });
  const opts = { databaseUrl: iso.databaseUrl, schemaName: iso.schemaName };
  appA = await buildTestApp(routePlugin, opts);

  const now = new Date();
  courseId = randomUUID();
  await appA.db.insert(schema.courses).values({
    id: courseId,
    organizationId: appA.org.id,
    name: "R2 Withdrawal Course",
    code: `R2-${courseId.slice(0, 4)}`,
    description: "",
    createdAt: now,
    updatedAt: now,
  });
  questionId = randomUUID();
  await appA.db.insert(schema.questions).values({
    id: questionId,
    organizationId: appA.org.id,
    courseId,
    type: "text_response",
    content: "R2 withdrawal rehearsal prompt",
    contentDocument: null,
    answerMode: null,
    options: [],
    standardAnswer: null,
    attachments: [],
    score: 50,
    difficulty: 1,
    tags: [],
    gradingRule: {
      multiSelectScoring: "all_correct_full",
      fillBlankMatchMode: "exact",
    },
    rubric: "R2 withdrawal rehearsal rubric",
    createdAt: now,
    updatedAt: now,
  } as never);
}, 180_000);

afterAll(async () => {
  appB?.setNow(null);
  appA.setNow(null);
  if (appB) await appB.cleanup();
  await appA.cleanup();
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

describe("W4-b R2 — withdraw the append list and restart", () => {
  it("instance A (append list on) prepares a/b/c on one published queue paper", async () => {
    const created = await appA.app.inject({
      method: "POST",
      url: "/api/exams",
      payload: buildExamPayload({
        title: `R2 Withdrawal ${randomUUID().slice(0, 6)}`,
        courseId,
        questionIds: [questionId],
        totalScore: 50,
        passingScore: 0,
        controlFlags: {
          ...DEFAULT_CONTROL_FLAGS,
          requireQueue: true,
          batchSize: 2,
          batchInterval: 1,
          requireSingleActiveDevice: true,
        },
      }),
      ...adminCookies(appA),
    });
    expect(created.statusCode, created.body).toBe(201);
    examId = created.json().id as string;
    expect(examId, `create response: ${created.body}`).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    closeAt = new Date(created.json().closeAt as string);

    const publish = await appA.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/publish`,
      ...adminCookies(appA),
    });
    expect(publish.statusCode, publish.body).toBe(200);

    // Owner ruling 3 reverse order: enable roster on the PUBLISHED paper. The
    // single-device flag was frozen at publish; the pair is now both frozen.
    const enable = await appA.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/roster-admission/enable`,
      ...adminCookies(appA),
    });
    expect(enable.statusCode, enable.body).toBe(200);
    const examRow = (
      await appA.db
        .select()
        .from(schema.exams)
        .where(eq(schema.exams.id, examId))
    )[0]!;
    expect(examRow.controlFlags.requireRosterAdmission).toBe(true);
    expect(examRow.controlFlags.requireSingleActiveDevice).toBe(true);
    expect(examRow.questionSnapshot).toHaveLength(1);
    expect(examRow.questionSnapshot![0]!.attachments).toEqual([]);

    const a = await registerRosterEntry(appA, KEY_A, "R2-甲-未兑换");
    const b = await registerRosterEntry(appA, KEY_B, "R2-乙-排队中");
    const c = await registerRosterEntry(appA, KEY_C, "R2-丙-已作答");

    // b: redeemed + admitted in the queue, NO attempt (the easily-missed state).
    const bRedeem = await redeem(appA, b.credentialToken);
    expect(bRedeem.statusCode, bRedeem.body).toBe(200);
    const bSession = cookieFrom(bRedeem.response, "admission-session");
    const bQueue = await queue(appA, bSession);
    expect(bQueue.statusCode, bQueue.body).toBe(200);
    expect(bQueue.json().status).toBe("ready");
    const bState = await rosterState(appA, b);
    expect(bState.admissions).toHaveLength(1);
    expect(bState.admissions[0]!.admittedAt).not.toBeNull();
    expect(bState.admissions[0]!.consumedAt).toBeNull();
    expect(bState.attempts).toHaveLength(0);

    // c: redeemed, started, answer saved with the generation-0 lease.
    const cRedeem = await redeem(appA, c.credentialToken);
    expect(cRedeem.statusCode, cRedeem.body).toBe(200);
    const cSession = cookieFrom(cRedeem.response, "admission-session");
    const cQueue = await queue(appA, cSession);
    expect(cQueue.statusCode, cQueue.body).toBe(200);
    expect(cQueue.json().status).toBe("ready");
    const cStart = await startWithSession(appA, cSession);
    expect(cStart.statusCode, cStart.body).toBe(201);
    const cAttemptId = cStart.json().id as string;
    const cLease = cookieFrom(cStart, `attempt-lease.${cAttemptId}`);
    const cSave = await appA.app.inject({
      method: "POST",
      url: `/api/attempts/${cAttemptId}/answers/${questionId}`,
      payload: {
        attemptId: cAttemptId,
        questionId,
        answer: TEXT_ANSWER_C,
        clientSeq: 1,
        clientSavedAt: new Date().toISOString(),
        baseVersion: 0,
      },
      cookies: {
        "admission-session": cSession,
        [`attempt-lease.${cAttemptId}`]: cLease,
      },
    });
    expect(cSave.statusCode, cSave.body).toBe(200);
    expect(cSave.json()).toMatchObject({ accepted: true, serverVersion: 1 });

    const cAttempt = await attemptRow(appA, cAttemptId);
    const cDeadline = cAttempt.deadlineAt!;
    expect(cAttempt.status).toBe("in_progress");
    expect(cAttempt.leaseGeneration).toBe(0);
    const cLeases = await leaseRows(appA, cAttemptId);
    expect(cLeases).toHaveLength(1);
    expect(cLeases[0]!.generation).toBe(0);
    expect(cLeases[0]!.supersededAt).toBeNull();
    expect(cLeases[0]!.revokedAt).toBeNull();
    expect(await handoffRows(appA, cAttemptId)).toHaveLength(0);
    expect(await commandReceipts(appA, cAttemptId)).toHaveLength(0);
    expect(await saveReceipts(appA, cAttemptId)).toHaveLength(1);
    expect(await gradingEntries(appA, cAttemptId)).toHaveLength(0);

    // a: valid credential, never redeemed; no session/admission/attempt.
    const aState = await rosterState(appA, a);
    expect(aState.sessions).toHaveLength(0);
    expect(aState.admissions).toHaveLength(0);
    expect(aState.attempts).toHaveLength(0);
    const aCredential = (
      await appA.db
        .select()
        .from(schema.admissionCredentials)
        .where(eq(schema.admissionCredentials.id, a.credentialId))
    )[0]!;
    expect(aCredential.consumedAt).toBeNull();

    // The append list really is part of THIS instance's resolved config.
    const productA = getResolvedProductConfiguration();
    expect(productA.allows("admission.roster")).toBe(true);
    expect(productA.allows("attempt.single_device")).toBe(true);

    prepared = {
      a,
      b,
      c,
      bSession,
      cSession,
      cLease,
      cAttemptId,
      cDeadline,
    };
  }, 120_000);

  it("instance B restarts without the append list and rejects a's redemption with zero writes", async () => {
    delete process.env.PRODUCT_CAPABILITIES_APPEND;
    resetRuntimeConfigForTest();
    resetResolvedProductConfigurationForTest();
    appB = await buildTestApp(routePlugin, {
      databaseUrl: iso.databaseUrl,
      schemaName: iso.schemaName,
    });

    const productB = getResolvedProductConfiguration();
    expect(productB.allows("admission.roster")).toBe(false);
    expect(productB.allows("attempt.single_device")).toBe(false);

    const before = {
      a: await rosterState(appB, prepared.a),
      rosterProfiles: (
        await appB.db
          .select()
          .from(schema.candidateProfiles)
          .where(
            and(
              eq(schema.candidateProfiles.organizationId, appB.org.id),
              eq(schema.candidateProfiles.source, "roster"),
            ),
          )
      ).length,
    };

    const unknown = await redeem(appB, "unknown-credential-token-1234567890");
    const aAttempt = await redeem(appB, prepared.a.credentialToken);
    expect(unknown.statusCode).toBe(409);
    expect(aAttempt.statusCode, aAttempt.body).toBe(409);
    const stripRequestId = (body: string) => {
      const parsed = JSON.parse(body) as { error: Record<string, unknown> };
      delete parsed.error.requestId;
      return parsed.error;
    };
    expect(stripRequestId(aAttempt.body)).toEqual(stripRequestId(unknown.body));

    const after = {
      a: await rosterState(appB, prepared.a),
      rosterProfiles: (
        await appB.db
          .select()
          .from(schema.candidateProfiles)
          .where(
            and(
              eq(schema.candidateProfiles.organizationId, appB.org.id),
              eq(schema.candidateProfiles.source, "roster"),
            ),
          )
      ).length,
    };
    expect(after).toEqual(before);
    const aCredential = (
      await appB.db
        .select()
        .from(schema.admissionCredentials)
        .where(eq(schema.admissionCredentials.id, prepared.a.credentialId))
    )[0]!;
    expect(aCredential.consumedAt).toBeNull();

    // R2 item 1: NEW roster commitments (registration + credential issuance)
    // are refused by the withdrawn ceiling too — same capability details, no
    // partial writes.
    const entriesBefore = (
      await appB.db
        .select()
        .from(schema.examRosterEntries)
        .where(eq(schema.examRosterEntries.examId, examId))
    ).length;
    const credentialsBefore = (
      await appB.db
        .select()
        .from(schema.admissionCredentials)
        .where(eq(schema.admissionCredentials.examId, examId))
    ).length;
    const blockedRegister = await appB.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/roster`,
      payload: {
        registrationKey: "r2-blocked-after-withdrawal",
        snapshot: { name: "R2 阻断" },
      },
      ...adminCookies(appB),
    });
    expect(blockedRegister.statusCode, blockedRegister.body).toBe(400);
    expect(blockedRegister.json().error.details).toMatchObject({
      capability: "admission.roster",
    });
    const blockedIssue = await appB.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/admission-credentials`,
      payload: {
        rosterEntryId: prepared.a.rosterEntryId,
        operationId: `r2-blocked-${randomUUID()}`,
        ttlSeconds: 3_600,
      },
      ...adminCookies(appB),
    });
    expect(blockedIssue.statusCode, blockedIssue.body).toBe(400);
    expect(blockedIssue.json().error.details).toMatchObject({
      capability: "admission.roster",
    });
    expect(
      (
        await appB.db
          .select()
          .from(schema.examRosterEntries)
          .where(eq(schema.examRosterEntries.examId, examId))
      ).length,
    ).toBe(entriesBefore);
    expect(
      (
        await appB.db
          .select()
          .from(schema.admissionCredentials)
          .where(eq(schema.admissionCredentials.examId, examId))
      ).length,
    ).toBe(credentialsBefore);
  }, 60_000);

  it("b is still released and starts the paper with a lease minted from the frozen single-device flag", async () => {
    const app = appB!;
    const queueRes = await queue(app, prepared.bSession);
    expect(queueRes.statusCode, queueRes.body).toBe(200);
    expect(queueRes.json().status).toBe("ready");

    const startRes = await startWithSession(app, prepared.bSession);
    expect(startRes.statusCode, startRes.body).toBe(201);
    const bAttemptId = startRes.json().id as string;
    const bLease = cookieFrom(startRes, `attempt-lease.${bAttemptId}`);

    // Frozen exam policy, not the withdrawn deployment ceiling, mints the lease.
    const bAttempt = await attemptRow(app, bAttemptId);
    expect(bAttempt.status).toBe("in_progress");
    expect(bAttempt.leaseGeneration).toBe(0);
    const bLeases = await leaseRows(app, bAttemptId);
    expect(bLeases).toHaveLength(1);
    expect(bLeases[0]!.generation).toBe(0);
    expect(bLeases[0]!.revokedAt).toBeNull();
    expect(bLeases[0]!.supersededAt).toBeNull();

    const saveRes = await app.app.inject({
      method: "POST",
      url: `/api/attempts/${bAttemptId}/answers/${questionId}`,
      payload: {
        attemptId: bAttemptId,
        questionId,
        answer: TEXT_ANSWER_B,
        clientSeq: 1,
        clientSavedAt: new Date().toISOString(),
        baseVersion: 0,
      },
      cookies: {
        "admission-session": prepared.bSession,
        [`attempt-lease.${bAttemptId}`]: bLease,
      },
    });
    expect(saveRes.statusCode, saveRes.body).toBe(200);
    expect(saveRes.json()).toMatchObject({ accepted: true, serverVersion: 1 });

    const submitRes = await app.app.inject({
      method: "POST",
      url: `/api/attempts/${bAttemptId}/submit`,
      cookies: {
        "admission-session": prepared.bSession,
        [`attempt-lease.${bAttemptId}`]: bLease,
      },
    });
    expect(submitRes.statusCode, submitRes.body).toBe(200);
    expect(submitRes.json().status).toBe("submitted");

    const submitted = await attemptRow(app, bAttemptId);
    expect(submitted.status).toBe("submitted");
    expect(submitted.submissionReason).toBe("manual");
    expect(submitted.submittedAt).not.toBeNull();
    expect(submitted.submittedAt!.getTime()).toBeLessThanOrEqual(
      submitted.deadlineAt!.getTime(),
    );
    const entries = await gradingEntries(app, bAttemptId);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.gradingMode).toBe("manual");
    expect(entries[0]!.status).toBe("pending_manual");
    expect(entries[0]!.candidateAnswer).toBe(TEXT_ANSWER_B);
  }, 60_000);

  it("c restores the saved answer and deadline, then Admin takeover → claim → submit before the original deadline", async () => {
    const app = appB!;
    const attemptId = prepared.cAttemptId;

    const oldTake = await app.app.inject({
      method: "GET",
      url: `/api/candidate/attempts/${attemptId}/take`,
      cookies: {
        "admission-session": prepared.cSession,
        [`attempt-lease.${attemptId}`]: prepared.cLease,
      },
    });
    expect(oldTake.statusCode, oldTake.body).toBe(200);
    const oldQuestion = (
      oldTake.json().questions as Array<Record<string, unknown>>
    ).find((q) => q.id === questionId)!;
    expect(oldQuestion.answerValue).toBe(TEXT_ANSWER_C);
    expect(oldTake.json().effectiveDeadline).toBe(
      prepared.cDeadline.toISOString(),
    );

    // The sanctioned new-device path: recovery-request → Admin approve →
    // recovery-claim. The approve revokes the old session; it does not submit.
    const recoveryRequest = await app.app.inject({
      method: "POST",
      url: "/api/admission-sessions/recovery-request",
      payload: { examId, registrationKey: KEY_C },
    });
    expect(recoveryRequest.statusCode, recoveryRequest.body).toBe(200);
    const requestId = recoveryRequest.json().requestId as string;
    expect(requestId).toBeTruthy();
    const recoveryDevice = cookieFrom(recoveryRequest, "recovery-device");

    const approve = await app.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/admission-sessions/recovery-requests/${requestId}/approve`,
      payload: { verificationBasis: "考务现场核验持票人" },
      ...adminCookies(app),
    });
    expect(approve.statusCode, approve.body).toBe(200);
    expect(approve.json()).toMatchObject({ approved: true, requestId });

    const oldSessionAfter = await app.app.inject({
      method: "GET",
      url: "/api/candidate/exams",
      cookies: { "admission-session": prepared.cSession },
    });
    expect(oldSessionAfter.statusCode, oldSessionAfter.body).toBe(401);

    const recoveryClaim = await app.app.inject({
      method: "POST",
      url: "/api/admission-sessions/recovery-claim",
      payload: { requestId },
      cookies: { "recovery-device": recoveryDevice },
    });
    expect(recoveryClaim.statusCode, recoveryClaim.body).toBe(200);
    expect(recoveryClaim.json().reissued).toBe(true);
    const newSession = cookieFrom(recoveryClaim, "admission-session");

    const takeoverRequest = await app.app.inject({
      method: "POST",
      url: `/api/attempts/${attemptId}/lease/takeover-request`,
      cookies: { "admission-session": newSession },
    });
    expect(takeoverRequest.statusCode, takeoverRequest.body).toBe(200);
    const takeoverRequestId = takeoverRequest.json().requestId as string;
    const operationId = randomUUID();
    const takeover = await app.app.inject({
      method: "POST",
      url: `/api/attempts/${attemptId}/lease/takeover`,
      payload: {
        operationId,
        mode: "handoff",
        expectedGeneration: 0,
        requestId: takeoverRequestId,
        basis: "candidate device replacement after withdrawal rehearsal",
      },
      ...adminCookies(app),
    });
    expect(takeover.statusCode, takeover.body).toBe(200);
    expect(takeover.json().disposition).toBe("applied");
    expect(takeover.json().resultPayload).toMatchObject({
      previousGeneration: 0,
      generation: 1,
      terminal: false,
    });

    const leaseClaim = await app.app.inject({
      method: "POST",
      url: `/api/attempts/${attemptId}/lease/claim`,
      payload: { requestId: takeoverRequestId },
      cookies: { "admission-session": newSession },
    });
    expect(leaseClaim.statusCode, leaseClaim.body).toBe(200);
    expect(leaseClaim.json()).toMatchObject({ claimed: true, generation: 1 });
    const newLease = cookieFrom(leaseClaim, `attempt-lease.${attemptId}`);

    const newTake = await app.app.inject({
      method: "GET",
      url: `/api/candidate/attempts/${attemptId}/take`,
      cookies: {
        "admission-session": newSession,
        [`attempt-lease.${attemptId}`]: newLease,
      },
    });
    expect(newTake.statusCode, newTake.body).toBe(200);
    const newQuestion = (
      newTake.json().questions as Array<Record<string, unknown>>
    ).find((q) => q.id === questionId)!;
    expect(newQuestion.answerValue).toBe(TEXT_ANSWER_C);
    expect(newTake.json().effectiveDeadline).toBe(
      prepared.cDeadline.toISOString(),
    );

    const submit = await app.app.inject({
      method: "POST",
      url: `/api/attempts/${attemptId}/submit`,
      cookies: {
        "admission-session": newSession,
        [`attempt-lease.${attemptId}`]: newLease,
      },
    });
    expect(submit.statusCode, submit.body).toBe(200);
    expect(submit.json().status).toBe("submitted");

    const submitted = await attemptRow(app, attemptId);
    expect(submitted.status).toBe("submitted");
    expect(submitted.submissionReason).toBe("manual");
    expect(submitted.deadlineAt).toEqual(prepared.cDeadline);
    expect(submitted.submittedAt!.getTime()).toBeLessThanOrEqual(
      prepared.cDeadline.getTime(),
    );
    const entries = await gradingEntries(app, attemptId);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.status).toBe("pending_manual");
    expect(entries[0]!.candidateAnswer).toBe(TEXT_ANSWER_C);

    const leases = await leaseRows(app, attemptId);
    expect(leases).toHaveLength(2);
    const active = leases.filter(
      (l) => l.revokedAt === null && l.supersededAt === null,
    );
    expect(active).toHaveLength(1);
    expect(active[0]!.generation).toBe(1);
    const superseded = leases.find((l) => l.generation === 0)!;
    expect(superseded.supersededAt).not.toBeNull();
    const handoffs = await handoffRows(app, attemptId);
    expect(handoffs).toHaveLength(1);
    expect(handoffs[0]!.consumedAt).not.toBeNull();
    const receipts = (await commandReceipts(app, attemptId)).filter(
      (r) => r.commandType === "lease_takeover",
    );
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.outcome).toBe("applied");
  }, 60_000);

  it("grades the two submissions, publishes results and exports exactly b/c", async () => {
    const app = appB!;
    const queueList = await app.app.inject({
      method: "GET",
      url: `/api/admin/grading-queue?examId=${examId}`,
      ...adminCookies(app),
    });
    expect(queueList.statusCode, queueList.body).toBe(200);
    const queueBody = queueList.json() as {
      items: Array<{ attemptId: string }>;
      total: number;
    };
    expect(queueBody.total).toBe(2);
    expect(queueBody.items.map((item) => item.attemptId).sort()).toEqual(
      [
        (await rosterState(app, prepared.b)).attempts[0]!.id,
        prepared.cAttemptId,
      ].sort(),
    );

    const bAttemptId = (await rosterState(app, prepared.b)).attempts[0]!.id;
    for (const [attemptId, score] of [
      [bAttemptId, 30],
      [prepared.cAttemptId, 45],
    ] as const) {
      const graded = await app.app.inject({
        method: "POST",
        url: `/api/admin/attempts/${attemptId}/grade-question`,
        payload: { questionId, score, comment: "R2 rehearsal" },
        ...adminCookies(app),
      });
      expect(graded.statusCode, graded.body).toBe(200);
      expect(graded.json().fullyGraded).toBe(true);
    }

    for (const [attemptId, answer, score] of [
      [bAttemptId, TEXT_ANSWER_B, 30],
      [prepared.cAttemptId, TEXT_ANSWER_C, 45],
    ] as const) {
      const row = await attemptRow(app, attemptId);
      expect(row.status).toBe("graded");
      expect(row.score).toBe(score);
      const entries = await gradingEntries(app, attemptId);
      expect(entries).toHaveLength(1);
      expect(entries[0]!.status).toBe("completed_manual");
      expect(entries[0]!.earnedScore).toBe(score);
      expect(entries[0]!.candidateAnswer).toBe(answer);
    }

    // a never entered: no attempt row exists for the unredeemed candidate.
    expect((await rosterState(app, prepared.a)).attempts).toHaveLength(0);

    // The exam has ended by its scheduled window; publish, then export.
    app.setNow(new Date(closeAt.getTime() + 1_000));
    const publish = await app.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/publish-results`,
      ...adminCookies(app),
    });
    expect(publish.statusCode, publish.body).toBe(200);
    expect(publish.json().ok).toBe(true);

    const exported = await app.app.inject({
      method: "GET",
      url: `/api/exams/${examId}/export/scores`,
      ...adminCookies(app),
    });
    expect(exported.statusCode, exported.body).toBe(200);
    const responseBody = exported.body as string;
    const lines: string[] = responseBody
      .replace(/^\uFEFF/, "")
      .split(/\r?\n/)
      .filter((line: string) => line.length > 0);
    const header = lines[0]!.split(",");
    const scoreIndex = header.indexOf("成绩");
    expect(scoreIndex).toBeGreaterThanOrEqual(0);
    const dataRows = lines.slice(1);
    expect(dataRows).toHaveLength(2);
    const exportedScores = dataRows
      .map((line: string) => Number(line.split(",")[scoreIndex]))
      .sort((left: number, right: number) => left - right);
    expect(exportedScores).toEqual([30, 45]);
  }, 60_000);
});
