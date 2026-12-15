import { createSign, generateKeyPairSync, randomUUID } from "node:crypto";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateToken, hashToken } from "@exam/auth/tokens";
import { hashPassword } from "@exam/auth/password";
import { signJWT } from "@exam/auth/session";
import { createExternalIssuerRepo } from "@exam/db/repository/externalIssuerRepo";
import { createExternalExamBindingRepo } from "@exam/db/repository/externalExamBindingRepo";
import { createExternalIdentityBindingRepo } from "@exam/db/repository/externalIdentityBindingRepo";
import { createCandidateRepo } from "@exam/db/repository/candidateRepo";
import { schema } from "@exam/db/schema/pg";
import { createDatabase } from "@exam/db/database";
import { setupIsolatedTestDb } from "@exam/db/testIsolation";
import { resolveTestDbUrl } from "@exam/db/testDb";
import { executeInTransaction, hasPostgresErrorCode } from "@exam/db/types";
import { createAttemptGradingEntryRepo } from "@exam/db/repository/attemptGradingEntryRepo";
import { createAttemptInterruptionEventRepo } from "@exam/db/repository/attemptInterruptionEventRepo";
import { createAttemptInterruptionRepo } from "@exam/db/repository/attemptInterruptionRepo";
import { createAttemptTimeAdjustmentRepo } from "@exam/db/repository/attemptTimeAdjustmentRepo";
import { createAttemptRepo } from "@exam/db/repository/attemptRepo";
import { createEnrollmentRepo } from "@exam/db/repository/enrollmentRepo";
import { createExamRepo } from "@exam/db/repository/examRepo";
import {
  finalizeGrading,
  grantAttemptTime,
  lockEnrollmentAndAttempt,
  prepareReconciledAttemptMutation,
  restoreInterruptedAttempt,
} from "@exam/exam-engine";
import type { RequestContext } from "@exam/domain";
import { autoSubmitAndGrade } from "../../plugins/deadlineScanner.js";
import { takeoverAttemptLease } from "../../orchestrators/leaseTakeoverExecution.js";
import {
  createExamEngineRepos,
  createGradingWorksetRepoAdapter,
  createInterruptionEpisodeRepoAdapter,
  createInterruptionEventRepoAdapter,
  createTimeAdjustmentRepoAdapter,
} from "../../adapters/repoAdapters.js";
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
import admissionRosterRoutes from "../admissionRoster.js";
import admissionRedemptionRoutes from "../admissionRedemption.js";
import admissionRecoveryRoutes from "../admissionRecovery.js";
import federationRoutes from "../federation.js";
import integrationAdminRoutes from "../integrationAdmin.js";
import { createDeferred, type Deferred } from "../../testing/barrier.js";

/**
 * ADR-031 D7 lock order for D2.7 approval/claim (#645, C3.2e).
 *
 * The unified lock order for both commands is
 *
 *     exam row → candidate profile → admission session(s) → request CAS
 *
 * and clearance (`roster-admission/enable`) is the exam-row writer that
 * serializes against them (Acceptance 25). The reverse edge — the claim
 * holds the exam row and its `bound_attempt_id` insert takes a KEY SHARE on
 * the attempt row held by the engine — is explicitly OUTSIDE the unified
 * order: PostgreSQL detects the cycle, aborts one side with `40P01`, and
 * `executeInTransaction` retries the claim; the only acceptable outcome is
 * convergence (success or same-shape 409), exactly one consumed request, one
 * extra session and no duplicate audit.
 *
 * These tests are deterministic: every schedule is forced by row locks and a
 * bounded liveness predicate on pg_stat_activity; a missing waiter fails
 * loudly instead of sleep-and-hope.
 */

const ORIGINAL_PRESET = process.env.PRODUCT_PRESET;
const ORIGINAL_APPEND = process.env.PRODUCT_CAPABILITIES_APPEND;
const ORIGINAL_AUDIENCE = process.env.FEDERATION_AUDIENCE;

/**
 * Bounded failure horizon for the negative "does not wait on the exam row"
 * assertions. The command result is the real signal; this timer only turns a
 * missed negative (an unexpected lock wait) into a loud failure. 10s matches
 * the repository's redemption-revocation-race precedent.
 */
const NEGATIVE_WAIT_BOUND_MS = 10_000;

let iso: Awaited<ReturnType<typeof setupIsolatedTestDb>>;
let ctx: TestContext;
// Two app instances give the concurrent-claim test two independent DB
// connections (the isolated-schema handle pins max:1).
let secondCtx: TestContext;
// The isolated-schema handle pins max:1, so parked transactions and the
// liveness observer each need their OWN dedicated connection.
let sideConn: Awaited<ReturnType<typeof createDatabase>>;
let observerConn: Awaited<ReturnType<typeof createDatabase>>;
let courseId: string;
let questionId: string;
// A second active Admin: the rebind review command's reviewer identity is
// the authenticated caller and must differ from the requester (D3.2 :901-903).
let reviewerToken: string;

const routePlugin: FastifyPluginAsync = async (fastify) => {
  await fastify.register(courseRoutes);
  await fastify.register(questionRoutes);
  await fastify.register(examRoutes, { prefix: "" });
  await fastify.register(attemptRoutes);
  await fastify.register(admissionRosterRoutes);
  await fastify.register(admissionRedemptionRoutes);
  await fastify.register(admissionRecoveryRoutes);
  await fastify.register(federationRoutes);
  await fastify.register(integrationAdminRoutes);
};

function useAdmissionCeiling(): void {
  process.env.PRODUCT_CAPABILITIES_APPEND =
    "admission.roster,attempt.single_device,admission.provisional,admission.federated";
  process.env.FEDERATION_AUDIENCE = "launch-lock-order.exam.internal";
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
}

function adminCookies() {
  return { cookies: { "auth-token": ctx.adminToken } };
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

async function seedExam(
  overrides: {
    requireRosterAdmission?: boolean;
    interruptionTimePolicy?: "strict" | "operator_incident";
  } = {},
): Promise<string> {
  const now = ctx.app.now();
  const id = randomUUID();
  await ctx.db.insert(schema.exams).values({
    id,
    organizationId: ctx.org.id,
    title: `Lock Order ${id.slice(0, 4)}`,
    description: "",
    courseId,
    status: "published",
    timingMode: "timed_window",
    durationMinutes: 60,
    openAt: new Date(now.getTime() - 60_000),
    closeAt: new Date(now.getTime() + 24 * 3_600_000),
    passingScore: 0,
    totalScore: 100,
    questionSelectionMode: "manual",
    questionIds: [questionId],
    questionSnapshot: [
      {
        originalQuestionId: questionId,
        type: "true_false",
        content: "1+1=2",
        contentDocument: null,
        answerMode: null,
        attachments: [],
        options: [],
        standardAnswer: "true",
        score: 100,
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
      requireQueue: false,
      requireRosterAdmission: overrides.requireRosterAdmission ?? false,
      requireSingleActiveDevice: false,
      batchSize: 10,
      batchInterval: 3,
      restrictIp: false,
      requireLockdown: false,
      showResultImmediately: true,
    },
    retakePolicy: "unlimited",
    scoreStrategy: "highest",
    maxAttempts: 1,
    latestStartOffsetMinutes: null,
    minSubmitAfterStartMinutes: null,
    resultPublicationMode: "immediate",
    resultsPublishedAt: null,
    interruptionTimePolicy: overrides.interruptionTimePolicy ?? "strict",
    interruptionGracePerIncidentSeconds: null,
    interruptionGracePerAttemptSeconds: null,
    syncStartedAt: null,
    createdAt: now,
    updatedAt: now,
  } as never);
  return id;
}

interface CandidateFixture {
  examId: string;
  credentialId: string;
  credentialToken: string;
  sessionId: string;
  attemptId: string;
  candidateProfileId: string;
}

async function prepareStartedCandidate(
  overrides: {
    requireRosterAdmission?: boolean;
    interruptionTimePolicy?: "strict" | "operator_incident";
  } = {},
): Promise<CandidateFixture> {
  const examId = await seedExam(overrides);
  const issue = await ctx.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/admission-credentials`,
    payload: {
      kind: "provisional",
      operationId: `op-${randomUUID()}`,
      ttlSeconds: 3_600,
    },
    ...adminCookies(),
  });
  expect(issue.statusCode, issue.body).toBe(201);
  const credentialId = issue.json().credentialId as string;
  const credentialToken = issue.json().token as string;
  const redeem = await ctx.app.inject({
    method: "POST",
    url: "/api/admission-sessions/redeem",
    payload: { token: issue.json().token as string },
  });
  expect(redeem.statusCode, redeem.body).toBe(200);
  const sessionCookie = cookieFrom(redeem, "admission-session");
  const session = (
    await ctx.db
      .select()
      .from(schema.admissionSessions)
      .where(eq(schema.admissionSessions.examId, examId))
  )[0]!;
  const start = await ctx.app.inject({
    method: "POST",
    url: `/api/attempts/${examId}/start`,
    cookies: { "admission-session": sessionCookie },
  });
  expect(start.statusCode, start.body).toBe(201);
  return {
    examId,
    credentialId,
    credentialToken,
    sessionId: session.id,
    attemptId: start.json().id as string,
    candidateProfileId: session.candidateProfileId,
  };
}

async function insertRequest(
  fixture: CandidateFixture,
  options: { approved: boolean },
): Promise<{ requestId: string; deviceToken: string }> {
  const requestId = randomUUID();
  const deviceToken = generateToken();
  const now = ctx.app.now();
  await ctx.db.insert(schema.admissionSessionRecoveryRequests).values({
    id: requestId,
    organizationId: ctx.org.id,
    examId: fixture.examId,
    rosterEntryId: null,
    candidateProfileId: fixture.candidateProfileId,
    previousSessionId: fixture.sessionId,
    deviceTokenDigest: hashToken(deviceToken),
    expiresAt: new Date(now.getTime() + 15 * 60_000),
    approvedAt: options.approved ? now : null,
    approvedBy: options.approved ? ctx.admin.id : null,
    consumedAt: null,
    newSessionId: null,
    verificationBasis: options.approved ? "考务现场核验" : null,
    createdAt: now,
    updatedAt: now,
  } as never);
  return { requestId, deviceToken };
}

function approve(requestId: string, examId: string) {
  return ctx.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/admission-sessions/recovery-requests/${requestId}/approve`,
    payload: { verificationBasis: "考务现场核验持票人" },
    ...adminCookies(),
  });
}

function claim(requestId: string, deviceToken: string) {
  return ctx.app.inject({
    method: "POST",
    url: "/api/admission-sessions/recovery-claim",
    payload: { requestId },
    cookies: { "recovery-device": deviceToken },
  });
}

function claimVia(app: TestContext, requestId: string, deviceToken: string) {
  return app.app.inject({
    method: "POST",
    url: "/api/admission-sessions/recovery-claim",
    payload: { requestId },
    cookies: { "recovery-device": deviceToken },
  });
}

function approveVia(app: TestContext, requestId: string, examId: string) {
  return app.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/admission-sessions/recovery-requests/${requestId}/approve`,
    payload: { verificationBasis: "考务现场核验持票人" },
    ...adminCookies(),
  });
}

/**
 * Bounded liveness predicate: resolve when some OTHER backend is waiting on
 * a lock while running a statement that matches `needle`. A miss throws, so
 * a scheduler that silently failed to park cannot produce a false green.
 */
async function waitForLockWait(
  needle: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = await observerConn.sql<{ count: number }[]>`
      select count(*)::int as count
      from pg_stat_activity
      where datname = current_database()
        and wait_event_type = 'Lock'
        and state = 'active'
        and pid <> pg_backend_pid()
        and query like ${`%${needle}%`}
    `;
    if (rows[0]!.count > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`no backend observed waiting for lock on ${needle}`);
}

interface HeldExamLock {
  locked: Deferred<void>;
  release: () => void;
  done: Promise<unknown>;
}

/**
 * Parks a dedicated connection inside a transaction that holds the exam row
 * in the given mode (optionally flipping the roster flag before commit).
 * `done` settles on COMMIT (or with the transaction error).
 */
function holdExamRow(args: {
  examId: string;
  mode: "update" | "no key update";
  enableRosterAdmission?: boolean;
}): HeldExamLock {
  const locked = createDeferred<void>("exam row locked");
  const releaseGate = createDeferred<void>("exam row released");
  const run = async () => {
    await sideConn.db.transaction(async (tx) => {
      await tx.execute(
        sql.raw(
          `select id from exams where id = '${args.examId}' for ${args.mode}`,
        ),
      );
      if (args.enableRosterAdmission) {
        await tx.execute(
          sql.raw(
            `update exams set control_flags = jsonb_set(control_flags, '{requireRosterAdmission}', 'true'::jsonb), updated_at = now() where id = '${args.examId}'`,
          ),
        );
      }
      locked.resolve();
      await releaseGate.promise;
    });
  };
  const done = run();
  done.catch(() => undefined);
  return {
    locked,
    release: () => releaseGate.resolve(),
    done,
  };
}

/**
 * Runs `command` and requires it to be parked on the held exam row before
 * the holder is released. A command that completes while the lock is still
 * held (the as-built behavior) fails the assertion; the holder is always
 * released so the test cannot leak a transaction.
 */
async function requireExamLockWait(
  command: Promise<{ statusCode: number; body: string }>,
  holder: HeldExamLock,
): Promise<{ statusCode: number; body: string }> {
  await holder.locked.promise;
  const settled = command.then((response) => ({
    kind: "done" as const,
    response,
  }));
  const waiting = waitForLockWait('from "exams"').then(() => ({
    kind: "wait" as const,
  }));
  try {
    const outcome = await Promise.race([settled, waiting]);
    expect(
      outcome.kind,
      "command must wait on the held exam row (D7 unified lock order)",
    ).toBe("wait");
  } finally {
    holder.release();
  }
  return command;
}

interface RosterRecoveryFixture {
  examId: string;
  requestId: string;
  deviceToken: string;
}

/** Roster-shaped recovery request (the roster path must keep its as-built
 * lock shape: no exam-row lock). */
async function prepareRosterRecovery(): Promise<RosterRecoveryFixture> {
  const examId = await seedExam({ requireRosterAdmission: true });
  const registrationKey = `lock-roster-${randomUUID().slice(0, 8)}`;
  const register = await ctx.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/roster`,
    payload: { registrationKey, snapshot: { name: "名册考生" } },
    ...adminCookies(),
  });
  expect(register.statusCode, register.body).toBe(201);
  const issue = await ctx.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/admission-credentials`,
    payload: {
      rosterEntryId: register.json().id as string,
      operationId: `op-${randomUUID()}`,
      ttlSeconds: 3_600,
    },
    ...adminCookies(),
  });
  expect(issue.statusCode, issue.body).toBe(201);
  const redeem = await ctx.app.inject({
    method: "POST",
    url: "/api/admission-sessions/redeem",
    payload: { token: issue.json().token as string },
  });
  expect(redeem.statusCode, redeem.body).toBe(200);
  const recovery = await ctx.app.inject({
    method: "POST",
    url: "/api/admission-sessions/recovery-request",
    payload: { examId, registrationKey },
  });
  expect(recovery.statusCode, recovery.body).toBe(200);
  return {
    examId,
    requestId: recovery.json().requestId as string,
    deviceToken: cookieFrom(recovery, "recovery-device"),
  };
}

function sessionRows(examId: string) {
  return ctx.db
    .select()
    .from(schema.admissionSessions)
    .where(eq(schema.admissionSessions.examId, examId));
}

function recoveryRows(examId: string) {
  return ctx.db
    .select()
    .from(schema.admissionSessionRecoveryRequests)
    .where(eq(schema.admissionSessionRecoveryRequests.examId, examId));
}

beforeAll(async () => {
  useAdmissionCeiling();
  iso = await setupIsolatedTestDb({
    namespace: "admission-lock-order",
    databaseUrl: resolveTestDbUrl(),
  });
  ctx = await buildTestApp(routePlugin, {
    databaseUrl: iso.databaseUrl,
    schemaName: iso.schemaName,
  });
  sideConn = await createDatabase(iso.databaseUrl, iso.schemaName);
  observerConn = await createDatabase(iso.databaseUrl, iso.schemaName);
  secondCtx = await buildTestApp(routePlugin, {
    databaseUrl: iso.databaseUrl,
    schemaName: iso.schemaName,
  });
  courseId = randomUUID();
  questionId = randomUUID();
  await ctx.db.insert(schema.courses).values({
    id: courseId,
    organizationId: ctx.org.id,
    name: "Lock Order Course",
    code: `LOC-${courseId.slice(0, 4)}`,
    description: "",
    createdAt: ctx.app.now(),
    updatedAt: ctx.app.now(),
  });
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
    score: 100,
    difficulty: 1,
    tags: [],
    gradingRule: {
      multiSelectScoring: "all_correct_full",
      fillBlankMatchMode: "exact",
    },
    rubric: null,
    createdAt: ctx.app.now(),
    updatedAt: ctx.app.now(),
  } as never);

  // Second Admin (the rebind-review caller): the reviewer identity is the
  // authenticated context and must differ from the requester (D3.2 :901-903).
  const reviewerId = randomUUID();
  await ctx.db.insert(schema.users).values({
    id: reviewerId,
    organizationId: ctx.org.id,
    username: `lock-reviewer-${reviewerId.slice(0, 8)}`,
    passwordHash: await hashPassword("lock-reviewer-pass"),
    name: "Lock Order Reviewer",
    role: "Admin",
    isActive: true,
    createdAt: ctx.app.now(),
    updatedAt: ctx.app.now(),
  });
  await ctx.db.insert(schema.userRoleAssignments).values({
    id: randomUUID(),
    organizationId: ctx.org.id,
    userId: reviewerId,
    role: "Admin" as never,
    isPrimary: true,
    isActive: true,
    createdAt: ctx.app.now(),
    updatedAt: ctx.app.now(),
  });
  reviewerToken = signJWT(
    {
      actorId: reviewerId,
      role: "Admin",
      organizationId: ctx.org.id,
      authEpoch: 0,
    },
    getRuntimeConfig().authSecret.jwtSecret,
  );
}, 180_000);

afterAll(async () => {
  await secondCtx.cleanup();
  await sideConn.sql.end();
  await observerConn.sql.end();
  await ctx.cleanup();
  await iso.cleanup();
  if (ORIGINAL_PRESET === undefined) delete process.env.PRODUCT_PRESET;
  else process.env.PRODUCT_PRESET = ORIGINAL_PRESET;
  if (ORIGINAL_APPEND === undefined) {
    delete process.env.PRODUCT_CAPABILITIES_APPEND;
  } else {
    process.env.PRODUCT_CAPABILITIES_APPEND = ORIGINAL_APPEND;
  }
  if (ORIGINAL_AUDIENCE === undefined) {
    delete process.env.FEDERATION_AUDIENCE;
  } else {
    process.env.FEDERATION_AUDIENCE = ORIGINAL_AUDIENCE;
  }
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
}, 60_000);

describe("D2.7 approval/claim lock order and clearance exclusion", () => {
  it(
    "approval waits for the held exam row (D7: exam → profile → session → request)",
    { timeout: 20_000 },
    async () => {
      const fixture = await prepareStartedCandidate();
      const { requestId } = await insertRequest(fixture, { approved: false });
      const holder = holdExamRow({ examId: fixture.examId, mode: "update" });

      try {
        const response = await requireExamLockWait(
          approve(requestId, fixture.examId),
          holder,
        );
        expect(response.statusCode, response.body).toBe(200);
      } finally {
        holder.release();
        await holder.done;
      }
    },
  );

  it(
    "claim waits for the held exam row after approval",
    { timeout: 20_000 },
    async () => {
      const fixture = await prepareStartedCandidate();
      const { requestId, deviceToken } = await insertRequest(fixture, {
        approved: true,
      });
      // FOR NO KEY UPDATE is the discriminator: it blocks the claim's explicit
      // exam-row lock but NOT the incidental FK KEY SHARE of the session
      // insert, so a waiting claim proves the explicit lock exists.
      const holder = holdExamRow({
        examId: fixture.examId,
        mode: "no key update",
      });

      try {
        const response = await requireExamLockWait(
          claim(requestId, deviceToken),
          holder,
        );
        expect(response.statusCode, response.body).toBe(200);
        expect(await sessionRows(fixture.examId)).toHaveLength(2);
      } finally {
        holder.release();
        await holder.done;
      }
    },
  );

  it(
    "approval and claim triggered together converge: no 500, at most one consumption and one session",
    { timeout: 20_000 },
    async () => {
      const fixture = await prepareStartedCandidate();
      const { requestId, deviceToken } = await insertRequest(fixture, {
        approved: false,
      });

      const [approval, claimed] = await Promise.all([
        approve(requestId, fixture.examId),
        claim(requestId, deviceToken),
      ]);
      expect(approval.statusCode, approval.body).toBeLessThan(500);
      expect(claimed.statusCode, claimed.body).toBeLessThan(500);
      expect([200, 409]).toContain(approval.statusCode);
      expect([200, 409]).toContain(claimed.statusCode);

      const request = (await recoveryRows(fixture.examId))[0]!;
      const sessions = await sessionRows(fixture.examId);
      if (claimed.statusCode === 200) {
        // Delivery implies the approval committed; exactly one new session.
        expect(approval.statusCode, approval.body).toBe(200);
        expect(request.consumedAt).not.toBeNull();
        expect(sessions).toHaveLength(2);
      } else {
        expect(claimed.statusCode).toBe(409);
        expect(request.consumedAt).toBeNull();
        expect(sessions).toHaveLength(1);
      }

      await ctx.drainAuditWritesStrict();
      const audits = (
        await ctx.db
          .select()
          .from(schema.auditLogs)
          .where(eq(schema.auditLogs.action, "admission.session.reissue"))
      ).filter(
        (entry) =>
          (entry.metadata as Record<string, unknown>).recoveryRequestId ===
          requestId,
      );
      expect(audits).toHaveLength(
        (approval.statusCode === 200 ? 1 : 0) +
          (claimed.statusCode === 200 ? 1 : 0),
      );
    },
  );

  it(
    "clearance × approval: the committed flag turns the waiting approval into a 409",
    { timeout: 20_000 },
    async () => {
      const fixture = await prepareStartedCandidate();
      const { requestId } = await insertRequest(fixture, { approved: false });
      const holder = holdExamRow({
        examId: fixture.examId,
        mode: "no key update",
        enableRosterAdmission: true,
      });

      let response: { statusCode: number; body: string };
      try {
        response = await requireExamLockWait(
          approve(requestId, fixture.examId),
          holder,
        );
      } finally {
        // The holder must COMMIT the flag write before the command's lock wait
        // can resolve; requireExamLockWait releases after observing the wait.
        holder.release();
        await holder.done;
      }
      expect(response!.statusCode, response!.body).toBe(409);
      expect((await recoveryRows(fixture.examId))[0]!.approvedAt).toBeNull();
    },
  );

  it(
    "clearance × claim: the committed flag turns the waiting claim into a 409 with no session",
    { timeout: 20_000 },
    async () => {
      const fixture = await prepareStartedCandidate();
      const { requestId, deviceToken } = await insertRequest(fixture, {
        approved: true,
      });
      const holder = holdExamRow({
        examId: fixture.examId,
        mode: "no key update",
        enableRosterAdmission: true,
      });

      let response: { statusCode: number; body: string };
      try {
        response = await requireExamLockWait(
          claim(requestId, deviceToken),
          holder,
        );
      } finally {
        holder.release();
        await holder.done;
      }
      expect(response!.statusCode, response!.body).toBe(409);
      expect(await sessionRows(fixture.examId)).toHaveLength(1);
      expect((await recoveryRows(fixture.examId))[0]!.consumedAt).toBeNull();
    },
  );

  it(
    "clearance sees an approval committed while it waits on the exam row (READ COMMITTED)",
    { timeout: 30_000 },
    async () => {
      const fixture = await prepareStartedCandidate();
      const { requestId } = await insertRequest(fixture, { approved: false });
      const now = ctx.app.now();
      // Establish a clearance-clean baseline: the previous session is
      // revoked and the attempt is terminal, so a snapshot taken before the
      // approval commits sees NO blocker. Only the approval's committed
      // `approved_at` turns the clearance into a 409.
      await ctx.db
        .update(schema.admissionSessions)
        .set({ revokedAt: now })
        .where(eq(schema.admissionSessions.id, fixture.sessionId));
      await ctx.db
        .update(schema.examAttempts)
        .set({ status: "submitted", submittedAt: now })
        .where(eq(schema.examAttempts.id, fixture.attemptId));

      const ADVISORY_KEY = 742003;
      await ctx.db.execute(
        sql.raw(`
        CREATE OR REPLACE FUNCTION tmp_approval_clearance_park() RETURNS trigger AS $$
        BEGIN
          PERFORM pg_advisory_xact_lock(${ADVISORY_KEY});
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;
      `),
      );
      await ctx.db.execute(
        sql.raw(
          "DROP TRIGGER IF EXISTS tmp_approval_clearance_park ON admission_session_recovery_requests;",
        ),
      );
      await ctx.db.execute(
        sql.raw(
          `CREATE TRIGGER tmp_approval_clearance_park AFTER UPDATE ON admission_session_recovery_requests FOR EACH ROW WHEN (NEW.approved_at IS NOT NULL AND NEW.exam_id = '${fixture.examId}') EXECUTE FUNCTION tmp_approval_clearance_park();`,
        ),
      );
      await observerConn.sql`select pg_advisory_lock(${ADVISORY_KEY})`;

      const approval = approveVia(secondCtx, requestId, fixture.examId);
      approval.catch(() => undefined);
      let clearance: Promise<{ statusCode: number; body: string }> | undefined;
      try {
        // The approval parks AFTER its approved_at write, holding the exam
        // row. The clearance then takes its snapshot and queues behind it.
        await waitForLockWait("admission_session_recovery_requests");
        clearance = ctx.app.inject({
          method: "POST",
          url: `/api/exams/${fixture.examId}/roster-admission/enable`,
          ...adminCookies(),
        });
        await waitForLockWait('from "exams"');
      } finally {
        await observerConn.sql`select pg_advisory_unlock(${ADVISORY_KEY})`;
      }
      const [approvalResponse, clearanceResponse] = await Promise.all([
        approval,
        clearance!,
      ]);
      try {
        expect(approvalResponse.statusCode, approvalResponse.body).toBe(200);
        expect(clearanceResponse.statusCode, clearanceResponse.body).toBe(409);
        const exam = await ctx.db
          .select()
          .from(schema.exams)
          .where(eq(schema.exams.id, fixture.examId));
        expect(exam[0]!.controlFlags.requireRosterAdmission).toBe(false);
      } finally {
        await ctx.db.execute(
          sql.raw(
            "DROP TRIGGER IF EXISTS tmp_approval_clearance_park ON admission_session_recovery_requests;",
          ),
        );
        await ctx.db.execute(
          sql.raw("DROP FUNCTION IF EXISTS tmp_approval_clearance_park();"),
        );
      }
    },
  );
});

/**
 * Reverse edge claim × engine (D7 boundary 1). Every engine seam that holds
 * the attempt row and then asks for the exam row forms the same cycle: a
 * claim that holds the exam row while inserting `bound_attempt_id` waits on
 * the attempt's KEY SHARE. This probe exercises that generic edge with one
 * real attempt-row holder; per-seam success/409 coverage belongs to those
 * engine suites.
 */

describe("D2.7 roster reissue keeps the as-built lock shape", () => {
  it(
    "roster approval does not wait on the exam row",
    { timeout: 20_000 },
    async () => {
      const fixture = await prepareRosterRecovery();
      // FOR NO KEY UPDATE conflicts with an explicit exam lock but not with
      // the FK KEY SHARE of the session insert, so it isolates the roster
      // path's (absent) exam-row lock.
      const holder = holdExamRow({
        examId: fixture.examId,
        mode: "no key update",
      });
      await holder.locked.promise;
      try {
        const response = await Promise.race([
          approve(fixture.requestId, fixture.examId),
          new Promise<never>((_, reject) =>
            setTimeout(
              () => reject(new Error("approval waited on the exam row")),
              NEGATIVE_WAIT_BOUND_MS,
            ),
          ),
        ]);
        expect(response.statusCode, response.body).toBe(200);
      } finally {
        holder.release();
        await holder.done;
      }
    },
  );

  it(
    "roster claim does not wait on the exam row",
    { timeout: 20_000 },
    async () => {
      const fixture = await prepareRosterRecovery();
      const approved = await approve(fixture.requestId, fixture.examId);
      expect(approved.statusCode, approved.body).toBe(200);

      const holder = holdExamRow({
        examId: fixture.examId,
        mode: "no key update",
      });
      await holder.locked.promise;
      try {
        const response = await Promise.race([
          claim(fixture.requestId, fixture.deviceToken),
          new Promise<never>((_, reject) =>
            setTimeout(
              () => reject(new Error("claim waited on the exam row")),
              NEGATIVE_WAIT_BOUND_MS,
            ),
          ),
        ]);
        expect(response.statusCode, response.body).toBe(200);
      } finally {
        holder.release();
        await holder.done;
      }
    },
  );
});

describe("D2.7 concurrent authorization rechecks", () => {
  it(
    "two approved requests for the same candidate claimed concurrently mint exactly one session",
    { timeout: 30_000 },
    async () => {
      const fixture = await prepareStartedCandidate();
      const first = await insertRequest(fixture, { approved: true });
      const second = await insertRequest(fixture, { approved: true });
      const ADVISORY_KEY = 742001;

      // Deterministic interleaving: the FIRST claim parks in a BEFORE INSERT
      // trigger (holding the exam/profile locks) after its snapshot; the
      // SECOND claim takes its snapshot and parks on the exam row. Releasing
      // the trigger lets the first commit, then the second's recheck must
      // observe the committed session (READ COMMITTED). Under REPEATABLE READ
      // the second's old snapshot misses it and both mint a session.
      await ctx.db.execute(
        sql.raw(`
        CREATE OR REPLACE FUNCTION tmp_claim_snapshot_park() RETURNS trigger AS $$
        BEGIN
          PERFORM pg_advisory_xact_lock(${ADVISORY_KEY});
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;
      `),
      );
      await ctx.db.execute(
        sql.raw(
          "DROP TRIGGER IF EXISTS tmp_claim_snapshot_park ON admission_sessions;",
        ),
      );
      await ctx.db.execute(
        sql.raw(
          `CREATE TRIGGER tmp_claim_snapshot_park BEFORE INSERT ON admission_sessions FOR EACH ROW WHEN (NEW.exam_id = '${fixture.examId}') EXECUTE FUNCTION tmp_claim_snapshot_park();`,
        ),
      );
      await observerConn.sql`select pg_advisory_lock(${ADVISORY_KEY})`;

      const claim1 = claim(first.requestId, first.deviceToken);
      const claim2 = claimVia(secondCtx, second.requestId, second.deviceToken);
      claim1.catch(() => undefined);
      claim2.catch(() => undefined);
      let a: { statusCode: number; body: string };
      let b: { statusCode: number; body: string };
      try {
        try {
          // The first claim is parked in the trigger holding the exam lock;
          // the second is parked on that exam lock with its snapshot taken.
          await waitForLockWait('insert into "admission_sessions"');
          await waitForLockWait('from "exams"');
        } finally {
          await observerConn.sql`select pg_advisory_unlock(${ADVISORY_KEY})`;
        }
        [a, b] = await Promise.all([claim1, claim2]);
      } finally {
        await Promise.all([
          claim1.catch(() => undefined),
          claim2.catch(() => undefined),
        ]);
        await ctx.db.execute(
          sql.raw(
            "DROP TRIGGER IF EXISTS tmp_claim_snapshot_park ON admission_sessions;",
          ),
        );
        await ctx.db.execute(
          sql.raw("DROP FUNCTION IF EXISTS tmp_claim_snapshot_park();"),
        );
      }

      expect(a!.statusCode, a!.body).toBeLessThan(500);
      expect(b!.statusCode, b!.body).toBeLessThan(500);
      expect([a!.statusCode, b!.statusCode].sort()).toEqual([200, 409]);
      expect(await sessionRows(fixture.examId)).toHaveLength(2);
      const rows = await recoveryRows(fixture.examId);
      expect(rows.filter((entry) => entry.consumedAt !== null)).toHaveLength(1);

      await ctx.drainAuditWritesStrict();
      const claimAudits = (
        await ctx.db
          .select()
          .from(schema.auditLogs)
          .where(eq(schema.auditLogs.action, "admission.session.reissue"))
      ).filter((entry) => {
        const metadata = entry.metadata as Record<string, unknown>;
        return (
          metadata.recoveryRequestId === first.requestId ||
          metadata.recoveryRequestId === second.requestId
        );
      });
      expect(claimAudits).toHaveLength(1);
    },
  );

  it(
    "provisional approval revokes a session minted by a concurrent claim (READ COMMITTED)",
    { timeout: 30_000 },
    async () => {
      const fixture = await prepareStartedCandidate();
      const pending = await insertRequest(fixture, { approved: false });
      const toClaim = await insertRequest(fixture, { approved: true });
      const ADVISORY_KEY = 742002;

      // Park the claim BEFORE its session insert, while it holds the exam
      // row. The approval then takes its snapshot and queues on that exam
      // row. After the claim commits, the approval's revocation must SEE the
      // newly minted session (READ COMMITTED); a REPEATABLE READ snapshot
      // taken before the claim commits would miss it and leave it active.
      await ctx.db.execute(
        sql.raw(`
        CREATE OR REPLACE FUNCTION tmp_claim_park_for_approval() RETURNS trigger AS $$
        BEGIN
          PERFORM pg_advisory_xact_lock(${ADVISORY_KEY});
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;
      `),
      );
      await ctx.db.execute(
        sql.raw(
          "DROP TRIGGER IF EXISTS tmp_claim_park_for_approval ON admission_sessions;",
        ),
      );
      await ctx.db.execute(
        sql.raw(
          `CREATE TRIGGER tmp_claim_park_for_approval BEFORE INSERT ON admission_sessions FOR EACH ROW WHEN (NEW.exam_id = '${fixture.examId}') EXECUTE FUNCTION tmp_claim_park_for_approval();`,
        ),
      );
      await observerConn.sql`select pg_advisory_lock(${ADVISORY_KEY})`;

      const claimed = claim(toClaim.requestId, toClaim.deviceToken);
      claimed.catch(() => undefined);
      let approval: Promise<{ statusCode: number; body: string }> | undefined;
      try {
        await waitForLockWait('insert into "admission_sessions"');
        // A second app instance: the claim holds ctx's only pooled connection
        // inside its open transaction, so the approval needs its own pool.
        approval = approveVia(secondCtx, pending.requestId, fixture.examId);
        // pg_locks is the durable overlap signal: the approval's FOR UPDATE on
        // the exam row is either an ungranted exam relation lock or a wait on
        // the claim's transaction id.
        const deadline = Date.now() + 10_000;
        for (;;) {
          const rows = await observerConn.sql<{ n: number }[]>`
            select count(*)::int as n
            from pg_locks
            where not granted
              and (relation = 'exams'::regclass or locktype = 'transactionid')
          `;
          if (rows[0]!.n > 0) break;
          if (Date.now() > deadline) {
            throw new Error(
              "the approval did not wait on the claim's exam lock",
            );
          }
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      } finally {
        await observerConn.sql`select pg_advisory_unlock(${ADVISORY_KEY})`;
      }
      const [claimResponse, approvalResponse] = await Promise.all([
        claimed,
        approval!,
      ]);
      try {
        expect(claimResponse.statusCode, claimResponse.body).toBe(200);
        expect(approvalResponse.statusCode, approvalResponse.body).toBe(200);
        const sessions = await sessionRows(fixture.examId);
        expect(sessions).toHaveLength(2);
        expect(sessions.every((session) => session.revokedAt !== null)).toBe(
          true,
        );
      } finally {
        await ctx.db.execute(
          sql.raw(
            "DROP TRIGGER IF EXISTS tmp_claim_park_for_approval ON admission_sessions;",
          ),
        );
        await ctx.db.execute(
          sql.raw("DROP FUNCTION IF EXISTS tmp_claim_park_for_approval();"),
        );
      }
    },
  );

  it(
    "provisional recovery-request locks the exam row before the candidate profile",
    { timeout: 20_000 },
    async () => {
      const fixture = await prepareStartedCandidate();
      const profileLocked = createDeferred<void>("profile locked");
      const releaseProfile = createDeferred<void>("profile released");
      const side = sideConn.db.transaction(async (tx) => {
        await tx.execute(
          sql`select id from candidate_profiles where id = ${fixture.candidateProfileId} for update`,
        );
        profileLocked.resolve();
        await releaseProfile.promise;
      });
      side.catch(() => undefined);
      await profileLocked.promise;

      const request = ctx.app.inject({
        method: "POST",
        url: "/api/admission-sessions/recovery-request",
        payload: { examId: fixture.examId, token: fixture.credentialToken },
      });
      let response: { statusCode: number; body: string } | undefined;
      try {
        await waitForLockWait("candidate_profiles");
        // The request insert takes an exam FK KEY SHARE; locking the profile
        // first would create the forbidden profile -> exam edge (D7). The
        // route must already hold the exam row while it waits on the profile.
        let probeError: unknown = null;
        try {
          await observerConn.db.transaction(async (tx) => {
            await tx.execute(
              sql`select id from exams where id = ${fixture.examId} for no key update nowait`,
            );
          });
        } catch (err) {
          probeError = err;
        }
        expect(hasPostgresErrorCode(probeError, "55P03")).toBe(true);
      } finally {
        releaseProfile.resolve();
        response = await request;
        await side.catch(() => undefined);
      }
      expect(response!.statusCode, response!.body).toBe(200);
    },
  );
});

describe("D2.7 claim reverse edge", () => {
  it(
    "claim holds the exam row while its attempt-bound insert waits",
    { timeout: 20_000 },
    async () => {
      const fixture = await prepareStartedCandidate();
      const { requestId, deviceToken } = await insertRequest(fixture, {
        approved: true,
      });

      const attemptLocked = createDeferred<void>("attempt row locked");
      const probeDone = createDeferred<void>("exam lock probe done");
      const side = (async () => {
        await sideConn.db.transaction(async (tx) => {
          await tx.execute(
            sql`select id from exam_attempts where id = ${fixture.attemptId} for update`,
          );
          attemptLocked.resolve();
          await probeDone.promise;
          // FOR NO KEY UPDATE NOWAIT is the discriminator for the explicit
          // unified-order exam lock: it conflicts with the claim's FOR UPDATE
          // but NOT with the incidental FK KEY SHARE the session insert
          // takes. The claim holds FOR UPDATE here, so the probe must be
          // refused with 55P03 (asserted below).
          await tx.execute(
            sql.raw(
              `select id from exams where id = '${fixture.examId}' for no key update nowait`,
            ),
          );
        });
      })();
      const sideOutcome = side.then(
        () => ({ kind: "acquired" as const }),
        (error: unknown) => ({ kind: "error" as const, error }),
      );

      const command = claim(requestId, deviceToken);
      try {
        await attemptLocked.promise;
        // The claim must park on the attempt row's FK KEY SHARE while
        // holding the exam row (the reverse edge).
        await waitForLockWait("admission_sessions");
        probeDone.resolve();
        const outcome = await sideOutcome;
        expect(
          outcome.kind,
          "the claim must hold the exam row before inserting the bound session",
        ).toBe("error");
        if (outcome.kind === "error") {
          expect(hasPostgresErrorCode(outcome.error, "55P03")).toBe(true);
        }

        const response = await command;
        expect(response.statusCode, response.body).toBe(200);
        const rows = await recoveryRows(fixture.examId);
        expect(rows[0]!.consumedAt).not.toBeNull();
        expect(await sessionRows(fixture.examId)).toHaveLength(2);
      } finally {
        probeDone.resolve();
        await sideOutcome.catch(() => undefined);
        await command.catch(() => undefined);
      }
    },
  );

  it(
    "blocking reverse edge is detected as 40P01 and the claim converges exactly once",
    { timeout: 20_000 },
    async () => {
      const fixture = await prepareStartedCandidate();
      const { requestId, deviceToken } = await insertRequest(fixture, {
        approved: true,
      });

      const attemptLocked = createDeferred<void>("attempt row locked");
      const claimParked = createDeferred<void>(
        "claim parked on the attempt row",
      );
      const side = (async () => {
        await sideConn.db.transaction(async (tx) => {
          await tx.execute(
            sql`select id from exam_attempts where id = ${fixture.attemptId} for update`,
          );
          attemptLocked.resolve();
          // Let the claim park on the attempt row first; only then request the
          // exam row so the reverse edge is deterministic.
          await claimParked.promise;
          await tx.execute(
            sql`select id from exams where id = ${fixture.examId} for update`,
          );
        });
      })();
      const sideOutcome = side.then(
        () => ({ kind: "committed" as const }),
        (error: unknown) => ({ kind: "error" as const, error }),
      );

      const command = claim(requestId, deviceToken);
      try {
        await attemptLocked.promise;
        // Wait until the claim holds the exam row and waits on the attempt.
        await waitForLockWait("admission_sessions");
        claimParked.resolve();
        // Now the side also asks for the exam row: the cycle exists. One side
        // is aborted with 40P01; the claim is idempotent and retried.
        const outcome = await sideOutcome;
        if (outcome.kind === "error") {
          expect(hasPostgresErrorCode(outcome.error, "40P01")).toBe(true);
        }

        const response = await command;
        expect(response.statusCode, response.body).toBe(200);
        expect(response.json()).toEqual({
          reissued: true,
          examId: fixture.examId,
        });

        const rows = await recoveryRows(fixture.examId);
        expect(rows[0]!.consumedAt).not.toBeNull();
        expect(await sessionRows(fixture.examId)).toHaveLength(2);

        await ctx.drainAuditWritesStrict();
        const claimAudits = (
          await ctx.db
            .select()
            .from(schema.auditLogs)
            .where(eq(schema.auditLogs.action, "admission.session.reissue"))
        ).filter(
          (entry) =>
            (entry.metadata as Record<string, unknown>).recoveryRequestId ===
            requestId,
        );
        expect(
          claimAudits.filter((entry) => entry.targetId !== fixture.sessionId),
        ).toHaveLength(1);
      } finally {
        await sideOutcome.catch(() => undefined);
        await command.catch(() => undefined);
      }
    },
  );
});

/**
 * Acceptance 25 per-seam matrix: claim × SIX engine paths.
 *
 * Every engine path below takes the Attempt row first and then asks for the
 * Exam row (`FOR UPDATE` for deadline sweep / lease takeover / operator grant
 * / interruption restore, `FOR SHARE` for save-restore reconciliation and
 * terminal grading). The claim holds the Exam row (`FOR UPDATE`) and inserts
 * a session whose `bound_attempt_id` FK takes `FOR KEY SHARE` on that Attempt
 * row, so the two sides form the reverse edge ADR-031 D7 boundary 1 names.
 * Each test forces the schedule with a parked claim (BEFORE INSERT trigger on
 * admission_sessions) and an ungranted-exam-lock probe; no sleep gates an
 * outcome. PostgreSQL aborts one side with `40P01`; both transactions are
 * enclosed by `executeInTransaction` (or the orchestrator's own retry), so
 * the only accepted result is convergence: the claim is 200/409, the engine
 * settles, the request is consumed at most once, exactly one session is
 * added when delivery succeeds, and the claim audit is not duplicated.
 */
function engineRequestCtx(): RequestContext {
  return {
    organizationId: ctx.org.id,
    actorId: ctx.admin.id,
    role: "Admin",
    permissions: [],
    sessionId: "engine-seam-test",
  };
}

function engineTenantCtx(): { organizationId: string; auditActorId: string } {
  return { organizationId: ctx.org.id, auditActorId: ctx.admin.id };
}

function auditRequest(): FastifyRequest {
  return {
    id: `engine-seam-${randomUUID()}`,
    ip: "127.0.0.1",
    headers: {},
  } as unknown as FastifyRequest;
}

/**
 * Bounded liveness probe for the engine's Exam lock request. `pg_locks`
 * (not the statement text) is the authority: the parked claim already holds
 * a granted Exam lock and its last statement also reads exams, so a
 * query-text predicate would produce a false green.
 */
async function waitForUngrantedExamLock(timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const rows = await observerConn.sql<{ n: number }[]>`
      select count(*)::int as n
      from pg_locks l
      join pg_stat_activity a on a.pid = l.pid
      where not l.granted
        and l.locktype = 'transactionid'
        and a.query like '%from "exams"%'
    `;
    if (rows[0]!.n > 0) return;
    if (Date.now() > deadline) {
      const locks = await observerConn.sql<
        {
          pid: number;
          locktype: string;
          mode: string;
          relation: string | null;
          query: string | null;
        }[]
      >`
        select l.pid,
               l.locktype,
               l.mode,
               l.relation::regclass::text as relation,
               a.query
        from pg_locks l
        left join pg_stat_activity a on a.pid = l.pid
        where not l.granted
      `;
      throw new Error(
        "the engine path did not wait on the claim's exam row; " +
          JSON.stringify(locks),
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function parkClaimSessionInsert(examId: string, key: number) {
  const functionName = `tmp_claim_engine_park_${key}`;
  await ctx.db.execute(
    sql.raw(`
      CREATE OR REPLACE FUNCTION ${functionName}() RETURNS trigger AS $$
      BEGIN
        PERFORM pg_advisory_xact_lock(${key});
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `),
  );
  await ctx.db.execute(
    sql.raw(`DROP TRIGGER IF EXISTS ${functionName} ON admission_sessions;`),
  );
  await ctx.db.execute(
    sql.raw(
      `CREATE TRIGGER ${functionName} BEFORE INSERT ON admission_sessions FOR EACH ROW WHEN (NEW.exam_id = '${examId}') EXECUTE FUNCTION ${functionName}();`,
    ),
  );
  await observerConn.sql`select pg_advisory_lock(${key})`;
  return {
    release: async () => {
      await observerConn.sql`select pg_advisory_unlock(${key})`;
    },
    cleanup: async () => {
      await ctx.db.execute(
        sql.raw(
          `DROP TRIGGER IF EXISTS ${functionName} ON admission_sessions;`,
        ),
      );
      await ctx.db.execute(
        sql.raw(`DROP FUNCTION IF EXISTS ${functionName}();`),
      );
    },
  };
}

interface ClaimEngineRace {
  claimResponse: { statusCode: number; body: string };
  engineResult: unknown;
}

async function raceClaimWithEngine(args: {
  // Only the exam id is read (the parked trigger scopes to it); the federated
  // pairs pass a different fixture shape (C4.7).
  fixture: { examId: string };
  requestId: string;
  deviceToken: string;
  key: number;
  engine: () => Promise<unknown>;
}): Promise<ClaimEngineRace> {
  const park = await parkClaimSessionInsert(args.fixture.examId, args.key);
  const claimPromise = claim(args.requestId, args.deviceToken);
  claimPromise.catch(() => undefined);
  let enginePromise: Promise<unknown> | undefined;
  try {
    try {
      await waitForLockWait('insert into "admission_sessions"');
      enginePromise = args.engine();
      enginePromise.catch(() => undefined);
      // Fail fast if the engine path rejects before touching the exam row:
      // the liveness probe alone would hide the real error behind a timeout.
      let engineFailure: unknown;
      const engineSettled = enginePromise.then(
        () => "done" as const,
        (error: unknown) => {
          engineFailure = error;
          return "error" as const;
        },
      );
      const outcome = await Promise.race([
        engineSettled,
        waitForUngrantedExamLock().then(() => "wait" as const),
      ]);
      if (outcome === "error") {
        throw new Error(
          `engine path failed before the exam lock: ${String(engineFailure)} ` +
            `[40001=${hasPostgresErrorCode(engineFailure, "40001")} ` +
            `40P01=${hasPostgresErrorCode(engineFailure, "40P01")} ` +
            `55P03=${hasPostgresErrorCode(engineFailure, "55P03")}]`,
        );
      }
      if (outcome === "done") {
        throw new Error(
          "engine path completed without waiting on the claim's exam row",
        );
      }
    } finally {
      await park.release();
    }
    const [claimResponse, engineResult] = await Promise.all([
      claimPromise,
      enginePromise!,
    ]);
    return { claimResponse, engineResult };
  } finally {
    await park.cleanup();
  }
}

async function expectClaimConverged(
  examId: string,
  requestId: string,
  result: ClaimEngineRace,
): Promise<void> {
  expect(
    result.claimResponse.statusCode,
    result.claimResponse.body,
  ).toBeLessThan(500);
  expect([200, 409]).toContain(result.claimResponse.statusCode);
  const rows = await recoveryRows(examId);
  const sessions = await sessionRows(examId);
  if (result.claimResponse.statusCode === 200) {
    expect(rows.filter((entry) => entry.consumedAt !== null)).toHaveLength(1);
    expect(sessions).toHaveLength(2);
  } else {
    expect(rows.filter((entry) => entry.consumedAt !== null)).toHaveLength(0);
    expect(sessions).toHaveLength(1);
  }
  await ctx.drainAuditWritesStrict();
  const audits = (
    await ctx.db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.action, "admission.session.reissue"))
  ).filter(
    (entry) =>
      (entry.metadata as Record<string, unknown>).recoveryRequestId ===
      requestId,
  );
  expect(audits).toHaveLength(result.claimResponse.statusCode === 200 ? 1 : 0);
}

async function disruptFixture(fixture: { attemptId: string }): Promise<void> {
  const detectedAt = new Date(ctx.app.now().getTime() - 60_000);
  const interruptionId = randomUUID();
  await ctx.db.insert(schema.attemptInterruptions).values({
    id: interruptionId,
    organizationId: ctx.org.id,
    attemptId: fixture.attemptId,
    createdAt: detectedAt,
  });
  await ctx.db.insert(schema.attemptInterruptionEvents).values({
    id: randomUUID(),
    organizationId: ctx.org.id,
    attemptId: fixture.attemptId,
    interruptionId,
    eventType: "detected",
    occurredAt: detectedAt,
    observedLastActivityAt: new Date(detectedAt.getTime() - 30_000),
    detectionSource: "heartbeat_timeout",
    timeoutSeconds: 60,
    policy: "strict",
    eligibleSeconds: null,
    timeAdjustmentId: null,
    actorId: null,
    reasonCode: "heartbeat_timeout",
    createdAt: detectedAt,
  } as never);
  await ctx.db
    .update(schema.examAttempts)
    .set({
      status: "disrupted",
      currentInterruptionId: interruptionId,
      interruptedAt: detectedAt,
      updatedAt: detectedAt,
    })
    .where(eq(schema.examAttempts.id, fixture.attemptId));
}

async function markAttemptSubmitted(fixture: {
  attemptId: string;
}): Promise<void> {
  const now = ctx.app.now();
  await ctx.db
    .update(schema.examAttempts)
    .set({ status: "submitted", submittedAt: now })
    .where(eq(schema.examAttempts.id, fixture.attemptId));
  await ctx.db.insert(schema.attemptGradingEntries).values({
    id: randomUUID(),
    organizationId: ctx.org.id,
    attemptId: fixture.attemptId,
    questionId,
    gradingMode: "auto",
    status: "completed_auto",
    maxScore: 100,
    earnedScore: 100,
    candidateAnswer: { kind: "true_false", value: true },
    standardAnswer: { kind: "true_false", value: true },
    correct: true,
    comment: "",
    gradedAt: now,
    createdAt: now,
    updatedAt: now,
  } as never);
}

describe("D2.7 claim × engine paths (Acceptance 25)", () => {
  it(
    "deadline sweep (Exam FOR UPDATE) converges after the reverse edge",
    { timeout: 30_000 },
    async () => {
      const fixture = await prepareStartedCandidate();
      const { requestId, deviceToken } = await insertRequest(fixture, {
        approved: true,
      });
      const result = await raceClaimWithEngine({
        fixture,
        requestId,
        deviceToken,
        key: 743001,
        engine: () =>
          autoSubmitAndGrade(
            sideConn.db,
            engineRequestCtx(),
            fixture.attemptId,
            ctx.app.now(),
          ),
      });
      expect(result.engineResult).toBe(false);
      await expectClaimConverged(fixture.examId, requestId, result);
    },
  );

  it(
    "lease takeover execution (Exam FOR UPDATE) converges after the reverse edge",
    { timeout: 30_000 },
    async () => {
      const fixture = await prepareStartedCandidate();
      const { requestId, deviceToken } = await insertRequest(fixture, {
        approved: true,
      });
      const result = await raceClaimWithEngine({
        fixture,
        requestId,
        deviceToken,
        key: 743002,
        engine: () =>
          takeoverAttemptLease(
            sideConn.db,
            engineRequestCtx(),
            {
              attemptId: fixture.attemptId,
              operationId: randomUUID(),
              mode: "revoke",
              expectedGeneration: 0,
              requestId: null,
              basis: "D7 lock-order seam",
              now: ctx.app.now(),
            },
            { audit: { request: auditRequest() } },
          ),
      });
      expect((result.engineResult as { disposition: string }).disposition).toBe(
        "applied",
      );
      await expectClaimConverged(fixture.examId, requestId, result);
    },
  );

  it(
    "operator authorization (Exam FOR UPDATE) converges after the reverse edge",
    { timeout: 30_000 },
    async () => {
      const fixture = await prepareStartedCandidate({
        interruptionTimePolicy: "operator_incident",
      });
      const { requestId, deviceToken } = await insertRequest(fixture, {
        approved: true,
      });
      const result = await raceClaimWithEngine({
        fixture,
        requestId,
        deviceToken,
        key: 743003,
        engine: () =>
          executeInTransaction(sideConn.db, async (tx) => {
            const tenant = engineTenantCtx();
            const { exams, enrollments, attempts } = createExamEngineRepos(
              {
                examRepo: createExamRepo(tx),
                attemptRepo: createAttemptRepo(tx),
                enrollmentRepo: createEnrollmentRepo(tx),
              },
              tenant,
            );
            const capability = await lockEnrollmentAndAttempt(
              enrollments,
              attempts,
              fixture.attemptId,
            );
            return grantAttemptTime(
              exams,
              attempts,
              enrollments,
              createInterruptionEpisodeRepoAdapter(
                createAttemptInterruptionRepo(tx),
                tenant,
              ),
              createInterruptionEventRepoAdapter(
                createAttemptInterruptionEventRepo(tx),
                tenant,
              ),
              createTimeAdjustmentRepoAdapter(
                createAttemptTimeAdjustmentRepo(tx),
                tenant,
              ),
              createGradingWorksetRepoAdapter(
                createAttemptGradingEntryRepo(tx),
                tenant,
              ),
              null,
              capability,
              {
                attemptId: fixture.attemptId,
                operationId: randomUUID(),
                addedSeconds: 60,
                actorId: ctx.admin.id,
                now: ctx.app.now(),
                reasonCode: "seam_grant",
                reasonText: "D7 lock-order seam",
              },
            );
          }),
      });
      expect((result.engineResult as { outcome: string }).outcome).toBe(
        "granted",
      );
      await expectClaimConverged(fixture.examId, requestId, result);
    },
  );

  it(
    "interruption restore (Exam FOR UPDATE) converges after the reverse edge",
    { timeout: 30_000 },
    async () => {
      const fixture = await prepareStartedCandidate();
      await disruptFixture(fixture);
      const { requestId, deviceToken } = await insertRequest(fixture, {
        approved: true,
      });
      const result = await raceClaimWithEngine({
        fixture,
        requestId,
        deviceToken,
        key: 743004,
        engine: () =>
          executeInTransaction(sideConn.db, async (tx) => {
            const tenant = engineTenantCtx();
            const { exams, enrollments, attempts } = createExamEngineRepos(
              {
                examRepo: createExamRepo(tx),
                attemptRepo: createAttemptRepo(tx),
                enrollmentRepo: createEnrollmentRepo(tx),
              },
              tenant,
            );
            const capability = await lockEnrollmentAndAttempt(
              enrollments,
              attempts,
              fixture.attemptId,
            );
            return restoreInterruptedAttempt(
              exams,
              attempts,
              enrollments,
              createInterruptionEpisodeRepoAdapter(
                createAttemptInterruptionRepo(tx),
                tenant,
              ),
              createInterruptionEventRepoAdapter(
                createAttemptInterruptionEventRepo(tx),
                tenant,
              ),
              createTimeAdjustmentRepoAdapter(
                createAttemptTimeAdjustmentRepo(tx),
                tenant,
              ),
              createGradingWorksetRepoAdapter(
                createAttemptGradingEntryRepo(tx),
                tenant,
              ),
              capability,
              ctx.app.now(),
            );
          }),
      });
      expect((result.engineResult as { lifecycle: string }).lifecycle).toBe(
        "restored",
      );
      await expectClaimConverged(fixture.examId, requestId, result);
    },
  );

  it(
    "save/restore deadline reconciliation (Exam FOR SHARE) converges after the reverse edge",
    { timeout: 30_000 },
    async () => {
      const fixture = await prepareStartedCandidate();
      const { requestId, deviceToken } = await insertRequest(fixture, {
        approved: true,
      });
      const result = await raceClaimWithEngine({
        fixture,
        requestId,
        deviceToken,
        key: 743005,
        engine: () =>
          executeInTransaction(sideConn.db, async (tx) => {
            const tenant = engineTenantCtx();
            const { exams, enrollments, attempts } = createExamEngineRepos(
              {
                examRepo: createExamRepo(tx),
                attemptRepo: createAttemptRepo(tx),
                enrollmentRepo: createEnrollmentRepo(tx),
              },
              tenant,
            );
            const capability = await lockEnrollmentAndAttempt(
              enrollments,
              attempts,
              fixture.attemptId,
            );
            return prepareReconciledAttemptMutation(
              exams,
              enrollments,
              attempts,
              createGradingWorksetRepoAdapter(
                createAttemptGradingEntryRepo(tx),
                tenant,
              ),
              capability,
              ctx.app.now(),
              {
                mode: "none",
                episodeRepo: createInterruptionEpisodeRepoAdapter(
                  createAttemptInterruptionRepo(tx),
                  tenant,
                ),
                eventRepo: createInterruptionEventRepoAdapter(
                  createAttemptInterruptionEventRepo(tx),
                  tenant,
                ),
              },
            );
          }),
      });
      expect(
        (result.engineResult as { attempt: { id: string } }).attempt.id,
      ).toBe(fixture.attemptId);
      await expectClaimConverged(fixture.examId, requestId, result);
    },
  );

  it(
    "terminal grading (Exam FOR SHARE) converges after the reverse edge",
    { timeout: 30_000 },
    async () => {
      const fixture = await prepareStartedCandidate();
      await markAttemptSubmitted(fixture);
      const { requestId, deviceToken } = await insertRequest(fixture, {
        approved: true,
      });
      const result = await raceClaimWithEngine({
        fixture,
        requestId,
        deviceToken,
        key: 743006,
        engine: () =>
          executeInTransaction(sideConn.db, async (tx) => {
            const tenant = engineTenantCtx();
            const { exams, enrollments, attempts } = createExamEngineRepos(
              {
                examRepo: createExamRepo(tx),
                attemptRepo: createAttemptRepo(tx),
                enrollmentRepo: createEnrollmentRepo(tx),
              },
              tenant,
            );
            const capability = await lockEnrollmentAndAttempt(
              enrollments,
              attempts,
              fixture.attemptId,
            );
            return finalizeGrading(
              enrollments,
              attempts,
              exams,
              createGradingWorksetRepoAdapter(
                createAttemptGradingEntryRepo(tx),
                tenant,
              ),
              capability,
              ctx.app.now(),
            );
          }),
      });
      expect(result.engineResult).toBe(true);
      await expectClaimConverged(fixture.examId, requestId, result);
    },
  );
});

// ── D7 launch lock-order pairs (ADR-031 D14 :2115-2119, #645 C4.4) ──────
//
// The federated launch is the third exam-row writer beside clearance and the
// D2.7 commands: the launch transaction locks 考试行 → 签发方 → 考试绑定 →
// 身份绑定/考生档案 → 会话 (D7 :1342-1343). These pairs force the two
// serialization points the matrix names for this slice:
//
//   launch × clearance — the exam row serializes a launch against a
//   roster-enable clearance;
//   launch × launch — the candidate-profile row serializes two launches for
//   the same candidate (even across issuers);
//   clearance × provisional redemption — the Mode C pair the matrix lists
//   that this file previously lacked.

const LAUNCH_KEY_PAIR = generateKeyPairSync("rsa", { modulusLength: 2048 });
const LAUNCH_PRIVATE = LAUNCH_KEY_PAIR.privateKey.export({
  type: "pkcs8",
  format: "pem",
}) as string;
const LAUNCH_PUBLIC = LAUNCH_KEY_PAIR.publicKey.export({
  type: "spki",
  format: "pem",
}) as string;

interface LaunchFixture {
  examId: string;
  issuerId: string;
  issuerKey: string;
  subject: string;
  externalExamKey: string;
  profileId: string;
  bindingId: string;
  grantToken: string;
}

async function prepareLaunchCandidate(
  overrides: { interruptionTimePolicy?: "strict" | "operator_incident" } = {},
): Promise<LaunchFixture> {
  const examId = await seedExam(overrides);
  const issuerKey = `lock-launch-${randomUUID().slice(0, 10)}`;
  const issuer = await createExternalIssuerRepo(ctx.db).create(
    {
      actorId: ctx.admin.id,
      organizationId: ctx.org.id,
      role: "Admin",
      permissions: [],
      sessionId: "seed",
      targetOrganizationId: ctx.org.id,
    } satisfies RequestContext,
    {
      issuerKey,
      displayName: "Lock Order Upstream",
      algorithm: "RS256",
      publicKey: LAUNCH_PUBLIC,
      keyFingerprint: hashToken(LAUNCH_PUBLIC),
    },
  );
  const subject = `lock-launch-subject-${randomUUID().slice(0, 8)}`;
  const profile = await createCandidateRepo(ctx.db).createUnboundProfile(
    {
      actorId: ctx.admin.id,
      organizationId: ctx.org.id,
      role: "Admin",
      permissions: [],
      sessionId: "seed",
      targetOrganizationId: ctx.org.id,
    } satisfies RequestContext,
    { source: "federated", now: ctx.app.now() },
  );
  const binding = await createExternalIdentityBindingRepo(ctx.db).create(
    {
      actorId: ctx.admin.id,
      organizationId: ctx.org.id,
      role: "Admin",
      permissions: [],
      sessionId: "seed",
      targetOrganizationId: ctx.org.id,
    } satisfies RequestContext,
    {
      issuerId: issuer.id,
      externalSubject: subject,
      candidateProfileId: profile.id,
      origin: "staff",
      createdBy: ctx.admin.id,
    },
  );
  await createEnrollmentRepo(ctx.db).ensureAssigned(
    {
      actorId: ctx.admin.id,
      organizationId: ctx.org.id,
      role: "Admin",
      permissions: [],
      sessionId: "seed",
      targetOrganizationId: ctx.org.id,
    } satisfies RequestContext,
    { examId, candidateId: profile.id, now: ctx.app.now() },
  );
  const examBinding = await createExternalExamBindingRepo(ctx.db).create(
    {
      actorId: ctx.admin.id,
      organizationId: ctx.org.id,
      role: "Admin",
      permissions: [],
      sessionId: "seed",
      targetOrganizationId: ctx.org.id,
    } satisfies RequestContext,
    {
      issuerId: issuer.id,
      externalExamKey: `lock-exam-key-${randomUUID().slice(0, 8)}`,
      examId,
      allowJitEnrollment: false,
      createdBy: ctx.admin.id,
    },
  );

  const nowSec = Math.floor(ctx.app.now().getTime() / 1000);
  const payload = {
    iss: issuerKey,
    sub: subject,
    aud: "launch-lock-order.exam.internal",
    iat: nowSec,
    exp: nowSec + 120,
    jti: `jti-${randomUUID().replace(/-/g, "")}`,
    exam_key: examBinding.externalExamKey,
  };
  const signingInput = `${Buffer.from(JSON.stringify({ alg: "RS256", typ: "exam-launch+jwt" })).toString("base64url")}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;
  const signer = createSign("RSA-SHA256");
  signer.update(signingInput);
  const grantToken = `${signingInput}.${Buffer.from(signer.sign(LAUNCH_PRIVATE)).toString("base64url")}`;
  return {
    examId,
    issuerId: issuer.id,
    issuerKey,
    subject,
    externalExamKey: examBinding.externalExamKey,
    profileId: binding.candidateProfileId,
    bindingId: binding.id,
    grantToken,
  };
}

function launchFederated(grantToken: string) {
  return ctx.app.inject({
    method: "POST",
    url: "/api/federation/launch",
    payload: { grant: grantToken },
  });
}

interface HeldRowLock {
  locked: Deferred<void>;
  release: () => void;
  done: Promise<unknown>;
}

/** Parks a dedicated connection holding a candidate_profiles row FOR UPDATE. */
function holdProfileRow(profileId: string): HeldRowLock {
  const locked = createDeferred<void>("profile row locked");
  const releaseGate = createDeferred<void>("profile row released");
  const run = async () => {
    await sideConn.db.transaction(async (tx) => {
      await tx.execute(
        sql.raw(
          `select id from candidate_profiles where id = '${profileId}' for update`,
        ),
      );
      locked.resolve();
      await releaseGate.promise;
    });
  };
  const done = run();
  done.catch(() => undefined);
  return {
    locked,
    release: () => releaseGate.resolve(),
    done,
  };
}

/**
 * requireExamLockWait generalized to any lock needle: `command` must be
 * observed WAITING on a row matching `needle` before the holder releases.
 */
async function requireRowLockWait(
  command: Promise<{ statusCode: number; body: string }>,
  holder: HeldRowLock,
  needle: string,
): Promise<{ statusCode: number; body: string }> {
  await holder.locked.promise;
  const settled = command.then((response) => ({
    kind: "done" as const,
    response,
  }));
  const waiting = waitForLockWait(needle).then(() => ({
    kind: "wait" as const,
  }));
  try {
    const outcome = await Promise.race([settled, waiting]);
    expect(
      outcome.kind,
      `command must wait on the held ${needle} row (D7 unified lock order)`,
    ).toBe("wait");
  } finally {
    holder.release();
  }
  return command;
}

describe("D7 launch lock-order pairs (ADR-031 D14 :2115-2119, C4.4)", () => {
  it(
    "clearance × provisional redemption: the waiting redemption converges behind the clearance",
    { timeout: 20_000 },
    async () => {
      const examId = await seedExam();
      const issue = await ctx.app.inject({
        method: "POST",
        url: `/api/exams/${examId}/admission-credentials`,
        payload: {
          kind: "provisional",
          operationId: `op-${randomUUID()}`,
          ttlSeconds: 3_600,
        },
        ...adminCookies(),
      });
      expect(issue.statusCode, issue.body).toBe(201);
      const token = issue.json().token as string;

      const holder = holdExamRow({ examId, mode: "no key update" });
      try {
        const response = await requireExamLockWait(
          ctx.app.inject({
            method: "POST",
            url: "/api/admission-sessions/redeem",
            payload: { token },
          }),
          holder,
        );
        expect(response.statusCode, response.body).toBe(200);
        expect(await sessionRows(examId)).toHaveLength(1);
      } finally {
        holder.release();
        await holder.done;
      }
    },
  );

  it(
    "launch × clearance: the launch waits on the exam row held by the clearance",
    { timeout: 20_000 },
    async () => {
      const fixture = await prepareLaunchCandidate();
      const holder = holdExamRow({
        examId: fixture.examId,
        mode: "no key update",
      });
      try {
        const response = await requireExamLockWait(
          launchFederated(fixture.grantToken),
          holder,
        );
        expect(response.statusCode, response.body).toBe(200);
        const sessions = await sessionRows(fixture.examId);
        expect(sessions).toHaveLength(1);
        expect(sessions[0]!.launchGrantId).not.toBeNull();
      } finally {
        holder.release();
        await holder.done;
      }
    },
  );

  it(
    "launch × launch: the second launch for the same candidate waits on the profile row",
    { timeout: 20_000 },
    async () => {
      const fixture = await prepareLaunchCandidate();
      const holder = holdProfileRow(fixture.profileId);
      try {
        const response = await requireRowLockWait(
          launchFederated(fixture.grantToken),
          holder,
          'from "candidate_profiles"',
        );
        expect(response.statusCode, response.body).toBe(200);
        const sessions = await sessionRows(fixture.examId);
        expect(sessions).toHaveLength(1);
      } finally {
        holder.release();
        await holder.done;
      }
    },
  );
});

// ── C4.5 binding-command lock-order pairs (ADR-031 D14 :2115-2119) ───────
//
// The D5.2 exam-binding commands and the D5.1 identity commands join the
// unified order (考试行 → 签发方 → 考试绑定 → 身份绑定 → 考生档案):
//
//   D5.2 exam-binding create/update/revoke — 考试行 → 签发方 → 绑定行 (:1351)
//   D5.1 bind — 签发方 → 身份绑定 → 目标档案; unbind — 签发方 → 身份绑定 (:1349-1350)
//   D5.1 rebind review — 签发方 → 身份绑定 → 目标/来源档案 (:1352)
//
// The matrix's outcome contract (:2121): every pair converges with a success
// or a same-shape 409/200/401 — never a 500, never a deadlock timeout — and
// the bind/rebind × launch pairs additionally must not surface a generic
// 409 RESOURCE_CONFLICT: a bind that loses the race resolves to the named
// EXTERNAL_IDENTITY_CONFLICT (READ COMMITTED, D5.1 :1059-1060).
//
// RED: routes/integrationAdmin.ts does not exist and no identity-binding
// command route is registered, so every command below answers the canonical
// unmatched-request 404 today — the missing endpoint IS the red.

function lockSeedCtx(): RequestContext {
  return {
    actorId: ctx.admin.id,
    organizationId: ctx.org.id,
    role: "Admin",
    permissions: [],
    sessionId: "seed",
    targetOrganizationId: ctx.org.id,
  } satisfies RequestContext;
}

function reviewerCookies() {
  return { cookies: { "auth-token": reviewerToken } };
}

function signLaunchGrant(
  issuerKey: string,
  subject: string,
  examKey: string,
): string {
  const nowSec = Math.floor(ctx.app.now().getTime() / 1000);
  const payload = {
    iss: issuerKey,
    sub: subject,
    aud: "launch-lock-order.exam.internal",
    iat: nowSec,
    exp: nowSec + 120,
    jti: `jti-${randomUUID().replace(/-/g, "")}`,
    exam_key: examKey,
  };
  const signingInput = `${Buffer.from(JSON.stringify({ alg: "RS256", typ: "exam-launch+jwt" })).toString("base64url")}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;
  const signer = createSign("RSA-SHA256");
  signer.update(signingInput);
  return `${signingInput}.${Buffer.from(signer.sign(LAUNCH_PRIVATE)).toString("base64url")}`;
}

async function seedLockIssuer(): Promise<{
  issuerId: string;
  issuerKey: string;
}> {
  const issuerKey = `lock-bind-${randomUUID().slice(0, 10)}`;
  const issuer = await createExternalIssuerRepo(ctx.db).create(lockSeedCtx(), {
    issuerKey,
    displayName: `Lock Binding Upstream ${issuerKey.slice(-4)}`,
    algorithm: "RS256",
    publicKey: LAUNCH_PUBLIC,
    keyFingerprint: hashToken(LAUNCH_PUBLIC),
  });
  return { issuerId: issuer.id, issuerKey };
}

/** Parks a dedicated connection holding the issuer row FOR NO KEY UPDATE:
 * blocks the commands' explicit issuer-row lock while leaving FK KEY SHARE
 * inserts alone (the claim × exam-row discriminator). */
function holdIssuerRow(issuerId: string): HeldRowLock {
  const locked = createDeferred<void>("issuer row locked");
  const releaseGate = createDeferred<void>("issuer row released");
  const run = async () => {
    await sideConn.db.transaction(async (tx) => {
      await tx.execute(
        sql.raw(
          `select id from external_issuers where id = '${issuerId}' for no key update`,
        ),
      );
      locked.resolve();
      await releaseGate.promise;
    });
  };
  const done = run();
  done.catch(() => undefined);
  return {
    locked,
    release: () => releaseGate.resolve(),
    done,
  };
}

describe("C4.5 exam-binding command × clearance/launch pairs (ADR-031 D14 :2115-2119)", () => {
  function createExamBinding(examId: string, issuerId: string) {
    return ctx.app.inject({
      method: "POST",
      url: `/api/integration/issuers/${issuerId}/exam-bindings`,
      payload: { externalExamKey: `pair-${randomUUID().slice(0, 8)}`, examId },
      ...adminCookies(),
    });
  }

  function updateExamBinding(bindingId: string) {
    return ctx.app.inject({
      method: "PATCH",
      url: `/api/integration/exam-bindings/${bindingId}`,
      payload: { allowJitEnrollment: true },
      ...adminCookies(),
    });
  }

  function revokeExamBinding(bindingId: string) {
    return ctx.app.inject({
      method: "DELETE",
      url: `/api/integration/exam-bindings/${bindingId}`,
      ...adminCookies(),
    });
  }

  /** A second issuer on the SAME exam (multi-issuer bindings are legal). */
  async function seedSecondIssuerWithBinding(examId: string): Promise<{
    issuerId: string;
    bindingId: string;
  }> {
    const { issuerId } = await seedLockIssuer();
    const binding = await createExternalExamBindingRepo(ctx.db).create(
      lockSeedCtx(),
      {
        issuerId,
        externalExamKey: `second-${randomUUID().slice(0, 8)}`,
        examId,
        allowJitEnrollment: false,
        createdBy: ctx.admin.id,
      },
    );
    return { issuerId, bindingId: binding.id };
  }

  it(
    "exam-binding create × clearance: the create waits on the held exam row and the committed roster flag rejects it",
    { timeout: 20_000 },
    async () => {
      const examId = await seedExam();
      const { issuerId } = await seedLockIssuer();
      const holder = holdExamRow({
        examId,
        mode: "no key update",
        enableRosterAdmission: true,
      });
      try {
        const response = await requireExamLockWait(
          createExamBinding(examId, issuerId),
          holder,
        );
        expect(response.statusCode, response.body).toBe(409);
        const actives = await ctx.db
          .select()
          .from(schema.externalExamBindings)
          .where(eq(schema.externalExamBindings.issuerId, issuerId));
        expect(actives).toHaveLength(0);
      } finally {
        holder.release();
        await holder.done;
      }
    },
  );

  it(
    "exam-binding update × clearance: the update waits on the held exam row and converges without a 500",
    { timeout: 20_000 },
    async () => {
      const examId = await seedExam();
      const second = await seedSecondIssuerWithBinding(examId);
      const holder = holdExamRow({
        examId,
        mode: "no key update",
        enableRosterAdmission: true,
      });
      try {
        const response = await requireExamLockWait(
          updateExamBinding(second.bindingId),
          holder,
        );
        expect(response.statusCode, response.body).toBeLessThan(500);
        expect([200, 409]).toContain(response.statusCode);
      } finally {
        holder.release();
        await holder.done;
      }
    },
  );

  it(
    "exam-binding revoke × clearance: the revoke waits on the held exam row and converges without a 500",
    { timeout: 20_000 },
    async () => {
      const examId = await seedExam();
      const second = await seedSecondIssuerWithBinding(examId);
      const holder = holdExamRow({
        examId,
        mode: "no key update",
        enableRosterAdmission: true,
      });
      try {
        const response = await requireExamLockWait(
          revokeExamBinding(second.bindingId),
          holder,
        );
        expect(response.statusCode, response.body).toBeLessThan(500);
        expect([200, 409]).toContain(response.statusCode);
        const rows = await ctx.db
          .select()
          .from(schema.externalExamBindings)
          .where(eq(schema.externalExamBindings.id, second.bindingId));
        expect(rows[0]!.status).toBe(
          response.statusCode === 200 ? "revoked" : "active",
        );
      } finally {
        holder.release();
        await holder.done;
      }
    },
  );

  it(
    "exam-binding create × launch: the create waits on the exam row, then the launch converges",
    { timeout: 20_000 },
    async () => {
      const fixture = await prepareLaunchCandidate();
      const holder = holdExamRow({
        examId: fixture.examId,
        mode: "no key update",
      });
      let createResponse: { statusCode: number; body: string };
      try {
        createResponse = await requireExamLockWait(
          createExamBinding(fixture.examId, (await seedLockIssuer()).issuerId),
          holder,
        );
      } finally {
        holder.release();
        await holder.done;
      }
      expect(createResponse.statusCode, createResponse.body).toBe(201);
      const launchResponse = await launchFederated(fixture.grantToken);
      expect(launchResponse.statusCode, launchResponse.body).toBe(200);
      const sessions = await sessionRows(fixture.examId);
      expect(sessions).toHaveLength(1);
      expect(sessions[0]!.launchGrantId).not.toBeNull();
    },
  );

  it(
    "exam-binding update × launch: the update waits on the exam row, then the launch converges",
    { timeout: 20_000 },
    async () => {
      const fixture = await prepareLaunchCandidate();
      const second = await seedSecondIssuerWithBinding(fixture.examId);
      const holder = holdExamRow({
        examId: fixture.examId,
        mode: "no key update",
      });
      let updateResponse: { statusCode: number; body: string };
      try {
        updateResponse = await requireExamLockWait(
          updateExamBinding(second.bindingId),
          holder,
        );
      } finally {
        holder.release();
        await holder.done;
      }
      expect(updateResponse.statusCode, updateResponse.body).toBe(200);
      const launchResponse = await launchFederated(fixture.grantToken);
      expect(launchResponse.statusCode, launchResponse.body).toBe(200);
      expect(await sessionRows(fixture.examId)).toHaveLength(1);
    },
  );

  it(
    "exam-binding revoke × launch: the revoke waits on the exam row, then the launch converges",
    { timeout: 20_000 },
    async () => {
      const fixture = await prepareLaunchCandidate();
      const second = await seedSecondIssuerWithBinding(fixture.examId);
      const holder = holdExamRow({
        examId: fixture.examId,
        mode: "no key update",
      });
      let revokeResponse: { statusCode: number; body: string };
      try {
        revokeResponse = await requireExamLockWait(
          revokeExamBinding(second.bindingId),
          holder,
        );
      } finally {
        holder.release();
        await holder.done;
      }
      expect(revokeResponse.statusCode, revokeResponse.body).toBe(200);
      const launchResponse = await launchFederated(fixture.grantToken);
      expect(launchResponse.statusCode, launchResponse.body).toBe(200);
      expect(await sessionRows(fixture.examId)).toHaveLength(1);
    },
  );
});

describe("C4.5 identity command × launch pairs (ADR-031 D14 :2115-2119)", () => {
  function bindExternalIdentity(
    profileId: string,
    issuerId: string,
    subject: string,
  ) {
    return ctx.app.inject({
      method: "POST",
      url: `/api/candidates/${profileId}/external-identities`,
      payload: { issuerId, externalSubject: subject, basis: "锁序并发办理" },
      ...adminCookies(),
    });
  }

  function unbindExternalIdentity(profileId: string, bindingId: string) {
    return ctx.app.inject({
      method: "POST",
      url: `/api/candidates/${profileId}/external-identities/${bindingId}/unbind`,
      payload: { basis: "锁序并发解除" },
      ...adminCookies(),
    });
  }

  function approveRebind(requestId: string) {
    return ctx.app.inject({
      method: "POST",
      url: `/api/integration/identity-binding-rebind-requests/${requestId}/approve`,
      payload: {},
      ...reviewerCookies(),
    });
  }

  async function activeBindingCandidates(
    issuerId: string,
    subject: string,
  ): Promise<string[]> {
    const actives = await ctx.db
      .select()
      .from(schema.externalIdentityBindings)
      .where(
        and(
          eq(schema.externalIdentityBindings.issuerId, issuerId),
          eq(schema.externalIdentityBindings.externalSubject, subject),
          eq(schema.externalIdentityBindings.status, "active"),
        ),
      );
    return actives.map((row) => row.candidateProfileId);
  }

  it(
    "bind × launch: a JIT entry and a staff bind for the same subject converge with no RESOURCE_CONFLICT",
    { timeout: 30_000 },
    async () => {
      const examId = await seedExam();
      const { issuerId, issuerKey } = await seedLockIssuer();
      // JIT dual-authorized: both flags on (D6 :1193-1197).
      await ctx.db
        .update(schema.externalIssuers)
        .set({ allowJit: true })
        .where(eq(schema.externalIssuers.id, issuerId));
      const examBinding = await createExternalExamBindingRepo(ctx.db).create(
        lockSeedCtx(),
        {
          issuerId,
          externalExamKey: `jit-${randomUUID().slice(0, 8)}`,
          examId,
          allowJitEnrollment: true,
          createdBy: ctx.admin.id,
        },
      );
      const subject = `pair-bind-${randomUUID().slice(0, 8)}`;
      const profile = await createCandidateRepo(ctx.db).createUnboundProfile(
        lockSeedCtx(),
        { source: "federated", now: ctx.app.now() },
      );
      // The `iss` claim is the issuer KEY, never the row id (D4.1/D4.2).
      const grantToken = signLaunchGrant(
        issuerKey,
        subject,
        examBinding.externalExamKey,
      );

      const holder = holdIssuerRow(issuerId);
      await holder.locked.promise;
      const bindPromise = bindExternalIdentity(profile.id, issuerId, subject);
      bindPromise.catch(() => undefined);
      let launchPromise: Promise<{ statusCode: number; body: string }>;
      try {
        await waitForLockWait('from "external_issuers"');
        launchPromise = launchFederated(grantToken);
        launchPromise.catch(() => undefined);
      } finally {
        holder.release();
        await holder.done;
      }
      const [bindResponse, launchResponse] = await Promise.all([
        bindPromise,
        launchPromise,
      ]);
      expect(bindResponse.statusCode, bindResponse.body).toBeLessThan(500);
      expect(launchResponse.statusCode, launchResponse.body).toBe(200);
      if (bindResponse.statusCode === 409) {
        // The launch's JIT insert won; the waiting bind must resolve to the
        // NAMED conflict — never a generic RESOURCE_CONFLICT or a 23505 leak.
        expect(bindResponse.json().error.code).toBe(
          "EXTERNAL_IDENTITY_CONFLICT",
        );
      } else {
        expect(bindResponse.statusCode).toBe(201);
      }
      const candidates = await activeBindingCandidates(issuerId, subject);
      expect(candidates).toHaveLength(1);
      const sessions = await sessionRows(examId);
      expect(sessions).toHaveLength(1);
    },
  );

  it(
    "unbind × launch: an entry and an unbind of the same binding converge without a 500",
    { timeout: 30_000 },
    async () => {
      const fixture = await prepareLaunchCandidate();
      const holder = holdIssuerRow(fixture.issuerId);
      await holder.locked.promise;
      const unbindPromise = unbindExternalIdentity(
        fixture.profileId,
        fixture.bindingId,
      );
      unbindPromise.catch(() => undefined);
      let launchPromise: Promise<{ statusCode: number; body: string }>;
      try {
        await waitForLockWait('from "external_issuers"');
        launchPromise = launchFederated(fixture.grantToken);
        launchPromise.catch(() => undefined);
      } finally {
        holder.release();
        await holder.done;
      }
      const [unbindResponse, launchResponse] = await Promise.all([
        unbindPromise,
        launchPromise,
      ]);
      expect(unbindResponse.statusCode, unbindResponse.body).toBeLessThan(500);
      expect(launchResponse.statusCode, launchResponse.body).toBeLessThan(500);
      expect([200, 409]).toContain(unbindResponse.statusCode);
      expect([200, 401]).toContain(launchResponse.statusCode);
      const sessions = await sessionRows(fixture.examId);
      expect(sessions).toHaveLength(launchResponse.statusCode === 200 ? 1 : 0);
      const rows = await ctx.db
        .select()
        .from(schema.externalIdentityBindings)
        .where(eq(schema.externalIdentityBindings.id, fixture.bindingId));
      expect(rows[0]!.status).toBe(
        unbindResponse.statusCode === 200 ? "revoked" : "active",
      );
    },
  );

  it(
    "rebind review × launch: the review and the entry converge on the rebound candidate without a 500",
    { timeout: 30_000 },
    async () => {
      const fixture = await prepareLaunchCandidate();
      const toProfileId = await createCandidateRepo(
        ctx.db,
      ).createUnboundProfile(lockSeedCtx(), {
        source: "federated",
        now: ctx.app.now(),
      });
      // The rebind target is an enrolled candidate: after the review the
      // launch resolves the active (subject → to) binding and takes the
      // useExistingEnrollment verdict — this pair pins the LOCK ORDER, not
      // the D6 no-enrollment reject arm.
      await createEnrollmentRepo(ctx.db).ensureAssigned(lockSeedCtx(), {
        examId: fixture.examId,
        candidateId: toProfileId.id,
        now: ctx.app.now(),
      });
      const request = await createExternalIdentityBindingRepo(
        ctx.db,
      ).createRebindRequest(lockSeedCtx(), {
        identityBindingId: fixture.bindingId,
        fromCandidateProfileId: fixture.profileId,
        toCandidateProfileId: toProfileId.id,
        requestedBy: ctx.admin.id,
        requestedAt: ctx.app.now(),
      });

      const holder = holdIssuerRow(fixture.issuerId);
      await holder.locked.promise;
      const reviewPromise = approveRebind(request.id);
      reviewPromise.catch(() => undefined);
      let launchPromise: Promise<{ statusCode: number; body: string }>;
      try {
        await waitForLockWait('from "external_issuers"');
        launchPromise = launchFederated(fixture.grantToken);
        launchPromise.catch(() => undefined);
      } finally {
        holder.release();
        await holder.done;
      }
      const [reviewResponse, launchResponse] = await Promise.all([
        reviewPromise,
        launchPromise,
      ]);
      expect(reviewResponse.statusCode, reviewResponse.body).toBeLessThan(500);
      expect(launchResponse.statusCode, launchResponse.body).toBeLessThan(500);
      expect(reviewResponse.statusCode).toBe(200);
      expect(launchResponse.statusCode).toBe(200);
      const candidates = await activeBindingCandidates(
        fixture.issuerId,
        fixture.subject,
      );
      expect(candidates).toEqual([toProfileId.id]);
      const sessions = await sessionRows(fixture.examId);
      expect(sessions).toHaveLength(1);
      expect([fixture.profileId, toProfileId.id]).toContain(
        sessions[0]!.candidateProfileId,
      );
      const requestRows = await ctx.db
        .select()
        .from(schema.externalIdentityRebindRequests)
        .where(eq(schema.externalIdentityRebindRequests.id, request.id));
      expect(requestRows[0]!.status).toBe("approved");
    },
  );
});

// ── D7.1 federated recovery lock-order pairs (ADR-031 D14 :2115-2119, C4.7)
//
// The federated handoff joins the SAME serialization points: confirm and
// claim both take the unified order (考试行 → 签发方 → 考试绑定 → 身份绑定 →
// 考生档案 → 会话, D7.1 :1467-1482), so a launch and an issuer disable each
// serialize against them through the exam and issuer rows, and the claim's
// `bound_attempt_id` insert keeps the SAME engine reverse edge as the D2.7
// claim (D7 :1364-1398, Acceptance 25).
//
// RED: the confirm endpoint does not exist (unmatched-request 404) and the
// claim has no federated branch (a launch_grant-carrying previous session
// has no credential to copy, so today's claim aborts before any federated
// re-check) — every pair below fails on that missing D7.1 path.
//
// Per the C4.7 scope these pairs prove the LOCK ORDER only; the visibility
// semantics of a disabled issuer are C4.6's red tests.

interface FederatedRecoveryFixture extends LaunchFixture {
  sessionCookie: string;
  sessionId: string;
  launchGrantId: string;
  attemptId: string;
}

async function prepareLaunchedFederatedCandidate(
  overrides: { interruptionTimePolicy?: "strict" | "operator_incident" } = {},
): Promise<FederatedRecoveryFixture> {
  const base = await prepareLaunchCandidate(overrides);
  const launched = await launchFederated(base.grantToken);
  expect(launched.statusCode, launched.body).toBe(200);
  const sessionCookie = cookieFrom(launched, "admission-session");
  const session = (await sessionRows(base.examId))[0]!;
  expect(session.launchGrantId).not.toBeNull();
  const start = await ctx.app.inject({
    method: "POST",
    url: `/api/attempts/${base.examId}/start`,
    cookies: { "admission-session": sessionCookie },
  });
  expect(start.statusCode, start.body).toBe(201);
  return {
    ...base,
    sessionCookie,
    sessionId: session.id,
    launchGrantId: session.launchGrantId!,
    attemptId: start.json().id as string,
  };
}

/**
 * Federated-shaped handoff request row (proposed by the admin, initiated by
 * the device when `deviceTokenDigest` is set). The confirm/claim commands
 * under test read exactly this row state.
 */
async function insertFederatedHandoffRequest(
  fixture: Pick<FederatedRecoveryFixture, "examId" | "profileId" | "sessionId">,
  options: { approved: boolean },
): Promise<{ requestId: string; deviceToken: string }> {
  const requestId = randomUUID();
  const deviceToken = generateToken();
  const now = ctx.app.now();
  await ctx.db.insert(schema.admissionSessionRecoveryRequests).values({
    id: requestId,
    organizationId: ctx.org.id,
    examId: fixture.examId,
    rosterEntryId: null,
    candidateProfileId: fixture.profileId,
    previousSessionId: fixture.sessionId,
    deviceTokenDigest: hashToken(deviceToken),
    handoffCodeDigest: hashToken(`handoff-${randomUUID()}`),
    requestedBy: ctx.admin.id,
    expiresAt: new Date(now.getTime() + 5 * 60_000),
    approvedAt: options.approved ? now : null,
    approvedBy: options.approved ? ctx.admin.id : null,
    consumedAt: null,
    newSessionId: null,
    verificationBasis: options.approved ? "考务现场核验" : null,
    createdAt: now,
    updatedAt: now,
  } as never);
  if (options.approved) {
    // The real confirm revokes the candidate's sessions in the SAME
    // transaction that approves; an approved-but-unclaimed fixture row must
    // mirror that state or the claim's insert hits the federated
    // single-active unique index.
    await ctx.db
      .update(schema.admissionSessions)
      .set({ revokedAt: now })
      .where(eq(schema.admissionSessions.id, fixture.sessionId));
  }
  return { requestId, deviceToken };
}

/** The confirm's reviewer is the authenticated caller and must differ from
 * the row's proposer (the admin) — hence the second admin's cookies. */
function confirmHandoff(requestId: string, examId: string) {
  return ctx.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/admission-sessions/recovery-requests/${requestId}/confirm`,
    payload: { verificationBasis: "考务现场核验持票人" },
    ...reviewerCookies(),
  });
}

/**
 * The federated claim MUST deliver here: the fixture leaves every re-check
 * green (federated origin, issuer enabled, both bindings active, exam open,
 * no roster flag), so the only acceptable convergence is a 200 whose new
 * session copies the ORIGINAL launch grant — a 409 means the federated
 * branch mis-rejected.
 */
async function expectFederatedClaimConverged(
  fixture: FederatedRecoveryFixture,
  requestId: string,
  claimResponse: { statusCode: number; body: string },
): Promise<void> {
  expect(claimResponse.statusCode, claimResponse.body).toBe(200);
  const sessions = await sessionRows(fixture.examId);
  expect(sessions).toHaveLength(2);
  const replacement = sessions.find((entry) => entry.id !== fixture.sessionId)!;
  expect(replacement.launchGrantId).toBe(fixture.launchGrantId);
  expect(replacement.createdByCredentialId).toBeNull();
  const rows = await recoveryRows(fixture.examId);
  expect(rows.filter((entry) => entry.consumedAt !== null)).toHaveLength(1);
  await ctx.drainAuditWritesStrict();
  const audits = (
    await ctx.db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.action, "admission.session.reissue"))
  ).filter(
    (entry) =>
      (entry.metadata as Record<string, unknown>).recoveryRequestId ===
      requestId,
  );
  expect(audits).toHaveLength(1);
}

describe("D7.1 federated recovery lock-order pairs (ADR-031 D14 :2115-2119, C4.7)", () => {
  it(
    "launch × D7.1 confirm: the confirm waits on the exam row held by the launch serialization point",
    { timeout: 20_000 },
    async () => {
      const fixture = await prepareLaunchedFederatedCandidate();
      const { requestId } = await insertFederatedHandoffRequest(fixture, {
        approved: false,
      });
      const holder = holdExamRow({
        examId: fixture.examId,
        mode: "no key update",
      });
      try {
        const response = await requireExamLockWait(
          confirmHandoff(requestId, fixture.examId),
          holder,
        );
        expect(response.statusCode, response.body).toBe(200);
        const row = (await recoveryRows(fixture.examId)).find(
          (entry) => entry.id === requestId,
        )!;
        expect(row.approvedAt).not.toBeNull();
        expect(row.approvedBy).not.toBe(ctx.admin.id);
      } finally {
        holder.release();
        await holder.done;
      }
    },
  );

  it(
    "launch × D7.1 claim: the federated claim waits on the exam row and copies the launch grant",
    { timeout: 20_000 },
    async () => {
      const fixture = await prepareLaunchedFederatedCandidate();
      const { requestId, deviceToken } = await insertFederatedHandoffRequest(
        fixture,
        { approved: true },
      );
      const holder = holdExamRow({
        examId: fixture.examId,
        mode: "no key update",
      });
      try {
        const response = await requireExamLockWait(
          claim(requestId, deviceToken),
          holder,
        );
        expect(response.statusCode, response.body).toBe(200);
        await expectFederatedClaimConverged(fixture, requestId, response);
      } finally {
        holder.release();
        await holder.done;
      }
    },
  );

  it(
    "D7.1 confirm × issuer disable: the confirm waits on the issuer row",
    { timeout: 20_000 },
    async () => {
      const fixture = await prepareLaunchedFederatedCandidate();
      const { requestId } = await insertFederatedHandoffRequest(fixture, {
        approved: false,
      });
      const holder = holdIssuerRow(fixture.issuerId);
      try {
        const response = await requireRowLockWait(
          confirmHandoff(requestId, fixture.examId),
          holder,
          'from "external_issuers"',
        );
        expect(response.statusCode, response.body).toBe(200);
      } finally {
        holder.release();
        await holder.done;
      }
    },
  );

  it(
    "D7.1 claim × issuer disable: the federated claim waits on the issuer row and copies the launch grant",
    { timeout: 20_000 },
    async () => {
      const fixture = await prepareLaunchedFederatedCandidate();
      const { requestId, deviceToken } = await insertFederatedHandoffRequest(
        fixture,
        { approved: true },
      );
      const holder = holdIssuerRow(fixture.issuerId);
      try {
        const response = await requireRowLockWait(
          claim(requestId, deviceToken),
          holder,
          'from "external_issuers"',
        );
        expect(response.statusCode, response.body).toBe(200);
        await expectFederatedClaimConverged(fixture, requestId, response);
      } finally {
        holder.release();
        await holder.done;
      }
    },
  );

  it(
    "federated claim × deadline sweep (Exam FOR UPDATE) converges after the reverse edge",
    { timeout: 30_000 },
    async () => {
      const fixture = await prepareLaunchedFederatedCandidate();
      const { requestId, deviceToken } = await insertFederatedHandoffRequest(
        fixture,
        { approved: true },
      );
      const result = await raceClaimWithEngine({
        fixture,
        requestId,
        deviceToken,
        key: 743011,
        engine: () =>
          autoSubmitAndGrade(
            sideConn.db,
            engineRequestCtx(),
            fixture.attemptId,
            ctx.app.now(),
          ),
      });
      expect(result.engineResult).toBe(false);
      await expectFederatedClaimConverged(
        fixture,
        requestId,
        result.claimResponse,
      );
    },
  );

  it(
    "federated claim × lease takeover execution (Exam FOR UPDATE) converges after the reverse edge",
    { timeout: 30_000 },
    async () => {
      const fixture = await prepareLaunchedFederatedCandidate();
      const { requestId, deviceToken } = await insertFederatedHandoffRequest(
        fixture,
        { approved: true },
      );
      const result = await raceClaimWithEngine({
        fixture,
        requestId,
        deviceToken,
        key: 743012,
        engine: () =>
          takeoverAttemptLease(
            sideConn.db,
            engineRequestCtx(),
            {
              attemptId: fixture.attemptId,
              operationId: randomUUID(),
              mode: "revoke",
              expectedGeneration: 0,
              requestId: null,
              basis: "D7.1 lock-order seam",
              now: ctx.app.now(),
            },
            { audit: { request: auditRequest() } },
          ),
      });
      expect((result.engineResult as { disposition: string }).disposition).toBe(
        "applied",
      );
      await expectFederatedClaimConverged(
        fixture,
        requestId,
        result.claimResponse,
      );
    },
  );

  it(
    "federated claim × operator authorization (Exam FOR UPDATE) converges after the reverse edge",
    { timeout: 30_000 },
    async () => {
      const fixture = await prepareLaunchedFederatedCandidate({
        interruptionTimePolicy: "operator_incident",
      });
      const { requestId, deviceToken } = await insertFederatedHandoffRequest(
        fixture,
        { approved: true },
      );
      const result = await raceClaimWithEngine({
        fixture,
        requestId,
        deviceToken,
        key: 743013,
        engine: () =>
          executeInTransaction(sideConn.db, async (tx) => {
            const tenant = engineTenantCtx();
            const { exams, enrollments, attempts } = createExamEngineRepos(
              {
                examRepo: createExamRepo(tx),
                attemptRepo: createAttemptRepo(tx),
                enrollmentRepo: createEnrollmentRepo(tx),
              },
              tenant,
            );
            const capability = await lockEnrollmentAndAttempt(
              enrollments,
              attempts,
              fixture.attemptId,
            );
            return grantAttemptTime(
              exams,
              attempts,
              enrollments,
              createInterruptionEpisodeRepoAdapter(
                createAttemptInterruptionRepo(tx),
                tenant,
              ),
              createInterruptionEventRepoAdapter(
                createAttemptInterruptionEventRepo(tx),
                tenant,
              ),
              createTimeAdjustmentRepoAdapter(
                createAttemptTimeAdjustmentRepo(tx),
                tenant,
              ),
              createGradingWorksetRepoAdapter(
                createAttemptGradingEntryRepo(tx),
                tenant,
              ),
              null,
              capability,
              {
                attemptId: fixture.attemptId,
                operationId: randomUUID(),
                addedSeconds: 60,
                actorId: ctx.admin.id,
                now: ctx.app.now(),
                reasonCode: "seam_grant",
                reasonText: "D7.1 lock-order seam",
              },
            );
          }),
      });
      expect((result.engineResult as { outcome: string }).outcome).toBe(
        "granted",
      );
      await expectFederatedClaimConverged(
        fixture,
        requestId,
        result.claimResponse,
      );
    },
  );

  it(
    "federated claim × interruption restore (Exam FOR UPDATE) converges after the reverse edge",
    { timeout: 30_000 },
    async () => {
      const fixture = await prepareLaunchedFederatedCandidate();
      await disruptFixture(fixture);
      const { requestId, deviceToken } = await insertFederatedHandoffRequest(
        fixture,
        { approved: true },
      );
      const result = await raceClaimWithEngine({
        fixture,
        requestId,
        deviceToken,
        key: 743014,
        engine: () =>
          executeInTransaction(sideConn.db, async (tx) => {
            const tenant = engineTenantCtx();
            const { exams, enrollments, attempts } = createExamEngineRepos(
              {
                examRepo: createExamRepo(tx),
                attemptRepo: createAttemptRepo(tx),
                enrollmentRepo: createEnrollmentRepo(tx),
              },
              tenant,
            );
            const capability = await lockEnrollmentAndAttempt(
              enrollments,
              attempts,
              fixture.attemptId,
            );
            return restoreInterruptedAttempt(
              exams,
              attempts,
              enrollments,
              createInterruptionEpisodeRepoAdapter(
                createAttemptInterruptionRepo(tx),
                tenant,
              ),
              createInterruptionEventRepoAdapter(
                createAttemptInterruptionEventRepo(tx),
                tenant,
              ),
              createTimeAdjustmentRepoAdapter(
                createAttemptTimeAdjustmentRepo(tx),
                tenant,
              ),
              createGradingWorksetRepoAdapter(
                createAttemptGradingEntryRepo(tx),
                tenant,
              ),
              capability,
              ctx.app.now(),
            );
          }),
      });
      expect((result.engineResult as { lifecycle: string }).lifecycle).toBe(
        "restored",
      );
      await expectFederatedClaimConverged(
        fixture,
        requestId,
        result.claimResponse,
      );
    },
  );

  it(
    "federated claim × save/restore deadline reconciliation (Exam FOR SHARE) converges after the reverse edge",
    { timeout: 30_000 },
    async () => {
      const fixture = await prepareLaunchedFederatedCandidate();
      const { requestId, deviceToken } = await insertFederatedHandoffRequest(
        fixture,
        { approved: true },
      );
      const result = await raceClaimWithEngine({
        fixture,
        requestId,
        deviceToken,
        key: 743015,
        engine: () =>
          executeInTransaction(sideConn.db, async (tx) => {
            const tenant = engineTenantCtx();
            const { exams, enrollments, attempts } = createExamEngineRepos(
              {
                examRepo: createExamRepo(tx),
                attemptRepo: createAttemptRepo(tx),
                enrollmentRepo: createEnrollmentRepo(tx),
              },
              tenant,
            );
            const capability = await lockEnrollmentAndAttempt(
              enrollments,
              attempts,
              fixture.attemptId,
            );
            return prepareReconciledAttemptMutation(
              exams,
              enrollments,
              attempts,
              createGradingWorksetRepoAdapter(
                createAttemptGradingEntryRepo(tx),
                tenant,
              ),
              capability,
              ctx.app.now(),
              {
                mode: "none",
                episodeRepo: createInterruptionEpisodeRepoAdapter(
                  createAttemptInterruptionRepo(tx),
                  tenant,
                ),
                eventRepo: createInterruptionEventRepoAdapter(
                  createAttemptInterruptionEventRepo(tx),
                  tenant,
                ),
              },
            );
          }),
      });
      expect(
        (result.engineResult as { attempt: { id: string } }).attempt.id,
      ).toBe(fixture.attemptId);
      await expectFederatedClaimConverged(
        fixture,
        requestId,
        result.claimResponse,
      );
    },
  );

  it(
    "federated claim × terminal grading (Exam FOR SHARE) converges after the reverse edge",
    { timeout: 30_000 },
    async () => {
      const fixture = await prepareLaunchedFederatedCandidate();
      await markAttemptSubmitted(fixture);
      const { requestId, deviceToken } = await insertFederatedHandoffRequest(
        fixture,
        { approved: true },
      );
      const result = await raceClaimWithEngine({
        fixture,
        requestId,
        deviceToken,
        key: 743016,
        engine: () =>
          executeInTransaction(sideConn.db, async (tx) => {
            const tenant = engineTenantCtx();
            const { exams, enrollments, attempts } = createExamEngineRepos(
              {
                examRepo: createExamRepo(tx),
                attemptRepo: createAttemptRepo(tx),
                enrollmentRepo: createEnrollmentRepo(tx),
              },
              tenant,
            );
            const capability = await lockEnrollmentAndAttempt(
              enrollments,
              attempts,
              fixture.attemptId,
            );
            return finalizeGrading(
              enrollments,
              attempts,
              exams,
              createGradingWorksetRepoAdapter(
                createAttemptGradingEntryRepo(tx),
                tenant,
              ),
              capability,
              ctx.app.now(),
            );
          }),
      });
      expect(result.engineResult).toBe(true);
      await expectFederatedClaimConverged(
        fixture,
        requestId,
        result.claimResponse,
      );
    },
  );
});
