import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { generateToken, hashToken } from "@exam/auth/tokens";
import { schema } from "@exam/db/schema/pg";
import { createAdmissionSessionRepo } from "@exam/db/repository/admissionSessionRepo";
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
import authRoutes from "../auth.js";

/**
 * ADR-031 D2.7 (#645, C3.2e) — provisional session recovery and claim.
 *
 * The recovery selector is no longer the roster registration key only: a
 * CONSUMED provisional ticket is the selector, the request row is bound to
 * the ticket's candidate and most recent session, approval cannot choose a
 * session and re-validates under the unified lock order, and the claim
 * redoes the authorization judgment under its own locks (approval and claim
 * are two transactions).
 *
 * Level: API + real PostgreSQL. The request/approve/claim contracts, the
 * exam-state/flag/source judgments and the one-time consumption are
 * cross-layer behavior; storage null-patterns are pinned by the db suite.
 */

const ORIGINAL_PRESET = process.env.PRODUCT_PRESET;
const ORIGINAL_APPEND = process.env.PRODUCT_CAPABILITIES_APPEND;

const FIXED_NOW = new Date("2026-06-01T09:00:00.000Z");
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

let ctx: TestContext;
let courseId: string;
let questionId: string;

function useAdmissionCeiling(): void {
  process.env.PRODUCT_CAPABILITIES_APPEND =
    "admission.roster,attempt.single_device,admission.provisional";
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
}

function adminCookies() {
  return { cookies: { "auth-token": ctx.adminToken } };
}

function tenantCtx(): { organizationId: string } {
  return { organizationId: ctx.org.id };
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

/** The anti-enumeration success shape: same keys for every selector. */
function responseShape(body: string): string[] {
  return Object.keys(JSON.parse(body) as Record<string, unknown>).sort();
}

function randomDigest(): string {
  return randomUUID().replace(/-/g, "").repeat(2);
}

async function seedExam(
  overrides: {
    requireRosterAdmission?: boolean;
  } = {},
): Promise<string> {
  const id = randomUUID();
  await ctx.db.insert(schema.exams).values({
    id,
    organizationId: ctx.org.id,
    title: `Provisional Recovery ${id.slice(0, 4)}`,
    description: "",
    courseId,
    status: "published",
    timingMode: "timed_window",
    durationMinutes: 60,
    openAt: FIXED_NOW,
    closeAt: new Date(FIXED_NOW.getTime() + 24 * HOUR_MS),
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
    interruptionTimePolicy: "strict",
    interruptionGracePerIncidentSeconds: null,
    interruptionGracePerAttemptSeconds: null,
    syncStartedAt: null,
    createdAt: FIXED_NOW,
    updatedAt: FIXED_NOW,
  } as never);
  return id;
}

function issueProvisional(
  examId: string,
  overrides: { ttlSeconds?: number } = {},
) {
  return ctx.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/admission-credentials`,
    payload: {
      kind: "provisional",
      operationId: `op-${randomUUID()}`,
      ttlSeconds: overrides.ttlSeconds ?? 3_600,
    },
    ...adminCookies(),
  });
}

function redeem(token: string) {
  return ctx.app.inject({
    method: "POST",
    url: "/api/admission-sessions/redeem",
    payload: { token },
  });
}

function recoveryRequest(payload: Record<string, unknown>) {
  return ctx.app.inject({
    method: "POST",
    url: "/api/admission-sessions/recovery-request",
    payload,
  });
}

function approve(
  requestId: string,
  examId: string,
  body: Record<string, unknown>,
) {
  return ctx.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/admission-sessions/recovery-requests/${requestId}/approve`,
    payload: body,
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

interface ProvisionalFixture {
  examId: string;
  credentialId: string;
  credentialToken: string;
  sessionId: string;
  candidateProfileId: string;
  sessionCookie: string;
}

async function redeemProvisionalTicket(
  overrides: { requireRosterAdmission?: boolean } = {},
): Promise<ProvisionalFixture> {
  const examId = await seedExam(overrides);
  const issue = await issueProvisional(examId);
  expect(issue.statusCode, issue.body).toBe(201);
  const credentialId = issue.json().credentialId as string;
  const credentialToken = issue.json().token as string;
  const redeemed = await redeem(credentialToken);
  expect(redeemed.statusCode, redeemed.body).toBe(200);
  const rows = await ctx.db
    .select()
    .from(schema.admissionSessions)
    .where(eq(schema.admissionSessions.examId, examId));
  expect(rows).toHaveLength(1);
  return {
    examId,
    credentialId,
    credentialToken,
    sessionId: rows[0]!.id,
    candidateProfileId: rows[0]!.candidateProfileId,
    sessionCookie: cookieFrom(redeemed, "admission-session"),
  };
}

async function insertProvisionalRequest(
  fixture: ProvisionalFixture,
  options: {
    deviceToken?: string;
    expiresInMs?: number;
    previousSessionId?: string;
    candidateProfileId?: string;
    approved?: boolean;
  } = {},
): Promise<{ requestId: string; deviceToken: string }> {
  const requestId = randomUUID();
  const deviceToken = options.deviceToken ?? generateToken();
  const now = ctx.app.now();
  await ctx.db.insert(schema.admissionSessionRecoveryRequests).values({
    id: requestId,
    organizationId: ctx.org.id,
    examId: fixture.examId,
    rosterEntryId: null,
    candidateProfileId:
      options.candidateProfileId ?? fixture.candidateProfileId,
    previousSessionId: options.previousSessionId ?? fixture.sessionId,
    deviceTokenDigest: hashToken(deviceToken),
    expiresAt: new Date(
      now.getTime() + (options.expiresInMs ?? 15 * MINUTE_MS),
    ),
    approvedAt: options.approved ? now : null,
    approvedBy: options.approved ? ctx.admin.id : null,
    consumedAt: null,
    newSessionId: null,
    verificationBasis: null,
    createdAt: now,
    updatedAt: now,
  } as never);
  return { requestId, deviceToken };
}

function recoveryRows(examId: string) {
  return ctx.db
    .select()
    .from(schema.admissionSessionRecoveryRequests)
    .where(eq(schema.admissionSessionRecoveryRequests.examId, examId));
}

function sessionRows(examId: string) {
  return ctx.db
    .select()
    .from(schema.admissionSessions)
    .where(eq(schema.admissionSessions.examId, examId));
}

beforeAll(async () => {
  useAdmissionCeiling();
  ctx = await buildTestApp(async (fastify) => {
    await fastify.register(courseRoutes);
    await fastify.register(questionRoutes);
    await fastify.register(examRoutes, { prefix: "" });
    await fastify.register(attemptRoutes);
    await fastify.register(admissionRosterRoutes);
    await fastify.register(admissionRedemptionRoutes);
    await fastify.register(admissionRecoveryRoutes);
    await fastify.register(authRoutes, { prefix: "/auth" });
  });
  ctx.setNow(FIXED_NOW);
  courseId = randomUUID();
  questionId = randomUUID();
  await ctx.db.insert(schema.courses).values({
    id: courseId,
    organizationId: ctx.org.id,
    name: "Provisional Recovery Course",
    code: `PRC-${courseId.slice(0, 4)}`,
    description: "",
    createdAt: FIXED_NOW,
    updatedAt: FIXED_NOW,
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
    createdAt: FIXED_NOW,
    updatedAt: FIXED_NOW,
  } as never);
}, 180_000);

afterEach(() => {
  ctx.setNow(FIXED_NOW);
});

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
}, 60_000);

describe("provisional recovery selector (ADR-031 D2.7 step 1)", () => {
  it("binds the request row to the consumed ticket's candidate and latest session after the ticket TTL", async () => {
    const fixture = await redeemProvisionalTicket();
    const credentials = await ctx.db
      .select()
      .from(schema.admissionCredentials)
      .where(eq(schema.admissionCredentials.id, fixture.credentialId));
    expect(credentials).toHaveLength(1);
    // The issued TTL is one hour: advance PAST it so the assertion really
    // exercises "a consumed ticket stays a selector after its TTL" (the TTL
    // only gates redemption).
    const afterTtl = new Date(FIXED_NOW.getTime() + 2 * HOUR_MS);
    expect(credentials[0]!.expiresAt.getTime()).toBeLessThanOrEqual(
      afterTtl.getTime(),
    );
    ctx.setNow(afterTtl);

    const response = await recoveryRequest({
      examId: fixture.examId,
      token: fixture.credentialToken,
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.body).not.toMatch(/token|digest/i);
    const requestId = response.json().requestId as string;
    const deviceToken = cookieFrom(response, "recovery-device");
    expect(deviceToken.length).toBeGreaterThan(0);

    const rows = await recoveryRows(fixture.examId);
    const row = rows.find((entry) => entry.id === requestId);
    expect(row).toBeDefined();
    expect(row!.rosterEntryId).toBeNull();
    expect(row!.candidateProfileId).toBe(fixture.candidateProfileId);
    expect(row!.previousSessionId).toBe(fixture.sessionId);
    expect(row!.deviceTokenDigest).toBe(hashToken(deviceToken));
    expect(row!.approvedAt).toBeNull();
    expect(row!.consumedAt).toBeNull();
  });

  it("anchors on the most recent session created by the ticket (including a reissued one)", async () => {
    const fixture = await redeemProvisionalTicket();

    // Produce a replacement session through the existing direct-request
    // approval + claim flow; the ticket remains the granting credential.
    const first = await insertProvisionalRequest(fixture);
    expect(
      (
        await approve(first.requestId, fixture.examId, {
          verificationBasis: "考务现场核验",
        })
      ).statusCode,
    ).toBe(200);
    // The repo's "latest" is issued_at DESC; the fixed test clock would tie
    // the original and replacement rows without this advance.
    ctx.setNow(new Date(FIXED_NOW.getTime() + MINUTE_MS));
    const claimed = await claim(first.requestId, first.deviceToken);
    expect(claimed.statusCode, claimed.body).toBe(200);
    const replacement = (await sessionRows(fixture.examId)).find(
      (entry) => entry.id !== fixture.sessionId,
    )!;
    expect(replacement.createdByCredentialId).toBe(fixture.credentialId);

    const response = await recoveryRequest({
      examId: fixture.examId,
      token: fixture.credentialToken,
    });
    expect(response.statusCode, response.body).toBe(200);
    const requestId = response.json().requestId as string;
    const row = (await recoveryRows(fixture.examId)).find(
      (entry) => entry.id === requestId,
    )!;
    expect(row.candidateProfileId).toBe(fixture.candidateProfileId);
    expect(row.previousSessionId).toBe(replacement.id);
  });

  it("lands a request row on an exam that does not require roster admission, even after the flag is enabled", async () => {
    const fixture = await redeemProvisionalTicket();
    // The ticket is already consumed, so enabling the flag afterwards must
    // not erase the only recovery selector; the request row still lands and
    // approval is the lock-under re-check that refuses continuation.
    await ctx.db.execute(
      sql`update exams set control_flags = jsonb_set(control_flags, '{requireRosterAdmission}', 'true'::jsonb), updated_at = now() where id = ${fixture.examId}`,
    );

    const response = await recoveryRequest({
      examId: fixture.examId,
      token: fixture.credentialToken,
    });
    expect(response.statusCode, response.body).toBe(200);
    const rows = await recoveryRows(fixture.examId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.candidateProfileId).toBe(fixture.candidateProfileId);
    expect(rows[0]!.previousSessionId).toBe(fixture.sessionId);
  });

  it("rejects unknown, unconsumed, revoked and other-exam tickets with the same shape and no row", async () => {
    const fixture = await redeemProvisionalTicket();
    const otherExamId = await seedExam();

    // Positive control: the very same selector shape works for the consumed,
    // same-exam ticket (otherwise the negative arms below are vacuous).
    const control = await recoveryRequest({
      examId: fixture.examId,
      token: fixture.credentialToken,
    });
    expect(control.statusCode, control.body).toBe(200);
    expect((await recoveryRows(fixture.examId)).length).toBe(1);
    const controlBody = control.json() as Record<string, unknown>;

    const unknown = await recoveryRequest({
      examId: fixture.examId,
      token: "unknown-provisional-token-000000000000",
    });
    expect(unknown.statusCode, unknown.body).toBe(200);
    expect(Object.keys(unknown.json()).sort()).toEqual(
      Object.keys(controlBody).sort(),
    );

    // Issued but never redeemed.
    const unconsumed = await issueProvisional(otherExamId);
    expect(unconsumed.statusCode, unconsumed.body).toBe(201);
    const unconsumedToken = unconsumed.json().token as string;
    const unconsumedResponse = await recoveryRequest({
      examId: otherExamId,
      token: unconsumedToken,
    });
    expect(unconsumedResponse.statusCode, unconsumedResponse.body).toBe(200);

    // Issued, revoked before redemption.
    const revokedIssue = await issueProvisional(otherExamId);
    expect(revokedIssue.statusCode, revokedIssue.body).toBe(201);
    const revoked = await ctx.app.inject({
      method: "DELETE",
      url: `/api/exams/${otherExamId}/admission-credentials/${revokedIssue.json().credentialId as string}`,
      ...adminCookies(),
    });
    expect(revoked.statusCode, revoked.body).toBe(200);
    const revokedResponse = await recoveryRequest({
      examId: otherExamId,
      token: revokedIssue.json().token as string,
    });
    expect(revokedResponse.statusCode, revokedResponse.body).toBe(200);

    // Consumed, but presented for a different exam.
    const otherExamResponse = await recoveryRequest({
      examId: otherExamId,
      token: fixture.credentialToken,
    });
    expect(otherExamResponse.statusCode, otherExamResponse.body).toBe(200);

    // Only the positive control wrote a row.
    expect(await recoveryRows(fixture.examId)).toHaveLength(1);
    expect(await recoveryRows(otherExamId)).toHaveLength(0);

    // Identical failure shape: no existence oracle.
    for (const response of [
      unknown,
      unconsumedResponse,
      revokedResponse,
      otherExamResponse,
    ]) {
      expect(responseShape(response.body)).toEqual(responseShape(unknown.body));
      expect(response.body).not.toMatch(/token|digest/i);
    }
  });

  it("rejects a roster credential token presented on the provisional branch without a row", async () => {
    const examId = await seedExam({ requireRosterAdmission: true });
    const key = `roster-${randomUUID().slice(0, 8)}`;
    const register = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/roster`,
      payload: { registrationKey: key, snapshot: { name: "名册考生" } },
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
    const rosterToken = issue.json().token as string;
    const redeemed = await redeem(rosterToken);
    expect(redeemed.statusCode, redeemed.body).toBe(200);

    const response = await recoveryRequest({ examId, token: rosterToken });
    expect(response.statusCode, response.body).toBe(200);
    const unknown = await recoveryRequest({
      examId,
      token: "unknown-provisional-token-000000000000",
    });
    expect(responseShape(response.body)).toEqual(responseShape(unknown.body));
    expect(await recoveryRows(examId)).toHaveLength(0);
  });
});

describe("provisional approval (ADR-031 D2.7 step 2)", () => {
  it("requires verificationBasis and returns 400 for a body without it or with sessionId", async () => {
    const fixture = await redeemProvisionalTicket();
    const { requestId } = await insertProvisionalRequest(fixture);

    const missing = await approve(requestId, fixture.examId, {});
    expect(missing.statusCode, missing.body).toBe(400);
    expect(missing.json().error.code).toBe("VALIDATION_ERROR");

    const sessionId = await approve(requestId, fixture.examId, {
      verificationBasis: "考务现场核验",
      sessionId: fixture.sessionId,
    });
    expect(sessionId.statusCode, sessionId.body).toBe(400);
    expect(sessionId.json().error.code).toBe("VALIDATION_ERROR");

    const rows = await recoveryRows(fixture.examId);
    expect(rows[0]!.approvedAt).toBeNull();
  });

  it("persists the basis and audits credentialKind=provisional with the basis", async () => {
    const fixture = await redeemProvisionalTicket();
    const { requestId } = await insertProvisionalRequest(fixture);
    const basis = "考务现场核验持票人与新设备";

    const response = await approve(requestId, fixture.examId, {
      verificationBasis: basis,
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({ approved: true, requestId });
    expect(response.body).not.toMatch(/token|digest/i);

    const rows = await recoveryRows(fixture.examId);
    const row = rows.find((entry) => entry.id === requestId)!;
    expect(row.approvedAt).not.toBeNull();
    expect(row.approvedBy).toBe(ctx.admin.id);
    expect(row.verificationBasis).toBe(basis);

    // Approval revokes the previous session before writing approved_at.
    const sessions = await sessionRows(fixture.examId);
    expect(
      sessions.find((entry) => entry.id === fixture.sessionId)!.revokedAt,
    ).not.toBeNull();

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
    expect(audits[0]!.targetId).toBe(fixture.sessionId);
    expect(audits[0]!.metadata).toMatchObject({
      examId: fixture.examId,
      recoveryRequestId: requestId,
      candidateProfileId: fixture.candidateProfileId,
      previousSessionId: fixture.sessionId,
      credentialKind: "provisional",
      verificationBasis: basis,
    });
    expect(audits[0]!.metadata).not.toHaveProperty("newSessionId");
    expect(JSON.stringify(audits[0]!.metadata)).not.toMatch(/token|digest/i);
  });

  it("rejects approval when requireRosterAdmission was enabled after the request", async () => {
    const fixture = await redeemProvisionalTicket();
    const { requestId } = await insertProvisionalRequest(fixture);
    await ctx.db.execute(
      sql`update exams set control_flags = jsonb_set(control_flags, '{requireRosterAdmission}', 'true'::jsonb), updated_at = now() where id = ${fixture.examId}`,
    );

    const response = await approve(requestId, fixture.examId, {
      verificationBasis: "考务现场核验",
    });
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json().error.code).toBe("RESOURCE_CONFLICT");
    expect((await recoveryRows(fixture.examId))[0]!.approvedAt).toBeNull();
    expect(
      (await sessionRows(fixture.examId)).find(
        (entry) => entry.id === fixture.sessionId,
      )!.revokedAt,
    ).toBeNull();
  });

  it("rejects approval on a canceled or archived exam", async () => {
    for (const status of ["canceled", "archived"] as const) {
      const fixture = await redeemProvisionalTicket();
      const { requestId } = await insertProvisionalRequest(fixture);
      await ctx.db
        .update(schema.exams)
        .set({ status })
        .where(eq(schema.exams.id, fixture.examId));

      const response = await approve(requestId, fixture.examId, {
        verificationBasis: "考务现场核验",
      });
      expect(response.statusCode, `${status}: ${response.body}`).toBe(409);
      expect(response.json().error.code).toBe("RESOURCE_CONFLICT");
      expect((await recoveryRows(fixture.examId))[0]!.approvedAt).toBeNull();
    }
  });

  it("rejects a provisional request whose previous session was granted by a roster credential", async () => {
    // Redeem the roster credential while roster admission is enabled, then
    // disable it before approval: the flag check cannot mask the provenance
    // check under test.
    const examId = await seedExam({ requireRosterAdmission: true });
    const key = `forged-${randomUUID().slice(0, 8)}`;
    const register = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/roster`,
      payload: { registrationKey: key, snapshot: { name: "名册考生" } },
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
    const redeemed = await redeem(issue.json().token as string);
    expect(redeemed.statusCode, redeemed.body).toBe(200);
    // Disable roster admission BEFORE approval: the flag check must not mask
    // the granting-credential provenance check under test.
    await ctx.db.execute(
      sql`update exams set control_flags = jsonb_set(control_flags, '{requireRosterAdmission}', 'false'::jsonb), updated_at = now() where id = ${examId}`,
    );
    const approvalTimeExam = (
      await ctx.db
        .select()
        .from(schema.exams)
        .where(eq(schema.exams.id, examId))
    )[0]!;
    expect(approvalTimeExam.controlFlags.requireRosterAdmission).toBe(false);
    const rosterSession = (await sessionRows(examId))[0]!;

    const { requestId } = await insertProvisionalRequest({
      examId,
      credentialId: issue.json().credentialId as string,
      credentialToken: issue.json().token as string,
      sessionId: rosterSession.id,
      candidateProfileId: rosterSession.candidateProfileId,
      sessionCookie: "",
    });

    const response = await approve(requestId, examId, {
      verificationBasis: "考务现场核验",
    });
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json().error.code).toBe("RESOURCE_CONFLICT");
    expect((await recoveryRows(examId))[0]!.approvedAt).toBeNull();
  });
});

describe("provisional claim (ADR-031 D2.7 step 3)", () => {
  it("mints exactly one session, copies the granting credential, binds the live attempt, consumes once and audits kind", async () => {
    const fixture = await redeemProvisionalTicket();
    const start = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${fixture.examId}/start`,
      cookies: { "admission-session": fixture.sessionCookie },
    });
    expect(start.statusCode, start.body).toBe(201);
    const attemptId = start.json().id as string;

    const { requestId, deviceToken } = await insertProvisionalRequest(fixture);
    const basis = "考务现场核验持票人";
    const approved = await approve(requestId, fixture.examId, {
      verificationBasis: basis,
    });
    expect(approved.statusCode, approved.body).toBe(200);

    const claimed = await claim(requestId, deviceToken);
    expect(claimed.statusCode, claimed.body).toBe(200);
    expect(claimed.json()).toEqual({
      reissued: true,
      examId: fixture.examId,
    });
    expect(claimed.body).not.toMatch(/token|digest/i);
    const newSessionCookie = cookieFrom(claimed, "admission-session");
    expect(newSessionCookie.length).toBeGreaterThan(0);

    const sessions = await sessionRows(fixture.examId);
    expect(sessions).toHaveLength(2);
    const replacement = sessions.find(
      (entry) => entry.id !== fixture.sessionId,
    )!;
    expect(replacement.rosterEntryId).toBeNull();
    expect(replacement.createdByCredentialId).toBe(fixture.credentialId);
    expect(replacement.candidateProfileId).toBe(fixture.candidateProfileId);
    expect(replacement.boundAttemptId).toBe(attemptId);
    expect(replacement.revokedAt).toBeNull();

    const rows = await recoveryRows(fixture.examId);
    const request = rows.find((entry) => entry.id === requestId)!;
    expect(request.consumedAt).not.toBeNull();
    expect(request.newSessionId).toBe(replacement.id);

    // The delivered session authenticates and can resume the saved state.
    const me = await ctx.app.inject({
      method: "GET",
      url: "/api/auth/me",
      cookies: { "admission-session": newSessionCookie },
    });
    expect(me.statusCode, me.body).toBe(200);
    expect(me.json()).toMatchObject({
      id: fixture.candidateProfileId,
      name: "临时考生",
    });

    // A second claim is refused and mints no third session.
    const second = await claim(requestId, deviceToken);
    expect(second.statusCode, second.body).toBe(409);
    expect(await sessionRows(fixture.examId)).toHaveLength(2);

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
    expect(audits).toHaveLength(2);
    const approvalAudit = audits.find(
      (entry) => entry.targetId === fixture.sessionId,
    )!;
    const claimAudit = audits.find(
      (entry) => entry.targetId === replacement.id,
    )!;
    expect(approvalAudit.metadata).toMatchObject({
      credentialKind: "provisional",
      verificationBasis: basis,
    });
    expect(claimAudit.metadata).toMatchObject({
      credentialKind: "provisional",
      newSessionId: replacement.id,
    });
    expect(claimAudit.actorId).toBe(`candidate:${fixture.candidateProfileId}`);
    expect(claimAudit.metadata).not.toHaveProperty("verificationBasis");
  });

  it("redoes the exam-flag judgment after approval: 409 and no session", async () => {
    const fixture = await redeemProvisionalTicket();
    const { requestId, deviceToken } = await insertProvisionalRequest(fixture);
    const approved = await approve(requestId, fixture.examId, {
      verificationBasis: "考务现场核验",
    });
    expect(approved.statusCode, approved.body).toBe(200);

    await ctx.db.execute(
      sql`update exams set control_flags = jsonb_set(control_flags, '{requireRosterAdmission}', 'true'::jsonb), updated_at = now() where id = ${fixture.examId}`,
    );
    const claimed = await claim(requestId, deviceToken);
    expect(claimed.statusCode, claimed.body).toBe(409);
    expect(claimed.json().error.code).toBe("RESOURCE_CONFLICT");
    expect(await sessionRows(fixture.examId)).toHaveLength(1);
    expect((await recoveryRows(fixture.examId))[0]!.consumedAt).toBeNull();
  });

  it("redoes the exam-state judgment after approval: canceled exam is a 409 with no session", async () => {
    const fixture = await redeemProvisionalTicket();
    const { requestId, deviceToken } = await insertProvisionalRequest(fixture);
    const approved = await approve(requestId, fixture.examId, {
      verificationBasis: "考务现场核验",
    });
    expect(approved.statusCode, approved.body).toBe(200);

    await ctx.db
      .update(schema.exams)
      .set({ status: "canceled" })
      .where(eq(schema.exams.id, fixture.examId));
    const claimed = await claim(requestId, deviceToken);
    expect(claimed.statusCode, claimed.body).toBe(409);
    expect(claimed.json().error.code).toBe("RESOURCE_CONFLICT");
    expect(await sessionRows(fixture.examId)).toHaveLength(1);
    expect((await recoveryRows(fixture.examId))[0]!.consumedAt).toBeNull();
  });

  it("refuses when the candidate/exam has another unrevoked session, including a naturally ended one", async () => {
    const fixture = await redeemProvisionalTicket();
    const { requestId, deviceToken } = await insertProvisionalRequest(fixture);
    const approved = await approve(requestId, fixture.examId, {
      verificationBasis: "考务现场核验",
    });
    expect(approved.statusCode, approved.body).toBe(200);

    // Naturally ended (past expiresAt) but NEVER revoked: D2.7 step 3 blocks
    // on `revoked_at IS NULL`, not on liveness.
    await createAdmissionSessionRepo(ctx.db).create(tenantCtx(), {
      examId: fixture.examId,
      rosterEntryId: null,
      candidateProfileId: fixture.candidateProfileId,
      tokenDigest: randomDigest(),
      issuedAt: new Date(FIXED_NOW.getTime() - 48 * HOUR_MS),
      expiresAt: new Date(FIXED_NOW.getTime() - 24 * HOUR_MS),
      createdByCredentialId: fixture.credentialId,
    });

    const claimed = await claim(requestId, deviceToken);
    expect(claimed.statusCode, claimed.body).toBe(409);
    expect(claimed.json().error.code).toBe("RESOURCE_CONFLICT");
    expect(await sessionRows(fixture.examId)).toHaveLength(2);
    expect((await recoveryRows(fixture.examId))[0]!.consumedAt).toBeNull();
  });
});
