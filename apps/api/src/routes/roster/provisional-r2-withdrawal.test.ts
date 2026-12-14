import { randomUUID } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import { eq } from "drizzle-orm";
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
import authRoutes from "../auth.js";
import { exportRoutes } from "../export.js";
import {
  DEFAULT_CONTROL_FLAGS,
  buildExamPayload,
} from "../attempts/__tests__/attempts.testHelpers.js";

/**
 * ADR-031 Acceptance 26 (provisional half, #645 C3.2e) — the R2 withdrawal
 * rehearsal for `admission.provisional` on real PostgreSQL.
 *
 * The deployment reads its bootstrap append list ONCE per app construction,
 * so the restart is a SECOND app instance over the same isolated schema:
 * instance A appends `admission.provisional`, prepares an admitted-and-
 * answered candidate plus a queued candidate and an unredeemed ticket;
 * instance B starts with the append removed. B must keep every already-
 * admitted path alive — waiting/reconnect/save/heartbeat, ticket recovery
 * (recovery-request → approve → claim), submit, grading, publication-gated
 * score export — while NEW entry is refused with the same shape as an
 * unknown ticket. The federation half and `integration.external_result` are
 * PR-4/PR-5, not here.
 */

const ORIGINAL_PRESET = process.env.PRODUCT_PRESET;
const ORIGINAL_APPEND = process.env.PRODUCT_CAPABILITIES_APPEND;

let iso: Awaited<ReturnType<typeof setupIsolatedTestDb>>;
let appA: TestContext;
let appB: TestContext | null = null;
let courseId: string;
let questionId: string;
let examId: string;
let closeAt: Date;

interface PreparedCandidate {
  credentialToken: string;
  credentialId: string;
  session: string;
  attemptId: string;
  deadline: Date;
}

interface Prepared {
  answered: PreparedCandidate;
  queued: { session: string; attemptCount: number };
  unredeemedToken: string;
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
  await fastify.register(authRoutes, { prefix: "/auth" });
  await fastify.register(exportRoutes);
};

function useProvisionalAppended(): void {
  process.env.PRODUCT_PRESET = "standard";
  process.env.PRODUCT_CAPABILITIES_APPEND = "admission.provisional";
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
  const line = lines.find((entry) => String(entry).startsWith(`${name}=`));
  if (!line) throw new Error(`${name} cookie missing from response`);
  return String(line).split(";")[0]!.split("=").slice(1).join("=");
}

function stripRequestId(body: string): unknown {
  const parsed = JSON.parse(body) as { error: Record<string, unknown> };
  delete parsed.error.requestId;
  return parsed.error;
}

async function issueProvisional(
  app: TestContext,
  examId: string,
): Promise<{ credentialId: string; token: string }> {
  const issue = await app.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/admission-credentials`,
    payload: {
      kind: "provisional",
      operationId: `r2p-${randomUUID()}`,
      ttlSeconds: 3_600,
    },
    ...adminCookies(app),
  });
  expect(issue.statusCode, issue.body).toBe(201);
  return {
    credentialId: issue.json().credentialId as string,
    token: issue.json().token as string,
  };
}

async function redeem(app: TestContext, token: string) {
  return app.app.inject({
    method: "POST",
    url: "/api/admission-sessions/redeem",
    payload: { token },
  });
}

async function recoverWithTicket(
  app: TestContext,
  examId: string,
  token: string,
) {
  return app.app.inject({
    method: "POST",
    url: "/api/admission-sessions/recovery-request",
    payload: { examId, token },
  });
}

async function approveRecovery(
  app: TestContext,
  examId: string,
  requestId: string,
) {
  return app.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/admission-sessions/recovery-requests/${requestId}/approve`,
    payload: { verificationBasis: "考务现场核验持票人与新设备" },
    ...adminCookies(app),
  });
}

async function claimRecovery(
  app: TestContext,
  requestId: string,
  deviceToken: string,
) {
  return app.app.inject({
    method: "POST",
    url: "/api/admission-sessions/recovery-claim",
    payload: { requestId },
    cookies: { "recovery-device": deviceToken },
  });
}

async function attemptRows(app: TestContext, attemptId: string) {
  return app.db
    .select()
    .from(schema.examAttempts)
    .where(eq(schema.examAttempts.id, attemptId));
}

async function sessionRows(app: TestContext, examId: string) {
  return app.db
    .select()
    .from(schema.admissionSessions)
    .where(eq(schema.admissionSessions.examId, examId));
}

beforeAll(async () => {
  useProvisionalAppended();
  iso = await setupIsolatedTestDb({
    namespace: "provisional-r2",
    databaseUrl: resolveTestDbUrl(),
  });
  const opts = { databaseUrl: iso.databaseUrl, schemaName: iso.schemaName };
  appA = await buildTestApp(routePlugin, opts);

  courseId = randomUUID();
  questionId = randomUUID();
  const now = new Date();
  await appA.db.insert(schema.courses).values({
    id: courseId,
    organizationId: appA.org.id,
    name: "Provisional R2 Course",
    code: `PR2-${courseId.slice(0, 4)}`,
    description: "",
    createdAt: now,
    updatedAt: now,
  });
  await appA.db.insert(schema.questions).values({
    id: questionId,
    organizationId: appA.org.id,
    courseId,
    type: "text_response",
    content: "Provisional R2 rehearsal prompt",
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
    rubric: "R2 rehearsal rubric",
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
}, 60_000);

describe("Acceptance 26 — withdraw admission.provisional and restart", () => {
  it("instance A prepares an answered candidate, a queued candidate and an unredeemed ticket", async () => {
    const created = await appA.app.inject({
      method: "POST",
      url: "/api/exams",
      payload: buildExamPayload({
        title: `Provisional R2 ${randomUUID().slice(0, 6)}`,
        courseId,
        questionIds: [questionId],
        totalScore: 50,
        passingScore: 0,
        maxAttempts: 1,
        controlFlags: {
          ...DEFAULT_CONTROL_FLAGS,
          requireQueue: true,
          batchSize: 10,
          batchInterval: 1,
        },
      }),
      ...adminCookies(appA),
    });
    expect(created.statusCode, created.body).toBe(201);
    examId = created.json().id as string;
    closeAt = new Date(created.json().closeAt as string);
    const publish = await appA.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/publish`,
      ...adminCookies(appA),
    });
    expect(publish.statusCode, publish.body).toBe(200);
    expect(
      getResolvedProductConfiguration().allows("admission.provisional"),
    ).toBe(true);

    // Answered candidate: ticket → session → queue → start → save → heartbeat.
    const answeredTicket = await issueProvisional(appA, examId);
    const answeredRedeem = await redeem(appA, answeredTicket.token);
    expect(answeredRedeem.statusCode, answeredRedeem.body).toBe(200);
    const answeredSession = cookieFrom(answeredRedeem, "admission-session");
    const answeredQueue = await appA.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/queue`,
      cookies: { "admission-session": answeredSession },
    });
    expect(answeredQueue.statusCode, answeredQueue.body).toBe(200);
    expect(answeredQueue.json().status).toBe("ready");
    const answeredStart = await appA.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/start`,
      cookies: { "admission-session": answeredSession },
    });
    expect(answeredStart.statusCode, answeredStart.body).toBe(201);
    const attemptId = answeredStart.json().id as string;
    const save = await appA.app.inject({
      method: "POST",
      url: `/api/attempts/${attemptId}/answers/${questionId}`,
      payload: {
        attemptId,
        questionId,
        answer: "answer before withdrawal",
        clientSeq: 1,
        clientSavedAt: new Date().toISOString(),
        baseVersion: 0,
      },
      cookies: { "admission-session": answeredSession },
    });
    expect(save.statusCode, save.body).toBe(200);
    expect(save.json()).toMatchObject({ accepted: true, serverVersion: 1 });
    const heartbeat = await appA.app.inject({
      method: "POST",
      url: `/api/attempts/${attemptId}/heartbeat`,
      cookies: { "admission-session": answeredSession },
    });
    expect(heartbeat.statusCode, heartbeat.body).toBe(200);
    const answeredAttempt = (await attemptRows(appA, attemptId))[0]!;
    expect(answeredAttempt.status).toBe("in_progress");
    expect(answeredAttempt.leaseGeneration).toBe(0);

    // Queued-but-not-started candidate: admitted and waiting on the paper.
    const queuedTicket = await issueProvisional(appA, examId);
    const queuedRedeem = await redeem(appA, queuedTicket.token);
    expect(queuedRedeem.statusCode, queuedRedeem.body).toBe(200);
    const queuedSession = cookieFrom(queuedRedeem, "admission-session");
    const queuedQueue = await appA.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/queue`,
      cookies: { "admission-session": queuedSession },
    });
    expect(queuedQueue.statusCode, queuedQueue.body).toBe(200);
    expect(queuedQueue.json().status).toBe("ready");
    const queuedAttempts = await appA.db
      .select()
      .from(schema.examAttempts)
      .where(eq(schema.examAttempts.examId, examId));
    const queuedAttemptCount = queuedAttempts.length;
    expect(queuedAttemptCount).toBe(1);

    // A never-redeemed ticket: B must refuse it with the unknown-ticket shape.
    const unredeemed = await issueProvisional(appA, examId);

    prepared = {
      answered: {
        credentialId: answeredTicket.credentialId,
        credentialToken: answeredTicket.token,
        session: answeredSession,
        attemptId,
        deadline: answeredAttempt.deadlineAt!,
      },
      queued: {
        session: queuedSession,
        attemptCount: queuedAttemptCount,
      },
      unredeemedToken: unredeemed.token,
    };
  }, 120_000);

  it("instance B restarts without the capability: admitted paths stay live, new entry is refused", async () => {
    delete process.env.PRODUCT_CAPABILITIES_APPEND;
    resetRuntimeConfigForTest();
    resetResolvedProductConfigurationForTest();
    appB = await buildTestApp(routePlugin, {
      databaseUrl: iso.databaseUrl,
      schemaName: iso.schemaName,
    });
    const app = appB;
    expect(
      getResolvedProductConfiguration().allows("admission.provisional"),
    ).toBe(false);

    // 1. Reconnect with the EXISTING session after the ceiling withdrawal.
    const me = await app.app.inject({
      method: "GET",
      url: "/api/auth/me",
      cookies: { "admission-session": prepared.answered.session },
    });
    expect(me.statusCode, me.body).toBe(200);
    expect(me.json()).toMatchObject({ name: "临时考生" });

    // 2. Restore the saved answer and original deadline, then keep saving.
    const take = await app.app.inject({
      method: "GET",
      url: `/api/candidate/attempts/${prepared.answered.attemptId}/take`,
      cookies: { "admission-session": prepared.answered.session },
    });
    expect(take.statusCode, take.body).toBe(200);
    const question = (
      take.json().questions as Array<Record<string, unknown>>
    ).find((entry) => entry.id === questionId)!;
    expect(question.answerValue).toBe("answer before withdrawal");
    expect(take.json().effectiveDeadline).toBe(
      prepared.answered.deadline.toISOString(),
    );
    const saveAgain = await app.app.inject({
      method: "POST",
      url: `/api/attempts/${prepared.answered.attemptId}/answers/${questionId}`,
      payload: {
        attemptId: prepared.answered.attemptId,
        questionId,
        answer: "answer after withdrawal",
        clientSeq: 2,
        clientSavedAt: new Date().toISOString(),
        baseVersion: 1,
      },
      cookies: { "admission-session": prepared.answered.session },
    });
    expect(saveAgain.statusCode, saveAgain.body).toBe(200);
    expect(saveAgain.json()).toMatchObject({
      accepted: true,
      serverVersion: 2,
    });
    const heartbeat = await app.app.inject({
      method: "POST",
      url: `/api/attempts/${prepared.answered.attemptId}/heartbeat`,
      cookies: { "admission-session": prepared.answered.session },
    });
    expect(heartbeat.statusCode, heartbeat.body).toBe(200);

    // 3. The queued candidate's admission keeps working; queue is idempotent.
    const queuedQueue = await app.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/queue`,
      cookies: { "admission-session": prepared.queued.session },
    });
    expect(queuedQueue.statusCode, queuedQueue.body).toBe(200);
    expect(queuedQueue.json().status).toBe("ready");
    expect(
      (
        await app.db
          .select()
          .from(schema.examAttempts)
          .where(eq(schema.examAttempts.examId, examId))
      ).length,
    ).toBe(prepared.queued.attemptCount);

    // 4. Recovery with the CONSUMED ticket still works after withdrawal:
    //    the ceiling gates NEW entry only (D2.7/SI3).
    const recovered = await recoverWithTicket(
      app,
      examId,
      prepared.answered.credentialToken,
    );
    expect(recovered.statusCode, recovered.body).toBe(200);
    expect(recovered.body).not.toMatch(/token|digest/i);
    const requestId = recovered.json().requestId as string;
    const deviceToken = cookieFrom(recovered, "recovery-device");
    const recoveryRow = (
      await app.db
        .select()
        .from(schema.admissionSessionRecoveryRequests)
        .where(eq(schema.admissionSessionRecoveryRequests.id, requestId))
    )[0];
    expect(recoveryRow).toBeDefined();
    expect(recoveryRow!.rosterEntryId).toBeNull();
    expect(recoveryRow!.previousSessionId).not.toBeNull();

    const approved = await approveRecovery(app, examId, requestId);
    expect(approved.statusCode, approved.body).toBe(200);
    const claimed = await claimRecovery(app, requestId, deviceToken);
    expect(claimed.statusCode, claimed.body).toBe(200);
    const reissuedSession = cookieFrom(claimed, "admission-session");

    // The reissued session resumes the same attempt and saved answers.
    const reissuedTake = await app.app.inject({
      method: "GET",
      url: `/api/candidate/attempts/${prepared.answered.attemptId}/take`,
      cookies: { "admission-session": reissuedSession },
    });
    expect(reissuedTake.statusCode, reissuedTake.body).toBe(200);
    expect(
      (reissuedTake.json().questions as Array<Record<string, unknown>>).find(
        (entry) => entry.id === questionId,
      )!.answerValue,
    ).toBe("answer after withdrawal");

    // 5. Submit, grade, publish, export — all unchanged by the withdrawal.
    const submit = await app.app.inject({
      method: "POST",
      url: `/api/attempts/${prepared.answered.attemptId}/submit`,
      cookies: { "admission-session": reissuedSession },
    });
    expect(submit.statusCode, submit.body).toBe(200);
    expect(submit.json().status).toMatch(/submitted|graded/);

    const gradingQueue = await app.app.inject({
      method: "GET",
      url: `/api/admin/grading-queue?examId=${examId}`,
      ...adminCookies(app),
    });
    expect(gradingQueue.statusCode, gradingQueue.body).toBe(200);
    expect(
      (gradingQueue.json().items as Array<{ attemptId: string }>).map(
        (item) => item.attemptId,
      ),
    ).toContain(prepared.answered.attemptId);

    const graded = await app.app.inject({
      method: "POST",
      url: `/api/admin/attempts/${prepared.answered.attemptId}/grade-question`,
      payload: { questionId, score: 40, comment: "R2 rehearsal" },
      ...adminCookies(app),
    });
    expect(graded.statusCode, graded.body).toBe(200);
    expect(graded.json().fullyGraded).toBe(true);
    const gradedAttempt = (
      await attemptRows(app, prepared.answered.attemptId)
    )[0]!;
    expect(gradedAttempt.status).toBe("graded");
    expect(gradedAttempt.score).toBe(40);

    app.setNow(new Date(closeAt.getTime() + 1_000));
    const publishResults = await app.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/publish-results`,
      ...adminCookies(app),
    });
    expect(publishResults.statusCode, publishResults.body).toBe(200);

    const exported = await app.app.inject({
      method: "GET",
      url: `/api/exams/${examId}/export/scores`,
      ...adminCookies(app),
    });
    expect(exported.statusCode, exported.body).toBe(200);
    const lines = (exported.body as string)
      .replace(/^\uFEFF/, "")
      .split(/\r?\n/)
      .filter((line: string) => line.length > 0);
    expect(lines.length).toBe(2);
    const scoreIndex = lines[0]!.split(",").indexOf("成绩");
    expect(scoreIndex).toBeGreaterThanOrEqual(0);
    expect(Number(lines[1]!.split(",")[scoreIndex])).toBe(40);

    // 6. NEW entry is refused with the SAME shape as an unknown ticket.
    const unknown = await redeem(app, "unknown-provisional-token-000000000000");
    const unredeemed = await redeem(app, prepared.unredeemedToken);
    expect(unknown.statusCode, unknown.body).toBe(409);
    expect(unredeemed.statusCode, unredeemed.body).toBe(409);
    expect(stripRequestId(unredeemed.body)).toEqual(
      stripRequestId(unknown.body),
    );
    expect(await sessionRows(app, examId)).toHaveLength(3);

    // 7. NEW provisional issuance is refused by the withdrawn ceiling too.
    const blockedIssue = await app.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/admission-credentials`,
      payload: {
        kind: "provisional",
        operationId: `r2p-blocked-${randomUUID()}`,
        ttlSeconds: 3_600,
      },
      ...adminCookies(app),
    });
    expect(blockedIssue.statusCode, blockedIssue.body).toBe(400);
    expect(blockedIssue.json().error.details).toMatchObject({
      capability: "admission.provisional",
    });
  }, 120_000);
});
