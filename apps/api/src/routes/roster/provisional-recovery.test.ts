import { createSign, generateKeyPairSync, randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { generateToken, hashToken } from "@exam/auth/tokens";
import { hashPassword } from "@exam/auth/password";
import { signJWT } from "@exam/auth/session";
import { schema } from "@exam/db/schema/pg";
import { createAdmissionSessionRepo } from "@exam/db/repository/admissionSessionRepo";
import { createCandidateRepo } from "@exam/db/repository/candidateRepo";
import { createEnrollmentRepo } from "@exam/db/repository/enrollmentRepo";
import { createExternalIssuerRepo } from "@exam/db/repository/externalIssuerRepo";
import { createExternalExamBindingRepo } from "@exam/db/repository/externalExamBindingRepo";
import { createExternalIdentityBindingRepo } from "@exam/db/repository/externalIdentityBindingRepo";
import type { RequestContext } from "@exam/domain";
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
const ORIGINAL_AUDIENCE = process.env.FEDERATION_AUDIENCE;

const FIXED_NOW = new Date("2026-06-01T09:00:00.000Z");
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const AUDIENCE = "recovery-handoff.exam.internal";

let ctx: TestContext;
let courseId: string;
let questionId: string;
// A second active Admin: the federated handoff reviewer is the authenticated
// caller and must differ from the proposer (ADR-031 D7.1/D3.2 :901-903).
let reviewerToken: string;

function useAdmissionCeiling(): void {
  process.env.PRODUCT_CAPABILITIES_APPEND =
    "admission.roster,attempt.single_device,admission.provisional,admission.federated";
  process.env.FEDERATION_AUDIENCE = AUDIENCE;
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
    await fastify.register(federationRoutes);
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

  // Second Admin (the federated handoff reviewer): the reviewer identity is
  // the authenticated context and must differ from the proposer (D7.1/D3.2).
  const reviewerId = randomUUID();
  await ctx.db.insert(schema.users).values({
    id: reviewerId,
    organizationId: ctx.org.id,
    username: `recovery-reviewer-${reviewerId.slice(0, 8)}`,
    passwordHash: await hashPassword("recovery-reviewer-pass"),
    name: "Recovery Handoff Reviewer",
    role: "Admin",
    isActive: true,
    createdAt: FIXED_NOW,
    updatedAt: FIXED_NOW,
  });
  await ctx.db.insert(schema.userRoleAssignments).values({
    id: randomUUID(),
    organizationId: ctx.org.id,
    userId: reviewerId,
    role: "Admin" as never,
    isPrimary: true,
    isActive: true,
    createdAt: FIXED_NOW,
    updatedAt: FIXED_NOW,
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
  if (ORIGINAL_AUDIENCE === undefined) {
    delete process.env.FEDERATION_AUDIENCE;
  } else {
    process.env.FEDERATION_AUDIENCE = ORIGINAL_AUDIENCE;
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

/**
 * ADR-031 D7.1 (#645, C4.7) — the federated offline recovery handoff:
 * propose (staff, one-time plaintext code) → initiate (candidate's new
 * device, code as selector) → confirm (a DIFFERENT account, kill-switch
 * re-checks under the unified lock order) → claim (one-time, cookie-only,
 * copies launch_grant_id). Every step below fails today because the
 * handoffCode contract shape and the propose/confirm endpoints do not
 * exist yet (admissionRecovery.ts discriminates only `"token" in data`).
 */

const HANDOFF_KEY_PAIR = generateKeyPairSync("rsa", { modulusLength: 2048 });
const HANDOFF_PRIVATE = HANDOFF_KEY_PAIR.privateKey.export({
  type: "pkcs8",
  format: "pem",
}) as string;
const HANDOFF_PUBLIC = HANDOFF_KEY_PAIR.publicKey.export({
  type: "spki",
  format: "pem",
}) as string;

/** Crockford base32: digits + letters minus I, L, O, U (D7.1 :1464-1465). */
const CROCKFORD_16 = /^[0-9ABCDEFGHJKMNPQRSTVWXYZ]{16}$/;
const HANDOFF_TTL_MS = 5 * MINUTE_MS;
const PROPOSE_BASIS = "考生当面核验，身份由上游记录核对";
const CONFIRM_BASIS = "复核者现场核对提议与考生新设备";

interface FederatedFixture {
  examId: string;
  issuerId: string;
  issuerKey: string;
  subject: string;
  bindingId: string;
  profileId: string;
  sessionId: string;
  launchGrantId: string;
  sessionCookie: string;
}

function seedCtx(): RequestContext {
  return {
    actorId: ctx.admin.id,
    organizationId: ctx.org.id,
    role: "Admin",
    permissions: [],
    sessionId: "seed",
    targetOrganizationId: ctx.org.id,
  };
}

function reviewerCookies() {
  return { cookies: { "auth-token": reviewerToken } };
}

function b64uHandoff(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

/** Hand-rolled RS256 LaunchGrant (the upstream issuer's job, not a product path). */
function signHandoffGrant(input: {
  issuerKey: string;
  subject: string;
  examKey: string;
}): string {
  const nowSec = Math.floor(ctx.app.now().getTime() / 1000);
  const payload = {
    iss: input.issuerKey,
    sub: input.subject,
    aud: AUDIENCE,
    iat: nowSec,
    exp: nowSec + 120,
    jti: `jti-${randomUUID().replace(/-/g, "")}`,
    exam_key: input.examKey,
  };
  const signingInput = `${b64uHandoff({ alg: "RS256", typ: "exam-launch+jwt" })}.${b64uHandoff(payload)}`;
  const signer = createSign("RSA-SHA256");
  signer.update(signingInput);
  return `${signingInput}.${Buffer.from(signer.sign(HANDOFF_PRIVATE)).toString("base64url")}`;
}

/** E0 candidate + active issuer/binding + a launched federated session. */
async function prepareFederatedSession(): Promise<FederatedFixture> {
  const examId = await seedExam();
  const issuerKey = `handoff-${randomUUID().slice(0, 10)}`;
  const issuer = await createExternalIssuerRepo(ctx.db).create(seedCtx(), {
    issuerKey,
    displayName: `Handoff Upstream ${issuerKey.slice(-4)}`,
    algorithm: "RS256",
    publicKey: HANDOFF_PUBLIC,
    keyFingerprint: hashToken(HANDOFF_PUBLIC),
  });
  const subject = `handoff-subject-${randomUUID().slice(0, 8)}`;
  const profile = await createCandidateRepo(ctx.db).createUnboundProfile(
    seedCtx(),
    { source: "federated", now: FIXED_NOW },
  );
  const binding = await createExternalIdentityBindingRepo(ctx.db).create(
    seedCtx(),
    {
      issuerId: issuer.id,
      externalSubject: subject,
      candidateProfileId: profile.id,
      origin: "staff",
      createdBy: ctx.admin.id,
    },
  );
  await createEnrollmentRepo(ctx.db).ensureAssigned(seedCtx(), {
    examId,
    candidateId: profile.id,
    now: FIXED_NOW,
  });
  const examBinding = await createExternalExamBindingRepo(ctx.db).create(
    seedCtx(),
    {
      issuerId: issuer.id,
      externalExamKey: `handoff-key-${randomUUID().slice(0, 8)}`,
      examId,
      allowJitEnrollment: false,
      createdBy: ctx.admin.id,
    },
  );
  const launched = await ctx.app.inject({
    method: "POST",
    url: "/api/federation/launch",
    payload: {
      grant: signHandoffGrant({
        issuerKey,
        subject,
        examKey: examBinding.externalExamKey,
      }),
    },
  });
  expect(launched.statusCode, launched.body).toBe(200);
  const sessions = await sessionRows(examId);
  expect(sessions).toHaveLength(1);
  return {
    examId,
    issuerId: issuer.id,
    issuerKey,
    subject,
    bindingId: binding.id,
    profileId: sessions[0]!.candidateProfileId,
    sessionId: sessions[0]!.id,
    launchGrantId: sessions[0]!.launchGrantId!,
    sessionCookie: cookieFrom(launched, "admission-session"),
  };
}

function proposeHandoff(
  examId: string,
  fixture: Pick<FederatedFixture, "profileId" | "sessionId">,
) {
  return ctx.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/admission-sessions/recovery-handoffs`,
    payload: {
      candidateProfileId: fixture.profileId,
      sessionId: fixture.sessionId,
      verificationBasis: PROPOSE_BASIS,
    },
    ...adminCookies(),
  });
}

function initiateHandoff(examId: string, handoffCode: string) {
  return recoveryRequest({ examId, handoffCode });
}

function confirmHandoff(
  requestId: string,
  examId: string,
  cookies: () => { cookies: { "auth-token": string } } = reviewerCookies,
) {
  return ctx.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/admission-sessions/recovery-requests/${requestId}/confirm`,
    payload: { verificationBasis: CONFIRM_BASIS },
    ...cookies(),
  });
}

function disableIssuer(issuerId: string) {
  return ctx.db
    .update(schema.externalIssuers)
    .set({
      status: "disabled" as const,
      disabledAt: FIXED_NOW,
      disabledBy: ctx.admin.id,
    })
    .where(eq(schema.externalIssuers.id, issuerId));
}

function revokeIdentityBinding(bindingId: string) {
  return ctx.db
    .update(schema.externalIdentityBindings)
    .set({
      status: "revoked" as const,
      revokedAt: FIXED_NOW,
      revokedBy: ctx.admin.id,
    })
    .where(eq(schema.externalIdentityBindings.id, bindingId));
}

describe("federated handoff recovery (ADR-031 D7.1, C4.7)", () => {
  it(
    "runs the four-stage chain: propose once, initiate by code, confirm by another account, claim copies the launch grant",
    { timeout: 60_000 },
    async () => {
      const fixture = await prepareFederatedSession();
      const start = await ctx.app.inject({
        method: "POST",
        url: `/api/attempts/${fixture.examId}/start`,
        cookies: { "admission-session": fixture.sessionCookie },
      });
      expect(start.statusCode, start.body).toBe(201);
      const attemptId = start.json().id as string;

      // ── Stage 1: propose (staff). The plaintext code is returned ONCE.
      const propose = await proposeHandoff(fixture.examId, fixture);
      expect(propose.statusCode, propose.body).toBe(201);
      expect(propose.body).not.toMatch(/digest/i);
      const proposed = propose.json() as {
        requestId: string;
        expiresAt: string;
        handoffCode: string;
      };
      const code = proposed.handoffCode;
      expect(code).toMatch(CROCKFORD_16);
      // Default 5-minute validity, computed from the fixed server clock.
      expect(proposed.expiresAt).toBe(
        new Date(FIXED_NOW.getTime() + HANDOFF_TTL_MS).toISOString(),
      );

      const row = (await recoveryRows(fixture.examId)).find(
        (entry) => entry.id === proposed.requestId,
      )!;
      expect(row).toBeDefined();
      // The request row carries the proposal's locators and the proposer;
      // the code exists ONLY as its SHA-256 hex digest (P4).
      expect(row.rosterEntryId).toBeNull();
      expect(row.candidateProfileId).toBe(fixture.profileId);
      expect(row.previousSessionId).toBe(fixture.sessionId);
      expect(row.requestedBy).toBe(ctx.admin.id);
      expect(row.deviceTokenDigest).toBeNull();
      expect(row.handoffCodeDigest).toBe(hashToken(code));
      expect(row.approvedAt).toBeNull();
      expect(row.consumedAt).toBeNull();

      await ctx.drainAuditWritesStrict();
      const proposeAudits = (
        await ctx.db
          .select()
          .from(schema.auditLogs)
          .where(
            eq(schema.auditLogs.action, "admission.session.recover.propose"),
          )
      ).filter((entry) => entry.targetId === proposed.requestId);
      expect(proposeAudits).toHaveLength(1);
      expect(proposeAudits[0]!.metadata).toMatchObject({
        verificationBasis: PROPOSE_BASIS,
      });
      expect(JSON.stringify(proposeAudits[0]!.metadata)).not.toContain(code);

      // ── Stage 2: initiate (the candidate's new device, code as selector).
      const initiate = await initiateHandoff(fixture.examId, code);
      expect(initiate.statusCode, initiate.body).toBe(200);
      expect(Object.keys(initiate.json()).sort()).toEqual([
        "expiresAt",
        "requestId",
      ]);
      expect(initiate.json().requestId).toBe(proposed.requestId);
      const deviceToken = cookieFrom(initiate, "recovery-device");
      expect(deviceToken.length).toBeGreaterThan(0);
      const initiatedRow = (await recoveryRows(fixture.examId)).find(
        (entry) => entry.id === proposed.requestId,
      )!;
      expect(initiatedRow.deviceTokenDigest).toBe(hashToken(deviceToken));
      expect(initiatedRow.handoffCodeDigest).toBe(hashToken(code));
      expect(initiatedRow.requestedBy).toBe(ctx.admin.id);

      // ── Stage 3: confirm by a DIFFERENT account (reviewer from context).
      const confirm = await confirmHandoff(proposed.requestId, fixture.examId);
      expect(confirm.statusCode, confirm.body).toBe(200);
      const confirmedRow = (await recoveryRows(fixture.examId)).find(
        (entry) => entry.id === proposed.requestId,
      )!;
      expect(confirmedRow.approvedAt).not.toBeNull();
      expect(confirmedRow.approvedBy).not.toBe(ctx.admin.id);
      expect(confirmedRow.verificationBasis).toBe(CONFIRM_BASIS);
      // Approval revokes the federated session it replaces.
      const revokedOriginal = (await sessionRows(fixture.examId)).find(
        (entry) => entry.id === fixture.sessionId,
      )!;
      expect(revokedOriginal.revokedAt).not.toBeNull();

      await ctx.drainAuditWritesStrict();
      const approveAudits = (
        await ctx.db
          .select()
          .from(schema.auditLogs)
          .where(
            eq(schema.auditLogs.action, "admission.session.recover.approve"),
          )
      ).filter((entry) => entry.targetId === proposed.requestId);
      expect(approveAudits).toHaveLength(1);
      expect(approveAudits[0]!.metadata).toMatchObject({
        verificationBasis: CONFIRM_BASIS,
      });

      // ── Stage 4: claim (one-time, cookie-only, launch grant copied).
      const claimed = await claim(proposed.requestId, deviceToken);
      expect(claimed.statusCode, claimed.body).toBe(200);
      expect(claimed.json()).toEqual({
        reissued: true,
        examId: fixture.examId,
      });
      const newSessionCookie = cookieFrom(claimed, "admission-session");
      const sessions = await sessionRows(fixture.examId);
      expect(sessions).toHaveLength(2);
      const replacement = sessions.find(
        (entry) => entry.id !== fixture.sessionId,
      )!;
      // D1 federated origin: the replacement copies the ORIGINAL launch
      // grant, has no credential, and binds the in-progress attempt.
      expect(replacement.launchGrantId).toBe(fixture.launchGrantId);
      expect(replacement.createdByCredentialId).toBeNull();
      expect(replacement.rosterEntryId).toBeNull();
      expect(replacement.candidateProfileId).toBe(fixture.profileId);
      expect(replacement.boundAttemptId).toBe(attemptId);
      expect(replacement.revokedAt).toBeNull();

      const consumedRow = (await recoveryRows(fixture.examId)).find(
        (entry) => entry.id === proposed.requestId,
      )!;
      expect(consumedRow.consumedAt).not.toBeNull();
      expect(consumedRow.newSessionId).toBe(replacement.id);

      // The delivered session authenticates the federated candidate.
      const me = await ctx.app.inject({
        method: "GET",
        url: "/api/auth/me",
        cookies: { "admission-session": newSessionCookie },
      });
      expect(me.statusCode, me.body).toBe(200);
      expect(me.json().id).toBe(fixture.profileId);

      // One-time: a second claim is refused and mints no third session.
      const second = await claim(proposed.requestId, deviceToken);
      expect(second.statusCode, second.body).toBe(409);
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
          proposed.requestId,
      );
      expect(claimAudits).toHaveLength(1);
      expect(claimAudits[0]!.actorId).toBe(`candidate:${fixture.profileId}`);
      expect(claimAudits[0]!.metadata).toMatchObject({
        credentialKind: "federated",
        newSessionId: replacement.id,
      });
      expect(JSON.stringify(claimAudits[0]!.metadata)).not.toContain(code);
    },
  );

  it(
    "expires the handoff code after five minutes: initiation is same-shape and writes nothing",
    { timeout: 30_000 },
    async () => {
      const fixture = await prepareFederatedSession();
      const propose = await proposeHandoff(fixture.examId, fixture);
      expect(propose.statusCode, propose.body).toBe(201);
      const { requestId, handoffCode } = propose.json() as {
        requestId: string;
        handoffCode: string;
      };

      ctx.setNow(new Date(FIXED_NOW.getTime() + HANDOFF_TTL_MS + MINUTE_MS));
      const initiate = await initiateHandoff(fixture.examId, handoffCode);
      expect(initiate.statusCode, initiate.body).toBe(200);
      // Same anti-enumeration shape as an unknown code: a fresh locator, no
      // binding of the expired proposal.
      expect(Object.keys(initiate.json()).sort()).toEqual([
        "expiresAt",
        "requestId",
      ]);
      const rows = await recoveryRows(fixture.examId);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.id).toBe(requestId);
      expect(rows[0]!.deviceTokenDigest).toBeNull();
    },
  );

  it(
    "refuses the proposer from confirming their own proposal (403); the reviewer comes from the context",
    { timeout: 30_000 },
    async () => {
      const fixture = await prepareFederatedSession();
      const propose = await proposeHandoff(fixture.examId, fixture);
      expect(propose.statusCode, propose.body).toBe(201);
      const { requestId } = propose.json() as { requestId: string };

      const selfConfirm = await confirmHandoff(
        requestId,
        fixture.examId,
        adminCookies,
      );
      expect(selfConfirm.statusCode, selfConfirm.body).toBe(403);
      expect(
        (await recoveryRows(fixture.examId)).find(
          (entry) => entry.id === requestId,
        )!.approvedAt,
      ).toBeNull();

      const confirm = await confirmHandoff(requestId, fixture.examId);
      expect(confirm.statusCode, confirm.body).toBe(200);
      const row = (await recoveryRows(fixture.examId)).find(
        (entry) => entry.id === requestId,
      )!;
      expect(row.approvedAt).not.toBeNull();
      expect(row.approvedBy).not.toBe(ctx.admin.id);
    },
  );

  it(
    "re-checks the kill switch at confirm: disabled issuer or revoked binding is a 409 that revokes nothing",
    { timeout: 30_000 },
    async () => {
      // Disabled issuer.
      const disabledFixture = await prepareFederatedSession();
      const disabledPropose = await proposeHandoff(
        disabledFixture.examId,
        disabledFixture,
      );
      expect(disabledPropose.statusCode, disabledPropose.body).toBe(201);
      const disabledRequestId = (
        disabledPropose.json() as { requestId: string }
      ).requestId;
      await disableIssuer(disabledFixture.issuerId);

      const disabledConfirm = await confirmHandoff(
        disabledRequestId,
        disabledFixture.examId,
      );
      expect(disabledConfirm.statusCode, disabledConfirm.body).toBe(409);
      expect(disabledConfirm.json().error.code).toBe("RESOURCE_CONFLICT");
      expect(
        (await recoveryRows(disabledFixture.examId)).find(
          (entry) => entry.id === disabledRequestId,
        )!.approvedAt,
      ).toBeNull();
      expect(
        (await sessionRows(disabledFixture.examId)).find(
          (entry) => entry.id === disabledFixture.sessionId,
        )!.revokedAt,
      ).toBeNull();

      // Revoked identity binding.
      const revokedFixture = await prepareFederatedSession();
      const revokedPropose = await proposeHandoff(
        revokedFixture.examId,
        revokedFixture,
      );
      expect(revokedPropose.statusCode, revokedPropose.body).toBe(201);
      const revokedRequestId = (revokedPropose.json() as { requestId: string })
        .requestId;
      await revokeIdentityBinding(revokedFixture.bindingId);

      const revokedConfirm = await confirmHandoff(
        revokedRequestId,
        revokedFixture.examId,
      );
      expect(revokedConfirm.statusCode, revokedConfirm.body).toBe(409);
      expect(
        (await recoveryRows(revokedFixture.examId)).find(
          (entry) => entry.id === revokedRequestId,
        )!.approvedAt,
      ).toBeNull();
      expect(
        (await sessionRows(revokedFixture.examId)).find(
          (entry) => entry.id === revokedFixture.sessionId,
        )!.revokedAt,
      ).toBeNull();
    },
  );

  it(
    "re-checks changed circumstances at claim (Acceptance 23): disabled issuer, revoked binding, enabled roster flag each 409",
    { timeout: 60_000 },
    async () => {
      // Disabled issuer AFTER approval.
      const issuerFixture = await prepareFederatedSession();
      const issuerPropose = await proposeHandoff(
        issuerFixture.examId,
        issuerFixture,
      );
      expect(issuerPropose.statusCode, issuerPropose.body).toBe(201);
      const issuerProposal = issuerPropose.json() as {
        requestId: string;
        handoffCode: string;
      };
      const issuerInitiate = await initiateHandoff(
        issuerFixture.examId,
        issuerProposal.handoffCode,
      );
      expect(issuerInitiate.statusCode, issuerInitiate.body).toBe(200);
      const issuerConfirm = await confirmHandoff(
        issuerProposal.requestId,
        issuerFixture.examId,
      );
      expect(issuerConfirm.statusCode, issuerConfirm.body).toBe(200);
      await disableIssuer(issuerFixture.issuerId);

      const issuerClaim = await claim(
        issuerProposal.requestId,
        cookieFrom(issuerInitiate, "recovery-device"),
      );
      expect(issuerClaim.statusCode, issuerClaim.body).toBe(409);
      expect(issuerClaim.json().error.code).toBe("RESOURCE_CONFLICT");
      expect(await sessionRows(issuerFixture.examId)).toHaveLength(1);
      expect(
        (await recoveryRows(issuerFixture.examId)).find(
          (entry) => entry.id === issuerProposal.requestId,
        )!.consumedAt,
      ).toBeNull();

      // Revoked identity binding AFTER approval.
      const bindingFixture = await prepareFederatedSession();
      const bindingPropose = await proposeHandoff(
        bindingFixture.examId,
        bindingFixture,
      );
      expect(bindingPropose.statusCode, bindingPropose.body).toBe(201);
      const bindingProposal = bindingPropose.json() as {
        requestId: string;
        handoffCode: string;
      };
      const bindingInitiate = await initiateHandoff(
        bindingFixture.examId,
        bindingProposal.handoffCode,
      );
      expect(bindingInitiate.statusCode, bindingInitiate.body).toBe(200);
      const bindingConfirm = await confirmHandoff(
        bindingProposal.requestId,
        bindingFixture.examId,
      );
      expect(bindingConfirm.statusCode, bindingConfirm.body).toBe(200);
      await revokeIdentityBinding(bindingFixture.bindingId);

      const bindingClaim = await claim(
        bindingProposal.requestId,
        cookieFrom(bindingInitiate, "recovery-device"),
      );
      expect(bindingClaim.statusCode, bindingClaim.body).toBe(409);
      expect(await sessionRows(bindingFixture.examId)).toHaveLength(1);

      // requireRosterAdmission enabled AFTER approval (Acceptance 15).
      const flagFixture = await prepareFederatedSession();
      const flagPropose = await proposeHandoff(flagFixture.examId, flagFixture);
      expect(flagPropose.statusCode, flagPropose.body).toBe(201);
      const flagProposal = flagPropose.json() as {
        requestId: string;
        handoffCode: string;
      };
      const flagInitiate = await initiateHandoff(
        flagFixture.examId,
        flagProposal.handoffCode,
      );
      expect(flagInitiate.statusCode, flagInitiate.body).toBe(200);
      const flagConfirm = await confirmHandoff(
        flagProposal.requestId,
        flagFixture.examId,
      );
      expect(flagConfirm.statusCode, flagConfirm.body).toBe(200);
      await ctx.db.execute(
        sql`update exams set control_flags = jsonb_set(control_flags, '{requireRosterAdmission}', 'true'::jsonb), updated_at = now() where id = ${flagFixture.examId}`,
      );

      const flagClaim = await claim(
        flagProposal.requestId,
        cookieFrom(flagInitiate, "recovery-device"),
      );
      expect(flagClaim.statusCode, flagClaim.body).toBe(409);
      expect(await sessionRows(flagFixture.examId)).toHaveLength(1);
      expect(
        (await recoveryRows(flagFixture.examId)).find(
          (entry) => entry.id === flagProposal.requestId,
        )!.consumedAt,
      ).toBeNull();

      // Exam canceled AFTER approval (Acceptance 23) — the federated claim
      // re-judges the exam state under its own exam-row lock.
      const canceledFixture = await prepareFederatedSession();
      const canceledPropose = await proposeHandoff(
        canceledFixture.examId,
        canceledFixture,
      );
      expect(canceledPropose.statusCode, canceledPropose.body).toBe(201);
      const canceledProposal = canceledPropose.json() as {
        requestId: string;
        handoffCode: string;
      };
      const canceledInitiate = await initiateHandoff(
        canceledFixture.examId,
        canceledProposal.handoffCode,
      );
      expect(canceledInitiate.statusCode, canceledInitiate.body).toBe(200);
      const canceledConfirm = await confirmHandoff(
        canceledProposal.requestId,
        canceledFixture.examId,
      );
      expect(canceledConfirm.statusCode, canceledConfirm.body).toBe(200);
      await ctx.db
        .update(schema.exams)
        .set({ status: "canceled" })
        .where(eq(schema.exams.id, canceledFixture.examId));

      const canceledClaim = await claim(
        canceledProposal.requestId,
        cookieFrom(canceledInitiate, "recovery-device"),
      );
      expect(canceledClaim.statusCode, canceledClaim.body).toBe(409);
      expect(canceledClaim.json().error.code).toBe("RESOURCE_CONFLICT");
      expect(await sessionRows(canceledFixture.examId)).toHaveLength(1);
      expect(
        (await recoveryRows(canceledFixture.examId)).find(
          (entry) => entry.id === canceledProposal.requestId,
        )!.consumedAt,
      ).toBeNull();
    },
  );

  it(
    "re-checks the exam state at confirm: canceled or archived exam is a 409 that revokes nothing",
    { timeout: 30_000 },
    async () => {
      for (const status of ["canceled", "archived"] as const) {
        const fixture = await prepareFederatedSession();
        const propose = await proposeHandoff(fixture.examId, fixture);
        expect(propose.statusCode, propose.body).toBe(201);
        const { requestId } = propose.json() as { requestId: string };

        await ctx.db
          .update(schema.exams)
          .set({ status })
          .where(eq(schema.exams.id, fixture.examId));

        const response = await confirmHandoff(requestId, fixture.examId);
        expect(response.statusCode, `${status}: ${response.body}`).toBe(409);
        expect(response.json().error.code).toBe("RESOURCE_CONFLICT");
        expect(
          (await recoveryRows(fixture.examId)).find(
            (entry) => entry.id === requestId,
          )!.approvedAt,
        ).toBeNull();
        expect(
          (await sessionRows(fixture.examId)).find(
            (entry) => entry.id === fixture.sessionId,
          )!.revokedAt,
        ).toBeNull();
      }
    },
  );

  it(
    "keeps the D2.7/D7.1 family fence: propose refuses non-federated sessions, approve refuses handoff rows, confirm refuses device-initiated rows",
    { timeout: 60_000 },
    async () => {
      // Propose over a credential-origin session is the generic not-found and
      // writes no row: the handoff channel is federated-only, so a proposer
      // can never construct a row that the D2.7 approve arm would accept.
      const provisionalFixture = await redeemProvisionalTicket();
      const misplaced = await ctx.app.inject({
        method: "POST",
        url: `/api/exams/${provisionalFixture.examId}/admission-sessions/recovery-handoffs`,
        payload: {
          candidateProfileId: provisionalFixture.candidateProfileId,
          sessionId: provisionalFixture.sessionId,
          verificationBasis: PROPOSE_BASIS,
        },
        ...adminCookies(),
      });
      expect(misplaced.statusCode, misplaced.body).toBe(404);
      expect(await recoveryRows(provisionalFixture.examId)).toHaveLength(0);

      // The mirror fence on /approve: a federated handoff row (requested_by
      // set) is confirmed on /confirm by a DIFFERENT account — approving it
      // here, even by the proposer, is a 409 that revokes nothing.
      const federatedFixture = await prepareFederatedSession();
      const propose = await proposeHandoff(
        federatedFixture.examId,
        federatedFixture,
      );
      expect(propose.statusCode, propose.body).toBe(201);
      const handoffRequestId = (propose.json() as { requestId: string })
        .requestId;
      const misplacedApprove = await approve(
        handoffRequestId,
        federatedFixture.examId,
        { verificationBasis: CONFIRM_BASIS },
      );
      expect(misplacedApprove.statusCode, misplacedApprove.body).toBe(409);
      expect(misplacedApprove.json().error.code).toBe("RESOURCE_CONFLICT");
      expect(
        (await recoveryRows(federatedFixture.examId)).find(
          (entry) => entry.id === handoffRequestId,
        )!.approvedAt,
      ).toBeNull();
      expect(
        (await sessionRows(federatedFixture.examId)).find(
          (entry) => entry.id === federatedFixture.sessionId,
        )!.revokedAt,
      ).toBeNull();

      // And /confirm refuses a device-initiated D2.7 row (requested_by NULL):
      // the handoff confirm is not a second approval path for the ticket
      // channel.
      const d27Fixture = await redeemProvisionalTicket();
      const { requestId: d27RequestId } =
        await insertProvisionalRequest(d27Fixture);
      const confirmOnD27 = await confirmHandoff(
        d27RequestId,
        d27Fixture.examId,
        adminCookies,
      );
      expect(confirmOnD27.statusCode, confirmOnD27.body).toBe(404);
      expect(
        (await recoveryRows(d27Fixture.examId)).find(
          (entry) => entry.id === d27RequestId,
        )!.approvedAt,
      ).toBeNull();
    },
  );
});
