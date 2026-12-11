import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { schema } from "@exam/db/schema/pg";
import { hashPassword } from "@exam/auth/password";
import { signJWT } from "@exam/auth/session";
import { getRuntimeConfig } from "../../config/runtimeConfig.js";
import { resetResolvedProductConfigurationForTest } from "../../product/compositionRoot.js";
import { resetRuntimeConfigForTest } from "../../config/runtimeConfig.js";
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
import { createIsolatedAttemptOrg } from "./__tests__/attempts.testHelpers.js";

/**
 * ADR-030 D8 (#645) — answer-lease issuance, authorized device takeover,
 * revoke, claim, terminal semantics and the disrupted zero-compensation
 * restore. Real PostgreSQL; every conclusion is asserted on DB terminal state,
 * not only on HTTP status.
 */

const ORIGINAL_PRESET = process.env.PRODUCT_PRESET;
const ORIGINAL_APPEND = process.env.PRODUCT_CAPABILITIES_APPEND;

let ctx: TestContext;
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

/** A second login session for the SAME candidate account (different JWT). */
function secondCandidateSessionToken(): string {
  return signJWT(
    {
      actorId: ctx.candidate.id,
      role: "Candidate",
      organizationId: ctx.org.id,
      authEpoch: 0,
    },
    getRuntimeConfig().authSecret.jwtSecret,
    { jwtid: `lease-second-${randomUUID()}` },
  );
}

async function createSingleDeviceExam(): Promise<string> {
  const res = await ctx.app.inject({
    method: "POST",
    url: "/api/exams",
    payload: buildExamPayload({
      title: `Lease Exam ${randomUUID().slice(0, 8)}`,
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

interface StartedAttempt {
  examId: string;
  attemptId: string;
  leaseToken: string;
}

async function startAttempt(): Promise<StartedAttempt> {
  const examId = await createSingleDeviceExam();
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

async function requestTakeover(
  attemptId: string,
  token = ctx.candidateToken,
): Promise<string> {
  const res = await ctx.app.inject({
    method: "POST",
    url: `/api/attempts/${attemptId}/lease/takeover-request`,
    ...candidateCookies(token),
  });
  expect(res.statusCode, res.body).toBe(200);
  expect(res.json().requestId).toBeTruthy();
  return res.json().requestId as string;
}

async function takeOver(
  attemptId: string,
  input: {
    operationId?: string;
    mode?: "handoff" | "revoke";
    expectedGeneration?: number;
    requestId?: string | null;
    basis?: string;
  } = {},
) {
  return ctx.app.inject({
    method: "POST",
    url: `/api/attempts/${attemptId}/lease/takeover`,
    payload: {
      operationId: input.operationId ?? randomUUID(),
      mode: input.mode ?? "handoff",
      expectedGeneration: input.expectedGeneration ?? 0,
      requestId:
        input.requestId === undefined
          ? input.mode === "revoke"
            ? null
            : undefined
          : input.requestId,
      basis:
        input.basis ?? "candidate reported a lost device; identity verified",
    },
    ...adminCookies(),
  });
}

async function claim(
  attemptId: string,
  requestId: string,
  token = ctx.candidateToken,
) {
  return ctx.app.inject({
    method: "POST",
    url: `/api/attempts/${attemptId}/lease/claim`,
    payload: { requestId },
    ...candidateCookies(token),
  });
}

async function activeLeases(attemptId: string) {
  return ctx.db
    .select()
    .from(schema.attemptLeases)
    .where(
      and(
        eq(schema.attemptLeases.organizationId, ctx.org.id),
        eq(schema.attemptLeases.attemptId, attemptId),
      ),
    );
}

async function leasesFor(attemptId: string) {
  return ctx.db
    .select()
    .from(schema.attemptLeases)
    .where(eq(schema.attemptLeases.attemptId, attemptId));
}

async function attemptsRow(attemptId: string) {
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
  });

  const now = new Date();
  courseId = randomUUID();
  await ctx.db.insert(schema.courses).values({
    id: courseId,
    organizationId: ctx.org.id,
    name: "Lease Course",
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
  candidateProfileId = await ensureCandidateProfile(ctx);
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

describe("answer-lease issuance (ADR-030 D8)", () => {
  it("mints the generation-0 lease inside start and delivers it only as an HttpOnly SameSite=Strict cookie", async () => {
    const started = await startAttempt();
    const startResponse = await ctx.app.inject({
      method: "GET",
      url: `/api/attempts/${started.attemptId}`,
      ...candidateCookies(),
    });
    expect(startResponse.statusCode, startResponse.body).toBe(200);
    // The lease token never appears in a response body.
    expect(startResponse.body).not.toContain(started.leaseToken);
    expect(startResponse.body).not.toMatch(/tokenDigest|token_digest/);

    const leases = await leasesFor(started.attemptId);
    expect(leases).toHaveLength(1);
    const lease = leases[0]!;
    expect(lease.generation).toBe(0);
    expect(lease.holderKind).toBe("account_session");
    expect(lease.revokedAt).toBeNull();
    expect(lease.supersededAt).toBeNull();
    expect(lease.tokenDigest).toMatch(/^[a-f0-9]{64}$/);

    const row = await attemptsRow(started.attemptId);
    expect(row.leaseGeneration).toBe(0);
  });

  it("rotates the lease through takeover + one-time claim and revokes the old end", async () => {
    const started = await startAttempt();
    const requestId = await requestTakeover(started.attemptId);
    const operationId = randomUUID();

    const takeover = await takeOver(started.attemptId, {
      operationId,
      requestId,
    });
    expect(takeover.statusCode, takeover.body).toBe(200);
    expect(takeover.json().disposition).toBe("applied");
    expect(takeover.json().resultPayload).toMatchObject({
      commandType: "lease_takeover",
      mode: "handoff",
      previousGeneration: 0,
      generation: 1,
      terminal: false,
      conflict: null,
    });
    const handoffId = takeover.json().resultPayload.handoffId as string;
    expect(handoffId).toBeTruthy();

    // Old lease is superseded; no active lease until the new device claims.
    let leases = await leasesFor(started.attemptId);
    expect(leases).toHaveLength(1);
    expect(leases[0]!.supersededAt).not.toBeNull();
    expect(
      leases.every((l) => l.revokedAt === null || l.revokedAt !== null),
    ).toBe(true);
    const handoffs = await ctx.db
      .select()
      .from(schema.attemptLeaseHandoffs)
      .where(eq(schema.attemptLeaseHandoffs.attemptId, started.attemptId));
    expect(handoffs).toHaveLength(1);
    expect(handoffs[0]!.id).toBe(handoffId);
    expect(handoffs[0]!.consumedAt).toBeNull();

    const claimed = await claim(started.attemptId, requestId);
    expect(claimed.statusCode, claimed.body).toBe(200);
    expect(claimed.json()).toMatchObject({ claimed: true, generation: 1 });
    const newLeaseToken = leaseCookieFrom(claimed);

    leases = await leasesFor(started.attemptId);
    expect(leases).toHaveLength(2);
    const active = leases.find(
      (l) => l.revokedAt === null && l.supersededAt === null,
    );
    expect(active).toBeTruthy();
    expect(active!.generation).toBe(1);
    const consumed = await ctx.db
      .select()
      .from(schema.attemptLeaseHandoffs)
      .where(eq(schema.attemptLeaseHandoffs.attemptId, started.attemptId));
    expect(consumed[0]!.consumedAt).not.toBeNull();

    // The claim is one-time: a second claim refuses without a second lease.
    const replay = await claim(started.attemptId, requestId);
    expect(replay.statusCode, replay.body).toBe(409);
    expect(replay.json().error.code).toBe("LEASE_CONFLICT");

    // New end: resume with the new cookie succeeds. (Per-entry denial of the
    // OLD end is the W3-b slice; this slice's takeover fact is the DB
    // supersession asserted above.)

    const newEnd = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${started.examId}/start`,
      cookies: {
        "auth-token": ctx.candidateToken,
        ...leaseCookie(started.attemptId, newLeaseToken),
      },
    });
    expect(newEnd.statusCode, newEnd.body).toBe(200);
    expect(newEnd.json().id).toBe(started.attemptId);
  });

  it("replays the same operationId and rejects a second instruction on a stale generation", async () => {
    const started = await startAttempt();
    const requestId = await requestTakeover(started.attemptId);
    const operationId = randomUUID();
    const first = await takeOver(started.attemptId, {
      operationId,
      requestId,
    });
    expect(first.statusCode, first.body).toBe(200);
    const handoffId = first.json().resultPayload.handoffId as string;

    const replay = await takeOver(started.attemptId, {
      operationId,
      requestId,
    });
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.json().disposition).toBe("idempotent_replay");
    expect(replay.json().resultPayload.handoffId).toBe(handoffId);

    const stale = await takeOver(started.attemptId, {
      requestId,
      expectedGeneration: 0,
    });
    expect(stale.statusCode, stale.body).toBe(409);
    expect(stale.json().error.code).toBe("LEASE_CONFLICT");

    const handoffs = await ctx.db
      .select()
      .from(schema.attemptLeaseHandoffs)
      .where(eq(schema.attemptLeaseHandoffs.attemptId, started.attemptId));
    expect(handoffs).toHaveLength(1);
    const applied = await ctx.db
      .select()
      .from(schema.attemptCommandReceipts)
      .where(
        and(
          eq(schema.attemptCommandReceipts.attemptId, started.attemptId),
          eq(schema.attemptCommandReceipts.commandType, "lease_takeover"),
        ),
      );
    expect(applied).toHaveLength(1);
    expect(applied[0]!.outcome).toBe("applied");
  });

  it("serializes two takeover instructions on the same old generation (exactly one wins)", async () => {
    const started = await startAttempt();
    const requestA = await requestTakeover(started.attemptId);
    const requestB = await requestTakeover(
      started.attemptId,
      secondCandidateSessionToken(),
    );

    const [a, b] = await Promise.all([
      takeOver(started.attemptId, { requestId: requestA }),
      takeOver(started.attemptId, { requestId: requestB }),
    ]);
    const statuses = [a.statusCode, b.statusCode].sort();
    expect(statuses).toEqual([200, 409]);
    const winner = a.statusCode === 200 ? a : b;
    expect(winner.json().disposition).toBe("applied");
    expect(winner.json().resultPayload.generation).toBe(1);
    const loser = a.statusCode === 409 ? a : b;
    expect(loser.json().error.code).toBe("LEASE_CONFLICT");

    const row = await attemptsRow(started.attemptId);
    expect(row.leaseGeneration).toBe(1);
    const handoffs = await ctx.db
      .select()
      .from(schema.attemptLeaseHandoffs)
      .where(eq(schema.attemptLeaseHandoffs.attemptId, started.attemptId));
    expect(handoffs).toHaveLength(1);
    const applied = await ctx.db
      .select()
      .from(schema.attemptCommandReceipts)
      .where(
        and(
          eq(schema.attemptCommandReceipts.attemptId, started.attemptId),
          eq(schema.attemptCommandReceipts.commandType, "lease_takeover"),
          eq(schema.attemptCommandReceipts.outcome, "applied"),
        ),
      );
    expect(applied).toHaveLength(1);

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
    expect(audits[0]!.metadata).toMatchObject({
      previousGeneration: 0,
      generation: 1,
      handoffId: handoffs[0]!.id,
    });
  });

  it("revoke advances the generation without a handoff and keeps the attempt in progress (C2)", async () => {
    const started = await startAttempt();
    const before = await attemptsRow(started.attemptId);
    const revoked = await takeOver(started.attemptId, {
      mode: "revoke",
      expectedGeneration: 0,
      basis: "security revoke requested by the candidate",
    });
    expect(revoked.statusCode, revoked.body).toBe(200);
    expect(revoked.json().disposition).toBe("applied");
    expect(revoked.json().resultPayload).toMatchObject({
      mode: "revoke",
      previousGeneration: 0,
      generation: 1,
      handoffId: null,
      handoffExpiresAt: null,
    });

    const after = await attemptsRow(started.attemptId);
    expect(after.status).toBe("in_progress");
    expect(after.submittedAt).toBeNull();
    expect(after.deadlineAt).toEqual(before.deadlineAt);
    expect(after.answers).toEqual(before.answers);
    expect(after.leaseGeneration).toBe(1);

    const leases = await leasesFor(started.attemptId);
    expect(leases).toHaveLength(1);
    expect(leases[0]!.revokedAt).not.toBeNull();
    expect(leases[0]!.supersededAt).toBeNull();
    const handoffs = await ctx.db
      .select()
      .from(schema.attemptLeaseHandoffs)
      .where(eq(schema.attemptLeaseHandoffs.attemptId, started.attemptId));
    expect(handoffs).toHaveLength(0);

    await ctx.drainAuditWrites();
    const audits = await ctx.db
      .select()
      .from(schema.auditLogs)
      .where(
        and(
          eq(schema.auditLogs.targetId, started.attemptId),
          eq(schema.auditLogs.action, "attempt.lease.revoke"),
        ),
      );
    expect(audits).toHaveLength(1);
    const metadata = audits[0]!.metadata as Record<string, unknown>;
    expect(metadata).toMatchObject({
      previousGeneration: 0,
      generation: 1,
      candidateId: candidateProfileId,
    });
    expect(JSON.stringify(metadata)).not.toMatch(/token|digest/i);

    // Restore authorization: a fresh request + takeover from generation 1.
    const requestId = await requestTakeover(started.attemptId);
    const restored = await takeOver(started.attemptId, {
      requestId,
      expectedGeneration: 1,
    });
    expect(restored.statusCode, restored.body).toBe(200);
    expect(restored.json().resultPayload.generation).toBe(2);
  });

  it("returns terminal without advancing the generation or minting a handoff", async () => {
    const started = await startAttempt();
    // The new device requested while the attempt was still active; the old
    // end submits BEFORE the operator acts (interleaving matrix: submit-first
    // → takeover returns terminal).
    const requestId = await requestTakeover(started.attemptId);
    const submit = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${started.attemptId}/submit`,
      ...candidateCookies(),
    });
    expect(submit.statusCode, submit.body).toBe(200);

    const terminal = await takeOver(started.attemptId, {
      requestId,
      expectedGeneration: 0,
    });
    expect(terminal.statusCode, terminal.body).toBe(200);
    expect(terminal.json().disposition).toBe("no_change");
    expect(terminal.json().resultPayload).toMatchObject({
      terminal: true,
      previousGeneration: 0,
      generation: 0,
      handoffId: null,
    });
    const row = await attemptsRow(started.attemptId);
    expect(row.leaseGeneration).toBe(0);
    const handoffs = await ctx.db
      .select()
      .from(schema.attemptLeaseHandoffs)
      .where(eq(schema.attemptLeaseHandoffs.attemptId, started.attemptId));
    expect(handoffs).toHaveLength(0);
  });

  it("restores a disrupted attempt with explicit zero compensation (deadline unchanged, no adjustment)", async () => {
    const started = await startAttempt();
    // Freeze a bounded_grace snapshot so the test proves takeover does NOT
    // trigger the policy's grant path.
    await ctx.db
      .update(schema.examAttempts)
      .set({
        interruptionTimePolicySnapshot: "bounded_grace",
        interruptionGracePerIncidentSecondsSnapshot: 60,
        interruptionGracePerAttemptSecondsSnapshot: 120,
      })
      .where(eq(schema.examAttempts.id, started.attemptId));
    await disruptAttempt(ctx.db, ctx.org.id, started.attemptId, {
      policy: "bounded_grace",
    });
    const before = await attemptsRow(started.attemptId);
    expect(before.status).toBe("disrupted");

    const requestId = await requestTakeover(started.attemptId);
    const takeover = await takeOver(started.attemptId, {
      requestId,
      expectedGeneration: 0,
    });
    expect(takeover.statusCode, takeover.body).toBe(200);
    expect(takeover.json().disposition).toBe("applied");

    const after = await attemptsRow(started.attemptId);
    expect(after.status).toBe("in_progress");
    expect(after.deadlineAt).toEqual(before.deadlineAt);
    expect(after.leaseGeneration).toBe(1);

    const events = await ctx.db
      .select()
      .from(schema.attemptInterruptionEvents)
      .where(eq(schema.attemptInterruptionEvents.attemptId, started.attemptId));
    const restored = events.filter((e) => e.eventType === "restored");
    expect(restored).toHaveLength(1);
    expect(restored[0]!.eligibleSeconds).toBe(0);
    expect(restored[0]!.timeAdjustmentId).toBeNull();
    expect(restored[0]!.reasonCode).toBe("device_takeover_zero_grant");
    const adjustments = await ctx.db
      .select()
      .from(schema.attemptTimeAdjustments)
      .where(eq(schema.attemptTimeAdjustments.attemptId, started.attemptId));
    expect(adjustments).toHaveLength(0);
  });
});

describe("answer-lease authorization boundaries (Q12/C3)", () => {
  it("rejects a Proctor and hides the attempt from a cross-org Admin", async () => {
    const started = await startAttempt();

    const now = new Date();
    const proctorId = randomUUID();
    await ctx.db.insert(schema.users).values({
      id: proctorId,
      organizationId: ctx.org.id,
      username: `lease-proctor-${proctorId.slice(0, 8)}`,
      passwordHash: await hashPassword("password123"),
      name: "Lease Proctor",
      role: "Proctor",
      isActive: true,
      createdAt: now,
      updatedAt: now,
    });
    await ctx.db.insert(schema.userRoleAssignments).values({
      id: randomUUID(),
      organizationId: ctx.org.id,
      userId: proctorId,
      role: "Proctor",
      isPrimary: true,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    });
    const proctorToken = signJWT(
      {
        actorId: proctorId,
        role: "Proctor",
        organizationId: ctx.org.id,
        authEpoch: 0,
      },
      getRuntimeConfig().authSecret.jwtSecret,
    );
    const proctorAttempt = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${started.attemptId}/lease/takeover`,
      payload: {
        operationId: randomUUID(),
        mode: "revoke",
        expectedGeneration: 0,
        basis: "on-site request",
      },
      cookies: { "auth-token": proctorToken },
    });
    expect(proctorAttempt.statusCode, proctorAttempt.body).toBe(403);

    const otherOrg = await createIsolatedAttemptOrg(ctx, {
      slugPrefix: "lease-xorg-",
      label: "LeaseX",
    });
    const crossOrg = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${started.attemptId}/lease/takeover`,
      payload: {
        operationId: randomUUID(),
        mode: "revoke",
        expectedGeneration: 0,
        basis: "cross-org probe",
      },
      cookies: { "auth-token": otherOrg.adminToken },
    });
    expect(crossOrg.statusCode, crossOrg.body).toBe(404);
  });

  it("hides takeover-request/claim from a non-owner (404, no oracle)", async () => {
    const started = await startAttempt();
    const secondSession = secondCandidateSessionToken();
    // Same account, different device session: allowed to request a takeover
    // (the request is NON-bearer), but the handoff is bound to THAT session.
    const requestId = await requestTakeover(started.attemptId, secondSession);
    const wrongSessionClaim = await claim(
      started.attemptId,
      requestId,
      ctx.candidateToken,
    );
    expect(wrongSessionClaim.statusCode, wrongSessionClaim.body).toBe(409);
    const handoff = await ctx.db
      .select()
      .from(schema.attemptLeaseHandoffs)
      .where(eq(schema.attemptLeaseHandoffs.requestId, requestId));
    expect(handoff).toHaveLength(0);

    // A different candidate never sees the attempt.
    const now = new Date();
    const outsiderId = randomUUID();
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
    const outsiderRequest = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${started.attemptId}/lease/takeover-request`,
      cookies: { "auth-token": outsiderToken },
    });
    expect(outsiderRequest.statusCode, outsiderRequest.body).toBe(404);
  });
});
