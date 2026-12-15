import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { hashToken } from "@exam/auth/tokens";
import { schema } from "@exam/db/schema/pg";
import { createAdmissionCredentialRepo } from "@exam/db/repository/admissionCredentialRepo";
import { createAdmissionSessionRepo } from "@exam/db/repository/admissionSessionRepo";
import { createExternalIssuerRepo } from "@exam/db/repository/externalIssuerRepo";
import { createExternalExamBindingRepo } from "@exam/db/repository/externalExamBindingRepo";
import { resetRuntimeConfigForTest } from "../../config/runtimeConfig.js";
import { resetResolvedProductConfigurationForTest } from "../../product/compositionRoot.js";
import type { TestContext } from "../testHelpers.js";
import { buildTestApp } from "../testHelpers.js";
import admissionRosterRoutes from "../admissionRoster.js";
import admissionRedemptionRoutes from "../admissionRedemption.js";
import examRoutes from "../exam.js";

/**
 * ADR-031 D2.5 (#645, C3.2d): enabling roster admission on an already
 * published/open paper is a CLEARANCE command. Once `requireRosterAdmission`
 * flips true, anonymous (provisional) entry must be impossible — neither a
 * new redemption nor a reissue from an old ticket may continue — and the
 * federated entry must be impossible too — so the flag may only be set when
 * the exam has no outstanding anonymous-admission state:
 *
 *   - no still-redeemable provisional ticket;
 *   - no still-active provisional session (SI7: revoked or naturally ended
 *     sessions do not count);
 *   - no in_progress/disrupted attempt owned by a non-account profile;
 *   - no approved-unclaimed-unexpired provisional recovery request;
 *   - no ACTIVE federated exam binding (D2.5 :646-647 — a live issuer
 *     mapping would keep admitting external candidates after the flip).
 *
 * A revoked session that still carries a live attempt DOES block (the attempt
 * rule is independent of the session rule). Roster-shaped and account-shaped
 * rows never block — the clearance is about anonymous admission only.
 *
 * Blocking cases are RED on the as-built command (it only checks status and
 * the frozen attachment snapshot); non-blocking cases are the regression
 * guards that keep the rule from over-blocking.
 */

const ORIGINAL_PRESET = process.env.PRODUCT_PRESET;
const ORIGINAL_APPEND = process.env.PRODUCT_CAPABILITIES_APPEND;

let ctx: TestContext;
let courseId: string;

function useAdmissionCeiling(): void {
  process.env.PRODUCT_CAPABILITIES_APPEND =
    "admission.roster,attempt.single_device,admission.provisional";
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
}

function tenantCtx(): { organizationId: string } {
  return { organizationId: ctx.org.id };
}

function adminCookies() {
  return { cookies: { "auth-token": ctx.adminToken } };
}

function digest(): string {
  return randomUUID().replace(/-/g, "").repeat(2);
}

async function seedExam(
  overrides: {
    status?: string;
    requireRosterAdmission?: boolean;
    openAt?: Date;
  } = {},
): Promise<string> {
  const now = new Date();
  const id = randomUUID();
  await ctx.db.insert(schema.exams).values({
    id,
    organizationId: ctx.org.id,
    title: `Clearance Exam ${id.slice(0, 4)}`,
    description: "",
    courseId,
    status: overrides.status ?? "published",
    timingMode: "timed_window",
    durationMinutes: 60,
    openAt: overrides.openAt ?? new Date(now.getTime() - 60_000),
    closeAt: new Date(now.getTime() + 86_400_000),
    passingScore: 0,
    totalScore: 100,
    questionSelectionMode: "manual",
    questionIds: [],
    questionSnapshot: [],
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
    createdAt: now,
    updatedAt: now,
  } as never);
  return id;
}

async function createProfile(
  source: "account" | "roster" | "provisional",
  userId: string | null = null,
): Promise<string> {
  const id = randomUUID();
  const now = new Date();
  await ctx.db.insert(schema.candidateProfiles).values({
    id,
    organizationId: ctx.org.id,
    userId,
    fields: {},
    source,
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

async function createCredential(
  examId: string,
  input: {
    rosterEntryId?: string | null;
    issuedAt?: Date;
    expiresAt?: Date;
    consumedAt?: Date;
    revokedAt?: Date;
  } = {},
): Promise<string> {
  const now = new Date();
  const issuedAt = input.issuedAt ?? now;
  const { row } = await createAdmissionCredentialRepo(ctx.db).issue(
    tenantCtx(),
    {
      examId,
      rosterEntryId: input.rosterEntryId ?? null,
      tokenDigest: digest(),
      issuedAt,
      expiresAt: input.expiresAt ?? new Date(now.getTime() + 3_600_000),
      issuedBy: ctx.admin.id,
      operationId: `op-${randomUUID()}`,
    },
  );
  if (input.consumedAt || input.revokedAt) {
    await ctx.db
      .update(schema.admissionCredentials)
      .set({
        ...(input.consumedAt ? { consumedAt: input.consumedAt } : {}),
        ...(input.revokedAt ? { revokedAt: input.revokedAt } : {}),
      })
      .where(eq(schema.admissionCredentials.id, row.id));
  }
  return row.id;
}

async function createSession(input: {
  examId: string;
  rosterEntryId?: string | null;
  candidateProfileId: string;
  createdByCredentialId: string;
  issuedAt?: Date;
  expiresAt?: Date;
  revokedAt?: Date;
}): Promise<string> {
  const now = new Date();
  const issuedAt = input.issuedAt ?? now;
  const session = await createAdmissionSessionRepo(ctx.db).create(tenantCtx(), {
    examId: input.examId,
    rosterEntryId: input.rosterEntryId ?? null,
    candidateProfileId: input.candidateProfileId,
    tokenDigest: digest(),
    issuedAt,
    expiresAt: input.expiresAt ?? new Date(now.getTime() + 3_600_000),
    createdByCredentialId: input.createdByCredentialId,
  });
  if (input.revokedAt) {
    await ctx.db
      .update(schema.admissionSessions)
      .set({ revokedAt: input.revokedAt })
      .where(eq(schema.admissionSessions.id, session.id));
  }
  return session.id;
}

async function createAttempt(
  examId: string,
  candidateProfileId: string,
  status: "in_progress" | "disrupted" | "submitted",
): Promise<string> {
  const now = new Date();
  const enrollmentId = randomUUID();
  await ctx.db.insert(schema.examEnrollments).values({
    id: enrollmentId,
    organizationId: ctx.org.id,
    examId,
    candidateId: candidateProfileId,
    status: "started",
    attemptCount: 0,
    createdAt: now,
    updatedAt: now,
  });
  const attemptId = randomUUID();
  await ctx.db.insert(schema.examAttempts).values({
    id: attemptId,
    organizationId: ctx.org.id,
    examId,
    enrollmentId,
    candidateId: candidateProfileId,
    attemptNo: 1,
    status: status === "disrupted" ? "in_progress" : status,
    questionSnapshot: [],
    answers: [],
    startedAt: now,
    deadlineAt: new Date(now.getTime() + 3_600_000),
    lastActivityAt: now,
    createdAt: now,
    updatedAt: now,
  });
  if (status === "disrupted") {
    const interruptionId = randomUUID();
    await ctx.db.insert(schema.attemptInterruptions).values({
      id: interruptionId,
      organizationId: ctx.org.id,
      attemptId,
      createdAt: now,
    });
    await ctx.db
      .update(schema.examAttempts)
      .set({
        status: "disrupted",
        currentInterruptionId: interruptionId,
        interruptedAt: now,
        updatedAt: now,
      })
      .where(eq(schema.examAttempts.id, attemptId));
  }
  return attemptId;
}

async function createApprovedRecoveryRequest(input: {
  examId: string;
  candidateProfileId: string;
  previousSessionId: string;
  expiresAt?: Date;
}): Promise<string> {
  const now = new Date();
  const id = randomUUID();
  await ctx.db.insert(schema.admissionSessionRecoveryRequests).values({
    id,
    organizationId: ctx.org.id,
    examId: input.examId,
    rosterEntryId: null,
    candidateProfileId: input.candidateProfileId,
    previousSessionId: input.previousSessionId,
    deviceTokenDigest: digest(),
    expiresAt: input.expiresAt ?? new Date(now.getTime() + 3_600_000),
    approvedAt: now,
    approvedBy: ctx.admin.id,
    consumedAt: null,
    newSessionId: null,
    verificationBasis: "provisional clearance fixture",
    createdAt: now,
    updatedAt: now,
  } as never);
  return id;
}

const BINDING_KEY_PAIR = generateKeyPairSync("rsa", { modulusLength: 2048 });
const BINDING_PUBLIC_PEM = BINDING_KEY_PAIR.publicKey.export({
  type: "spki",
  format: "pem",
}) as string;

/** Seeds one enabled issuer with an ACTIVE exam binding on `examId` (D5.2). */
async function seedFederatedExamBinding(
  examId: string,
): Promise<{ issuerId: string; bindingId: string }> {
  const issuerKey = `upstream-${randomUUID().slice(0, 12)}`;
  const issuer = await createExternalIssuerRepo(ctx.db).create(tenantCtx(), {
    issuerKey,
    displayName: `Upstream ${issuerKey.slice(-4)}`,
    algorithm: "RS256",
    publicKey: BINDING_PUBLIC_PEM,
    keyFingerprint: hashToken(BINDING_PUBLIC_PEM),
  });
  const binding = await createExternalExamBindingRepo(ctx.db).create(
    tenantCtx(),
    {
      issuerId: issuer.id,
      externalExamKey: `key-${randomUUID().slice(0, 8)}`,
      examId,
      allowJitEnrollment: false,
      createdBy: ctx.admin.id,
    },
  );
  return { issuerId: issuer.id, bindingId: binding.id };
}

async function enable(examId: string) {
  return ctx.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/roster-admission/enable`,
    ...adminCookies(),
  });
}

async function expectEnabled(examId: string): Promise<void> {
  const exam = await ctx.db
    .select()
    .from(schema.exams)
    .where(eq(schema.exams.id, examId));
  expect(exam[0]!.controlFlags.requireRosterAdmission).toBe(true);
}

async function expectBlocked(examId: string): Promise<void> {
  const res = await enable(examId);
  expect(res.statusCode, res.body).toBe(409);
  expect(res.json().error.code).toBe("RESOURCE_CONFLICT");
  const exam = await ctx.db
    .select()
    .from(schema.exams)
    .where(eq(schema.exams.id, examId));
  expect(exam[0]!.controlFlags.requireRosterAdmission).toBe(false);
}

beforeAll(async () => {
  useAdmissionCeiling();
  // buildTestApp registers the clearance port itself (test assembly mirror
  // of the apiSurface order) — no hand registration here.
  ctx = await buildTestApp(async (fastify) => {
    await fastify.register(admissionRosterRoutes);
    await fastify.register(admissionRedemptionRoutes);
    await fastify.register(examRoutes);
  });
  courseId = randomUUID();
  await ctx.db.insert(schema.courses).values({
    id: courseId,
    organizationId: ctx.org.id,
    name: "Clearance Course",
    code: `CL-${courseId.slice(0, 4)}`,
    description: "",
    createdAt: new Date(),
    updatedAt: new Date(),
  });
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

describe("roster-admission enable clearance (ADR-031 D2.5)", () => {
  it("blocks while a redeemable provisional ticket exists", async () => {
    const examId = await seedExam();
    await createCredential(examId);
    await expectBlocked(examId);
  });

  it("blocks while an active provisional session exists", async () => {
    const examId = await seedExam();
    const profile = await createProfile("provisional");
    // The ticket is already consumed: only the active session can block.
    const credential = await createCredential(examId, {
      consumedAt: new Date(),
    });
    await createSession({
      examId,
      candidateProfileId: profile,
      createdByCredentialId: credential,
    });
    await expectBlocked(examId);
  });

  it.each(["in_progress", "disrupted"] as const)(
    "blocks while a provisional attempt is %s",
    async (status) => {
      const examId = await seedExam();
      const profile = await createProfile("provisional");
      await createAttempt(examId, profile, status);
      await expectBlocked(examId);
    },
  );

  it("blocks while an approved, unclaimed provisional recovery request exists", async () => {
    const examId = await seedExam();
    const profile = await createProfile("provisional");
    // Neither a redeemable ticket nor an active session is left behind:
    // only the approved-unclaimed request can block.
    const credential = await createCredential(examId, {
      consumedAt: new Date(),
    });
    const session = await createSession({
      examId,
      candidateProfileId: profile,
      createdByCredentialId: credential,
      revokedAt: new Date(),
    });
    await createApprovedRecoveryRequest({
      examId,
      candidateProfileId: profile,
      previousSessionId: session,
    });
    await expectBlocked(examId);
  });

  it("blocks when a revoked session still carries a live attempt", async () => {
    const examId = await seedExam();
    const profile = await createProfile("provisional");
    // Ticket consumed and session revoked: only the live attempt can block.
    const credential = await createCredential(examId, {
      consumedAt: new Date(),
    });
    const attempt = await createAttempt(examId, profile, "in_progress");
    await createSession({
      examId,
      candidateProfileId: profile,
      createdByCredentialId: credential,
      revokedAt: new Date(),
    });
    const bound = await ctx.db
      .select()
      .from(schema.admissionSessions)
      .where(eq(schema.admissionSessions.examId, examId));
    await ctx.db
      .update(schema.admissionSessions)
      .set({ boundAttemptId: attempt })
      .where(eq(schema.admissionSessions.id, bound[0]!.id));
    await expectBlocked(examId);
  });

  it("does not block on consumed/expired/revoked tickets, ended sessions, submitted attempts or roster/account rows", async () => {
    const examId = await seedExam();
    const now = new Date();

    // Fuel for the "must not block" arms.
    await createCredential(examId, { consumedAt: now });
    await createCredential(examId, {
      issuedAt: new Date(now.getTime() - 7_200_000),
      expiresAt: new Date(now.getTime() - 3_600_000),
    });
    await createCredential(examId, { revokedAt: now });

    const expiredProfile = await createProfile("provisional");
    const expiredCredential = await createCredential(examId, {
      consumedAt: now,
    });
    await createSession({
      examId,
      candidateProfileId: expiredProfile,
      createdByCredentialId: expiredCredential,
      issuedAt: new Date(now.getTime() - 7_200_000),
      expiresAt: new Date(now.getTime() - 3_600_000),
    });

    const revokedProfile = await createProfile("provisional");
    const revokedCredential = await createCredential(examId, {
      consumedAt: now,
    });
    const revokedSession = await createSession({
      examId,
      candidateProfileId: revokedProfile,
      createdByCredentialId: revokedCredential,
      revokedAt: now,
    });
    void revokedSession;

    const submittedProfile = await createProfile("provisional");
    await createAttempt(examId, submittedProfile, "submitted");

    // Roster-shaped admission and an ordinary account attempt are outside
    // the anonymous-clearance predicate.
    const rosterEntryId = randomUUID();
    await ctx.db.insert(schema.examRosterEntries).values({
      id: rosterEntryId,
      organizationId: ctx.org.id,
      examId,
      registrationKey: `clearance-${rosterEntryId.slice(0, 8)}`,
      snapshot: { name: "Clearance Roster" },
      status: "registered",
      createdAt: now,
      updatedAt: now,
    });
    const rosterProfile = await createProfile("roster");
    const rosterCredential = await createCredential(examId, {
      rosterEntryId,
    });
    await createSession({
      examId,
      rosterEntryId,
      candidateProfileId: rosterProfile,
      createdByCredentialId: rosterCredential,
    });
    const accountProfile = await createProfile("account", ctx.candidate.id);
    await createAttempt(examId, accountProfile, "in_progress");

    const res = await enable(examId);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({
      examId,
      requireRosterAdmission: true,
    });
    await expectEnabled(examId);
  });

  it("rejects a leftover provisional ticket after enable without minting identity", async () => {
    const examId = await seedExam();

    // Prove the provisional path is live BEFORE the clear (the guard's
    // meaning: the same ticket shape would have admitted someone).
    const issued = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/admission-credentials`,
      payload: {
        kind: "provisional",
        operationId: `op-${randomUUID()}`,
        ttlSeconds: 3_600,
      },
      ...adminCookies(),
    });
    expect(issued.statusCode, issued.body).toBe(201);
    const redeemed = await ctx.app.inject({
      method: "POST",
      url: "/api/admission-sessions/redeem",
      payload: { token: issued.json().token as string },
    });
    expect(redeemed.statusCode, redeemed.body).toBe(200);

    const sessions = await ctx.db
      .select()
      .from(schema.admissionSessions)
      .where(eq(schema.admissionSessions.examId, examId));
    expect(sessions).toHaveLength(1);
    const profilesBefore = await ctx.db
      .select({ id: schema.candidateProfiles.id })
      .from(schema.candidateProfiles)
      .where(
        and(
          eq(schema.candidateProfiles.organizationId, ctx.org.id),
          eq(schema.candidateProfiles.source, "provisional"),
        ),
      );

    // The revoked session no longer blocks the clear.
    const revoked = await ctx.app.inject({
      method: "DELETE",
      url: `/api/exams/${examId}/admission-sessions/${sessions[0]!.id}`,
      ...adminCookies(),
    });
    expect(revoked.statusCode, revoked.body).toBe(200);
    const enabled = await enable(examId);
    expect(enabled.statusCode, enabled.body).toBe(200);
    await expectEnabled(examId);

    // A ticket that appears AFTER enable (e.g. an in-flight issuance on a
    // stale read) cannot redeem into a new identity.
    const rawToken = randomUUID().replace(/-/g, "").repeat(2);
    const leftover = await createAdmissionCredentialRepo(ctx.db).issue(
      tenantCtx(),
      {
        examId,
        rosterEntryId: null,
        tokenDigest: hashToken(rawToken),
        issuedAt: new Date(),
        expiresAt: new Date(Date.now() + 3_600_000),
        issuedBy: ctx.admin.id,
        operationId: `op-${randomUUID()}`,
      },
    );

    const rejected = await ctx.app.inject({
      method: "POST",
      url: "/api/admission-sessions/redeem",
      payload: { token: rawToken },
    });
    expect(rejected.statusCode, rejected.body).toBe(409);
    expect(rejected.json().error.code).toBe("RESOURCE_CONFLICT");

    const sessionsAfter = await ctx.db
      .select()
      .from(schema.admissionSessions)
      .where(eq(schema.admissionSessions.examId, examId));
    expect(sessionsAfter).toHaveLength(1);
    const profilesAfter = await ctx.db
      .select({ id: schema.candidateProfiles.id })
      .from(schema.candidateProfiles)
      .where(
        and(
          eq(schema.candidateProfiles.organizationId, ctx.org.id),
          eq(schema.candidateProfiles.source, "provisional"),
        ),
      );
    expect(profilesAfter).toHaveLength(profilesBefore.length);
    const credential = await ctx.db
      .select()
      .from(schema.admissionCredentials)
      .where(eq(schema.admissionCredentials.id, leftover.row.id));
    expect(credential[0]!.consumedAt).toBeNull();
  });

  it("blocks the unpublish -> draft PATCH -> publish enablement bypass", async () => {
    // The draft PATCH controlFlags merge is the second writer of
    // `requireRosterAdmission`. A published paper with an outstanding
    // provisional session can be unpublished (status draft) and then flipped
    // through the ordinary PATCH; without clearance here that sequence skips
    // the published-enable command entirely.
    const examId = await seedExam({
      openAt: new Date(Date.now() + 3_600_000),
    });
    const profile = await createProfile("provisional");
    const credential = await createCredential(examId, {
      consumedAt: new Date(),
    });
    await createSession({
      examId,
      candidateProfileId: profile,
      createdByCredentialId: credential,
    });

    const unpublished = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/unpublish`,
      ...adminCookies(),
    });
    expect(unpublished.statusCode, unpublished.body).toBe(200);

    const patched = await ctx.app.inject({
      method: "PATCH",
      url: `/api/exams/${examId}`,
      payload: { controlFlags: { requireRosterAdmission: true } },
      ...adminCookies(),
    });
    expect(patched.statusCode, patched.body).toBe(409);
    expect(patched.json().error.code).toBe("RESOURCE_CONFLICT");

    const exam = await ctx.db
      .select()
      .from(schema.exams)
      .where(eq(schema.exams.id, examId));
    expect(exam[0]!.controlFlags.requireRosterAdmission).toBe(false);
  });
});

describe("roster-admission enable clearance — federated exam binding (D2.5 :646-647)", () => {
  it("blocks while an active federated exam binding exists", async () => {
    const examId = await seedExam();
    // No ticket, session, attempt or recovery request exists: ONLY the live
    // issuer mapping can block.
    const { bindingId } = await seedFederatedExamBinding(examId);
    void bindingId;
    await expectBlocked(examId);
  });

  it("blocks the unpublish -> draft PATCH path for an active federated exam binding (same unique clearance)", async () => {
    const examId = await seedExam({
      openAt: new Date(Date.now() + 3_600_000),
    });
    await seedFederatedExamBinding(examId);

    const unpublished = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/unpublish`,
      ...adminCookies(),
    });
    expect(unpublished.statusCode, unpublished.body).toBe(200);

    // The draft PATCH is the other writer of the flag; it must consult the
    // SAME clearance (admissionClearancePort composition seam, D2.5).
    const patched = await ctx.app.inject({
      method: "PATCH",
      url: `/api/exams/${examId}`,
      payload: { controlFlags: { requireRosterAdmission: true } },
      ...adminCookies(),
    });
    expect(patched.statusCode, patched.body).toBe(409);
    expect(patched.json().error.code).toBe("RESOURCE_CONFLICT");

    const exam = await ctx.db
      .select()
      .from(schema.exams)
      .where(eq(schema.exams.id, examId));
    expect(exam[0]!.controlFlags.requireRosterAdmission).toBe(false);
  });

  it("does not block on a revoked federated exam binding", async () => {
    const examId = await seedExam();
    const { bindingId } = await seedFederatedExamBinding(examId);
    await createExternalExamBindingRepo(ctx.db).revokeById(tenantCtx(), {
      examBindingId: bindingId,
      revokedBy: ctx.admin.id,
      now: new Date(),
    });

    const res = await enable(examId);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({
      examId,
      requireRosterAdmission: true,
    });
    await expectEnabled(examId);
  });
});
