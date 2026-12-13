import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateToken, hashToken } from "@exam/auth/tokens";
import { schema } from "@exam/db/schema/pg";
import { resetRuntimeConfigForTest } from "../../config/runtimeConfig.js";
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
import clientEvents from "../clientEvents.js";
import {
  DEFAULT_CONTROL_FLAGS,
  buildExamPayload,
} from "../attempts/__tests__/attempts.testHelpers.js";

/**
 * ADR-030 D3 reissue delivery + C2 revoke/restore (W3-c, #645).
 *
 * N-04: recovery-request is selector-only and same-shape for real/unknown
 * selectors; staff approval revokes the old session and returns no token; the
 * new device claims with the recovery-device cookie exactly once and receives
 * the new admission session by cookie only.
 *
 * C2/W-03/W-04 S3: session revocation blocks the old device immediately,
 * leaves the attempt in_progress with confirmed answers and the original
 * deadline (revocation ≠ submission), and recovery goes through reissue →
 * takeover-request → staff takeover → claim (a new lease). Early termination
 * stays on the existing force-submit command.
 *
 * Q11: a candidate_session principal is refused the account-only client-events
 * entry; the account path is unchanged (covered by its own suite).
 */

const ORIGINAL_PRESET = process.env.PRODUCT_PRESET;
const ORIGINAL_APPEND = process.env.PRODUCT_CAPABILITIES_APPEND;
const REGISTRATION_KEY = "s-001";

let ctx: TestContext;
let courseId: string;
let questionId: string;

function usePairAppended(): void {
  process.env.PRODUCT_CAPABILITIES_APPEND =
    "admission.roster,attempt.single_device";
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
}

function adminCookies() {
  return { cookies: { "auth-token": ctx.adminToken } };
}

function setCookieLine(
  response: { headers: Record<string, unknown> },
  name: string,
): string {
  const setCookie = response.headers["set-cookie"] as unknown;
  const lines = Array.isArray(setCookie) ? setCookie : [setCookie];
  const line = lines.find((entry) => String(entry).startsWith(`${name}=`));
  if (!line) throw new Error(`${name} cookie missing from response`);
  return String(line);
}

function cookieFrom(
  response: { headers: Record<string, unknown> },
  name: string,
): string {
  return setCookieLine(response, name)
    .split(";")[0]!
    .split("=")
    .slice(1)
    .join("=");
}

function hasClearedCookie(
  response: { headers: Record<string, unknown> },
  name: string,
): boolean {
  const setCookie = response.headers["set-cookie"] as unknown;
  const lines = Array.isArray(setCookie) ? setCookie : [setCookie];
  return lines.some(
    (entry) =>
      String(entry).startsWith(`${name}=`) &&
      /Expires=Thu, 01 Jan 1970|Max-Age=0/.test(String(entry)),
  );
}

interface RosterFixture {
  examId: string;
  rosterEntryId: string;
  credentialToken: string;
  sessionId: string;
  sessionCookie: string;
  attemptId: string;
  leaseToken: string;
  deadlineAt: Date;
}

async function createExam(): Promise<string> {
  const res = await ctx.app.inject({
    method: "POST",
    url: "/api/exams",
    payload: buildExamPayload({
      title: `Reissue Exam ${randomUUID().slice(0, 8)}`,
      courseId,
      questionIds: [questionId],
      totalScore: 50,
      passingScore: 0,
      controlFlags: {
        ...DEFAULT_CONTROL_FLAGS,
        requireQueue: true,
        batchSize: 1,
        batchInterval: 1,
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
  const enable = await ctx.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/roster-admission/enable`,
    ...adminCookies(),
  });
  expect(enable.statusCode, enable.body).toBe(200);
  return examId;
}

async function setupRosterCandidate(): Promise<RosterFixture> {
  const examId = await createExam();
  const register = await ctx.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/roster`,
    payload: {
      registrationKey: REGISTRATION_KEY,
      snapshot: { name: `Roster ${randomUUID().slice(0, 6)}` },
    },
    ...adminCookies(),
  });
  expect(register.statusCode, register.body).toBe(201);
  const rosterEntryId = register.json().id as string;

  const issue = await ctx.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/admission-credentials`,
    payload: {
      rosterEntryId,
      operationId: `issue-${randomUUID()}`,
      ttlSeconds: 600,
    },
    ...adminCookies(),
  });
  expect([200, 201]).toContain(issue.statusCode);
  const credentialToken = issue.json().token as string;

  const redeem = await ctx.app.inject({
    method: "POST",
    url: "/api/admission-sessions/redeem",
    payload: { token: credentialToken },
  });
  expect(redeem.statusCode, redeem.body).toBe(200);
  const sessionCookie = cookieFrom(redeem, "admission-session");
  const sessions = await ctx.db
    .select()
    .from(schema.admissionSessions)
    .where(eq(schema.admissionSessions.examId, examId));
  expect(sessions).toHaveLength(1);
  const sessionId = sessions[0]!.id;

  const queue = await ctx.app.inject({
    method: "POST",
    url: `/api/attempts/${examId}/queue`,
    cookies: { "admission-session": sessionCookie },
  });
  expect(queue.statusCode, queue.body).toBe(200);
  expect(queue.json().status).toBe("ready");

  const start = await ctx.app.inject({
    method: "POST",
    url: `/api/attempts/${examId}/start`,
    cookies: { "admission-session": sessionCookie },
  });
  expect(start.statusCode, start.body).toBe(201);
  const attemptId = start.json().id as string;
  const leaseToken = cookieFrom(start, `attempt-lease.${attemptId}`);

  const save = await ctx.app.inject({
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
    cookies: {
      "admission-session": sessionCookie,
      [`attempt-lease.${attemptId}`]: leaseToken,
    },
  });
  expect(save.statusCode, save.body).toBe(200);
  expect(save.json().accepted).toBe(true);

  const attemptRows = await ctx.db
    .select()
    .from(schema.examAttempts)
    .where(eq(schema.examAttempts.id, attemptId));
  return {
    examId,
    rosterEntryId,
    credentialToken,
    sessionId,
    sessionCookie,
    attemptId,
    leaseToken,
    deadlineAt: attemptRows[0]!.deadlineAt!,
  };
}

async function recoveryRequest(
  fixture: RosterFixture,
  registrationKey = REGISTRATION_KEY,
) {
  return ctx.app.inject({
    method: "POST",
    url: "/api/admission-sessions/recovery-request",
    payload: { examId: fixture.examId, registrationKey },
  });
}

const APPROVAL_BASIS = "考务当面核验持票人与新设备";

async function approve(
  requestId: string,
  examId: string,
  basis = APPROVAL_BASIS,
) {
  return ctx.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/admission-sessions/recovery-requests/${requestId}/approve`,
    payload: { verificationBasis: basis },
    ...adminCookies(),
  });
}

async function claim(requestId: string, recoveryDevice: string | null) {
  return ctx.app.inject({
    method: "POST",
    url: "/api/admission-sessions/recovery-claim",
    payload: { requestId },
    ...(recoveryDevice
      ? { cookies: { "recovery-device": recoveryDevice } }
      : {}),
  });
}

async function attemptRow(attemptId: string) {
  const rows = await ctx.db
    .select()
    .from(schema.examAttempts)
    .where(eq(schema.examAttempts.id, attemptId));
  return rows[0]!;
}

beforeAll(async () => {
  usePairAppended();
  ctx = await buildTestApp(async (fastify) => {
    await fastify.register(courseRoutes);
    await fastify.register(questionRoutes);
    await fastify.register(examRoutes, { prefix: "" });
    await fastify.register(attemptRoutes);
    await fastify.register(admissionRosterRoutes);
    await fastify.register(admissionRedemptionRoutes);
    await fastify.register(admissionRecoveryRoutes);
    await fastify.register(clientEvents);
  });
  const now = new Date();
  courseId = randomUUID();
  await ctx.db.insert(schema.courses).values({
    id: courseId,
    organizationId: ctx.org.id,
    name: "Reissue Course",
    code: `RI-${courseId.slice(0, 4)}`,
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

describe("N-04 / W-04 S3 — recovery-request / approve / claim", () => {
  it("delivers a replacement session without leaking a token and keeps the attempt state", async () => {
    const fixture = await setupRosterCandidate();
    const before = await attemptRow(fixture.attemptId);

    const known = await recoveryRequest(fixture);
    expect(known.statusCode, known.body).toBe(200);
    const requestId = known.json().requestId as string;
    const recoveryDevice = cookieFrom(known, "recovery-device");
    const recoveryDeviceLine = setCookieLine(known, "recovery-device");
    expect(recoveryDeviceLine).toMatch(/HttpOnly/);
    expect(recoveryDeviceLine).toContain("Path=/api/admission-sessions");
    expect(known.body).not.toMatch(/token|digest/i);

    const unknown = await recoveryRequest(fixture, "does-not-exist");
    expect(unknown.statusCode, unknown.body).toBe(200);
    expect(Object.keys(unknown.json()).sort()).toEqual(
      Object.keys(known.json()).sort(),
    );
    expect(unknown.body).not.toMatch(/token|digest/i);

    const approved = await approve(requestId, fixture.examId);
    expect(approved.statusCode, approved.body).toBe(200);
    expect(approved.json()).toEqual({ approved: true, requestId });
    expect(approved.body).not.toMatch(/token|digest/i);
    expect(hasClearedCookie(approved, "admission-session")).toBe(false);

    // The OLD session is revoked immediately (auth fails; the attempt and its
    // lease are untouched — session revocation is not a submission).
    const oldGet = await ctx.app.inject({
      method: "GET",
      url: `/api/attempts/${fixture.attemptId}`,
      cookies: { "admission-session": fixture.sessionCookie },
    });
    expect(oldGet.statusCode, oldGet.body).toBe(401);
    const afterRevoke = await attemptRow(fixture.attemptId);
    expect(afterRevoke.status).toBe("in_progress");
    expect(afterRevoke.answers).toEqual(before.answers);
    expect(afterRevoke.deadlineAt).toEqual(fixture.deadlineAt);
    expect(afterRevoke.submittedAt).toBeNull();

    // Audit: reissue approval carries old/request pointers, never a token.
    await ctx.drainAuditWrites();
    const reissueAudits = await ctx.db
      .select()
      .from(schema.auditLogs)
      .where(
        and(
          eq(schema.auditLogs.action, "admission.session.reissue"),
          eq(schema.auditLogs.targetId, fixture.sessionId),
        ),
      );
    expect(reissueAudits).toHaveLength(1);
    expect(reissueAudits[0]!.metadata).toMatchObject({
      examId: fixture.examId,
      recoveryRequestId: requestId,
      credentialKind: "roster",
      verificationBasis: APPROVAL_BASIS,
    });
    expect(JSON.stringify(reissueAudits[0]!.metadata)).not.toMatch(
      /token|digest/i,
    );

    // Wrong/missing recovery-device cookie: generic rejection, no session.
    expect((await claim(requestId, null)).statusCode).toBe(409);
    const unknownRequest = unknown.json().requestId as string;
    expect(
      (await claim(unknownRequest, cookieFrom(unknown, "recovery-device")))
        .statusCode,
    ).toBe(409);

    // ADR-030 D3 dual-principal exclusion: a VALID account session blocks the
    // claim (409 ACCOUNT_SESSION_ACTIVE) without consuming the request.
    const blockedClaim = await ctx.app.inject({
      method: "POST",
      url: "/api/admission-sessions/recovery-claim",
      payload: { requestId },
      cookies: {
        "recovery-device": recoveryDevice!,
        "auth-token": ctx.adminToken,
      },
    });
    expect(blockedClaim.statusCode, blockedClaim.body).toBe(409);
    expect(blockedClaim.json().error.code).toBe("ACCOUNT_SESSION_ACTIVE");

    // Correct device + request: exactly one new session, cookie-only delivery.
    const claimed = await claim(requestId, recoveryDevice);
    expect(claimed.statusCode, claimed.body).toBe(200);
    expect(claimed.json()).toEqual({ reissued: true, examId: fixture.examId });
    expect(claimed.body).not.toMatch(/token|digest/i);
    const newSessionCookie = cookieFrom(claimed, "admission-session");
    expect(setCookieLine(claimed, "admission-session")).toMatch(/HttpOnly/);
    expect(hasClearedCookie(claimed, "recovery-device")).toBe(true);
    // The clear must target the SAME path the recovery cookie was issued on,
    // otherwise the browser keeps the stale scoped copy.
    expect(setCookieLine(claimed, "recovery-device")).toContain(
      "Path=/api/admission-sessions",
    );

    const sessions = await ctx.db
      .select()
      .from(schema.admissionSessions)
      .where(eq(schema.admissionSessions.examId, fixture.examId));
    expect(sessions).toHaveLength(2);
    const oldSession = sessions.find((s) => s.id === fixture.sessionId)!;
    const newSession = sessions.find((s) => s.id !== fixture.sessionId)!;
    expect(oldSession.revokedAt).not.toBeNull();
    expect(newSession.revokedAt).toBeNull();
    expect(newSession.createdByCredentialId).toBe(
      oldSession.createdByCredentialId,
    );
    expect(newSession.boundAttemptId).toBe(fixture.attemptId);

    // A second claim is consumed-refused and mints no third session.
    expect((await claim(requestId, recoveryDevice)).statusCode).toBe(409);
    expect(
      (
        await ctx.db
          .select()
          .from(schema.admissionSessions)
          .where(eq(schema.admissionSessions.examId, fixture.examId))
      ).length,
    ).toBe(2);

    // The delivered session works for authentication, but the answer lease is
    // still held by the OLD session: protected access is 409 LEASE_REVOKED.
    const newGet = await ctx.app.inject({
      method: "GET",
      url: `/api/attempts/${fixture.attemptId}`,
      cookies: { "admission-session": newSessionCookie },
    });
    expect(newGet.statusCode, newGet.body).toBe(409);
    expect(newGet.json().error.code).toBe("LEASE_REVOKED");

    // Recovery: the new device requests a takeover, staff hands off, claim.
    const takeoverRequest = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${fixture.attemptId}/lease/takeover-request`,
      cookies: { "admission-session": newSessionCookie },
    });
    expect(takeoverRequest.statusCode, takeoverRequest.body).toBe(200);
    const handoffRequestId = takeoverRequest.json().requestId as string;
    const handoff = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${fixture.attemptId}/lease/takeover`,
      payload: {
        operationId: randomUUID(),
        mode: "handoff",
        expectedGeneration: 0,
        requestId: handoffRequestId,
        basis: "device replacement verified by Admin",
      },
      ...adminCookies(),
    });
    expect(handoff.statusCode, handoff.body).toBe(200);
    const leaseClaim = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${fixture.attemptId}/lease/claim`,
      payload: { requestId: handoffRequestId },
      cookies: { "admission-session": newSessionCookie },
    });
    expect(leaseClaim.statusCode, leaseClaim.body).toBe(200);
    const newLeaseToken = cookieFrom(
      leaseClaim,
      `attempt-lease.${fixture.attemptId}`,
    );

    const restoredTake = await ctx.app.inject({
      method: "GET",
      url: `/api/candidate/attempts/${fixture.attemptId}/take`,
      cookies: {
        "admission-session": newSessionCookie,
        [`attempt-lease.${fixture.attemptId}`]: newLeaseToken,
      },
    });
    expect(restoredTake.statusCode, restoredTake.body).toBe(200);
    const restoredQuestion = (
      restoredTake.json().questions as Array<Record<string, unknown>>
    ).find((q) => q.id === questionId)!;
    expect(restoredQuestion.answerValue).toBe(true);
    expect(restoredTake.json().effectiveDeadline).toBe(
      fixture.deadlineAt.toISOString(),
    );
    expect((await attemptRow(fixture.attemptId)).status).toBe("in_progress");

    // Consumed credential re-scan: no second session (W-04 S1/S2).
    const rescan = await ctx.app.inject({
      method: "POST",
      url: "/api/admission-sessions/redeem",
      payload: { token: fixture.credentialToken },
    });
    expect(rescan.statusCode, rescan.body).toBe(409);

    // Q11-c regression: client-events is an ACCOUNT-only route, so the
    // roster principal is unauthenticated there. The zero-oracle 401 carries
    // ADMISSION_SESSION_ENDED because the admission cookie was presented.
    const telemetry = await ctx.app.inject({
      method: "POST",
      url: "/api/client-events",
      payload: { events: [] },
      cookies: { "admission-session": newSessionCookie },
    });
    expect(telemetry.statusCode, telemetry.body).toBe(401);
    expect(telemetry.json().error.code).toBe("ADMISSION_SESSION_ENDED");
  });

  it("C2: session revoke blocks the old device but does not submit; recovery via reissue + takeover + claim", async () => {
    const fixture = await setupRosterCandidate();
    const before = await attemptRow(fixture.attemptId);

    const revoke = await ctx.app.inject({
      method: "DELETE",
      url: `/api/exams/${fixture.examId}/admission-sessions/${fixture.sessionId}`,
      ...adminCookies(),
    });
    expect(revoke.statusCode, revoke.body).toBe(200);

    const oldGet = await ctx.app.inject({
      method: "GET",
      url: `/api/attempts/${fixture.attemptId}`,
      cookies: { "admission-session": fixture.sessionCookie },
    });
    expect(oldGet.statusCode, oldGet.body).toBe(401);
    const oldTake = await ctx.app.inject({
      method: "GET",
      url: `/api/candidate/attempts/${fixture.attemptId}/take`,
      cookies: { "admission-session": fixture.sessionCookie },
    });
    expect(oldTake.statusCode, oldTake.body).toBe(401);

    const afterRevoke = await attemptRow(fixture.attemptId);
    expect(afterRevoke.status).toBe("in_progress");
    expect(afterRevoke.answers).toEqual(before.answers);
    expect(afterRevoke.deadlineAt).toEqual(fixture.deadlineAt);
    expect(afterRevoke.submittedAt).toBeNull();
    expect(afterRevoke.submittedAnswers).toBeNull();
    const gradingEntries = await ctx.db
      .select()
      .from(schema.attemptGradingEntries)
      .where(eq(schema.attemptGradingEntries.attemptId, fixture.attemptId));
    expect(gradingEntries).toHaveLength(0);

    // Reissue delivery (after an explicit revoke).
    const request = await recoveryRequest(fixture);
    expect(request.statusCode, request.body).toBe(200);
    const requestId = request.json().requestId as string;
    const recoveryDevice = cookieFrom(request, "recovery-device");
    expect((await approve(requestId, fixture.examId)).statusCode).toBe(200);
    const claimed = await claim(requestId, recoveryDevice);
    expect(claimed.statusCode, claimed.body).toBe(200);
    const newSessionCookie = cookieFrom(claimed, "admission-session");

    // The new session is authenticated but does not hold the answer lease.
    const newGet = await ctx.app.inject({
      method: "GET",
      url: `/api/attempts/${fixture.attemptId}`,
      cookies: { "admission-session": newSessionCookie },
    });
    expect(newGet.statusCode, newGet.body).toBe(409);
    expect(newGet.json().error.code).toBe("LEASE_REVOKED");

    // Restore authorization: new端 takeover-request → Admin → claim.
    const takeoverRequest = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${fixture.attemptId}/lease/takeover-request`,
      cookies: { "admission-session": newSessionCookie },
    });
    expect(takeoverRequest.statusCode, takeoverRequest.body).toBe(200);
    const handoffRequestId = takeoverRequest.json().requestId as string;
    const handoff = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${fixture.attemptId}/lease/takeover`,
      payload: {
        operationId: randomUUID(),
        mode: "handoff",
        expectedGeneration: 0,
        requestId: handoffRequestId,
        basis: "verified lost-device replacement",
      },
      ...adminCookies(),
    });
    expect(handoff.statusCode, handoff.body).toBe(200);
    const leaseClaim = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${fixture.attemptId}/lease/claim`,
      payload: { requestId: handoffRequestId },
      cookies: { "admission-session": newSessionCookie },
    });
    expect(leaseClaim.statusCode, leaseClaim.body).toBe(200);

    const take = await ctx.app.inject({
      method: "GET",
      url: `/api/candidate/attempts/${fixture.attemptId}/take`,
      cookies: {
        "admission-session": newSessionCookie,
        [`attempt-lease.${fixture.attemptId}`]: cookieFrom(
          leaseClaim,
          `attempt-lease.${fixture.attemptId}`,
        ),
      },
    });
    expect(take.statusCode, take.body).toBe(200);
    expect(take.json().effectiveDeadline).toBe(
      fixture.deadlineAt.toISOString(),
    );
    expect(
      (take.json().questions as Array<Record<string, unknown>>).find(
        (q) => q.id === questionId,
      )!.answerValue,
    ).toBe(true);
    expect((await attemptRow(fixture.attemptId)).status).toBe("in_progress");

    // Early termination still goes through the existing force-submit path.
    const force = await ctx.app.inject({
      method: "POST",
      url: `/api/admin/attempts/${fixture.attemptId}/force-submit`,
      payload: {
        operationId: randomUUID(),
        reason: "candidate requested early termination after device verified",
      },
      ...adminCookies(),
    });
    expect(force.statusCode, force.body).toBe(200);
    const terminal = await attemptRow(fixture.attemptId);
    expect(["submitted", "graded"]).toContain(terminal.status);
    expect(terminal.submissionReason).not.toBeNull();
  });
});

/**
 * ADR-031 D2.7 (#645) — approval evidence is mandatory and the operator can
 * never choose the session: the command accepts exactly `verificationBasis`.
 */
describe("approval evidence (ADR-031 D2.7 step 2)", () => {
  it("rejects a missing basis or a sessionId body with 400", async () => {
    const fixture = await setupRosterCandidate();
    const request = await recoveryRequest(fixture);
    expect(request.statusCode, request.body).toBe(200);
    const requestId = request.json().requestId as string;

    const missing = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${fixture.examId}/admission-sessions/recovery-requests/${requestId}/approve`,
      ...adminCookies(),
    });
    expect(missing.statusCode, missing.body).toBe(400);
    expect(missing.json().error.code).toBe("VALIDATION_ERROR");

    const sessionId = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${fixture.examId}/admission-sessions/recovery-requests/${requestId}/approve`,
      payload: {
        verificationBasis: "考务现场核验",
        sessionId: fixture.sessionId,
      },
      ...adminCookies(),
    });
    expect(sessionId.statusCode, sessionId.body).toBe(400);
    expect(sessionId.json().error.code).toBe("VALIDATION_ERROR");

    const rows = await ctx.db
      .select()
      .from(schema.admissionSessionRecoveryRequests)
      .where(eq(schema.admissionSessionRecoveryRequests.id, requestId));
    expect(rows[0]?.approvedAt).toBeNull();
  });

  it("persists the basis on a roster approval", async () => {
    const fixture = await setupRosterCandidate();
    const request = await recoveryRequest(fixture);
    expect(request.statusCode, request.body).toBe(200);
    const requestId = request.json().requestId as string;

    const approved = await approve(requestId, fixture.examId, "名册审批依据");
    expect(approved.statusCode, approved.body).toBe(200);

    const rows = await ctx.db
      .select()
      .from(schema.admissionSessionRecoveryRequests)
      .where(eq(schema.admissionSessionRecoveryRequests.id, requestId));
    expect(rows[0]!.approvedAt).not.toBeNull();
    expect(rows[0]!.approvedBy).toBe(ctx.admin.id);
    expect(rows[0]!.verificationBasis).toBe("名册审批依据");
  });
});

describe("recovery-request idempotency (same recovery device)", () => {
  it("reuses the pending request instead of accumulating unclaimable rows", async () => {
    const fixture = await setupRosterCandidate();

    const first = await recoveryRequest(fixture);
    expect(first.statusCode, first.body).toBe(200);
    const recoveryDevice = cookieFrom(first, "recovery-device");

    const second = await ctx.app.inject({
      method: "POST",
      url: "/api/admission-sessions/recovery-request",
      payload: { examId: fixture.examId, registrationKey: REGISTRATION_KEY },
      cookies: { "recovery-device": recoveryDevice },
    });
    expect(second.statusCode, second.body).toBe(200);
    expect(second.json().requestId).toBe(first.json().requestId);
    expect(second.json().expiresAt).toBe(first.json().expiresAt);

    const rows = await ctx.db
      .select()
      .from(schema.admissionSessionRecoveryRequests)
      .where(
        eq(schema.admissionSessionRecoveryRequests.examId, fixture.examId),
      );
    expect(rows).toHaveLength(1);
  });
});

describe("recovery reissue after closeAt + late-entry buffer", () => {
  it("keeps a live bound attempt recoverable without minting a new entry window", async () => {
    const fixture = await setupRosterCandidate();
    const now = Date.now();
    await ctx.db
      .update(schema.exams)
      .set({ closeAt: new Date(now - 45 * 60 * 1_000) })
      .where(eq(schema.exams.id, fixture.examId));
    // The operator-extended/live attempt remains the continuity authority
    // even though the exam's new-entry window closed more than 30 minutes ago.
    await ctx.db
      .update(schema.examAttempts)
      .set({ deadlineAt: new Date(now + 60 * 60 * 1_000) })
      .where(eq(schema.examAttempts.id, fixture.attemptId));

    const requested = await recoveryRequest(fixture);
    expect(requested.statusCode, requested.body).toBe(200);
    const requestId = requested.json().requestId as string;
    const recoveryDevice = cookieFrom(requested, "recovery-device");

    const approved = await approve(requestId, fixture.examId);
    expect(approved.statusCode, approved.body).toBe(200);

    const claimed = await claim(requestId, recoveryDevice);
    expect(claimed.statusCode, claimed.body).toBe(200);
    const reissued = cookieFrom(claimed, "admission-session");

    // The reissued session authenticates despite the born-expired entry
    // window because the bound attempt is still live; only the OLD answer
    // lease refuses protected access (409, not 401).
    const read = await ctx.app.inject({
      method: "GET",
      url: `/api/attempts/${fixture.attemptId}`,
      cookies: { "admission-session": reissued },
    });
    expect(read.statusCode, read.body).toBe(409);
    expect(read.json().error.code).toBe("LEASE_REVOKED");

    const sessions = await ctx.db
      .select()
      .from(schema.admissionSessions)
      .where(eq(schema.admissionSessions.examId, fixture.examId));
    const replacement = sessions.find((row) => row.id !== fixture.sessionId);
    expect(replacement).toBeDefined();
    expect(replacement!.boundAttemptId).toBe(fixture.attemptId);
    // Born-expired entry window; live continuity comes from the bound
    // attempt deadline, not from a fresh session expiry.
    expect(replacement!.expiresAt.getTime()).toBeLessThanOrEqual(Date.now());
  });
});

/**
 * ADR-031 D1 / D2.7 (#645, migration 0055) — the recovery approval command
 * must treat a request row without the roster locator columns as the
 * same-shape 409. A request row may be provisional (candidate + previous
 * session, no roster row) or an unbound federated proposal (all three
 * locators empty); the roster-only route must not surface a 500 from the
 * audit/revoke path for such a row.
 */
describe("recovery approval with absent locator columns", () => {
  it("returns RESOURCE_CONFLICT (not 500) when candidate/previous are NULL", async () => {
    const examId = await createExam();
    const requestId = randomUUID();
    const now = new Date();
    await ctx.db.insert(schema.admissionSessionRecoveryRequests).values({
      id: requestId,
      organizationId: ctx.org.id,
      examId,
      rosterEntryId: null as never,
      candidateProfileId: null as never,
      previousSessionId: null as never,
      deviceTokenDigest: "a".repeat(64),
      expiresAt: new Date(now.getTime() + 3_600_000),
      approvedAt: null,
      approvedBy: null,
      consumedAt: null,
      newSessionId: null,
      createdAt: now,
      updatedAt: now,
    } as never);

    const approved = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/admission-sessions/recovery-requests/${requestId}/approve`,
      payload: { verificationBasis: "operator verified the request" },
      ...adminCookies(),
    });
    expect(approved.statusCode, approved.body).toBe(409);
    expect(approved.json().error.code).toBe("RESOURCE_CONFLICT");

    const rows = await ctx.db
      .select()
      .from(schema.admissionSessionRecoveryRequests)
      .where(eq(schema.admissionSessionRecoveryRequests.id, requestId));
    expect(rows[0]?.approvedAt).toBeNull();
  });
});

/**
 * ADR-031 D2.4 / D2.7 (#645, migration 0055) — with nullable locator columns
 * the existing admission endpoints keep their same-shape rejection instead
 * of throwing. Provisional business branches are separate command paths;
 * this suite pins that a NULL locator never becomes a 500.
 */
describe("nullable admission locators keep the same-shape rejection", () => {
  async function createUnrosteredExam(): Promise<string> {
    const now = new Date();
    const examId = randomUUID();
    await ctx.db.insert(schema.exams).values({
      id: examId,
      organizationId: ctx.org.id,
      title: `Unrostered Exam ${examId.slice(0, 8)}`,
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
      questionSnapshot: [],
      controlFlags: {
        ...DEFAULT_CONTROL_FLAGS,
        requireRosterAdmission: false,
      },
      retakePolicy: "unlimited",
      scoreStrategy: "highest",
      maxAttempts: 1,
      resultPublicationMode: "immediate",
      createdAt: now,
      updatedAt: now,
    } as never);
    return examId;
  }

  it("redeem rejects a provisional (NULL roster) credential with the invalid-credential 409", async () => {
    const examId = await createUnrosteredExam();
    const token = generateToken();
    const now = new Date();
    await ctx.db.insert(schema.admissionCredentials).values({
      id: randomUUID(),
      organizationId: ctx.org.id,
      examId,
      rosterEntryId: null as never,
      tokenDigest: hashToken(token),
      issuedAt: now,
      expiresAt: new Date(now.getTime() + 3_600_000),
      issuedBy: ctx.admin.id,
      operationId: `null-roster-${randomUUID()}`,
      createdAt: now,
      updatedAt: now,
    } as never);

    const redeemed = await ctx.app.inject({
      method: "POST",
      url: "/api/admission-sessions/redeem",
      payload: { token },
    });
    expect(redeemed.statusCode, redeemed.body).toBe(409);
    expect(redeemed.json().error.code).toBe("RESOURCE_CONFLICT");
    expect(redeemed.json().error.message).toBe("准考凭证无效或不可用");
  });

  it("recovery-claim answers the same-shape 409 for a request without candidate/previous", async () => {
    const examId = await createUnrosteredExam();
    const requestId = randomUUID();
    const deviceToken = generateToken();
    const now = new Date();
    await ctx.db.insert(schema.admissionSessionRecoveryRequests).values({
      id: requestId,
      organizationId: ctx.org.id,
      examId,
      rosterEntryId: null as never,
      candidateProfileId: null as never,
      previousSessionId: null as never,
      deviceTokenDigest: hashToken(deviceToken),
      expiresAt: new Date(now.getTime() + 3_600_000),
      approvedAt: null,
      approvedBy: null,
      consumedAt: null,
      newSessionId: null,
      createdAt: now,
      updatedAt: now,
    } as never);

    const claimed = await ctx.app.inject({
      method: "POST",
      url: "/api/admission-sessions/recovery-claim",
      payload: { requestId },
      cookies: { "recovery-device": deviceToken },
    });
    expect(claimed.statusCode, claimed.body).toBe(409);
    expect(claimed.json().error.code).toBe("RESOURCE_CONFLICT");
  });
});
