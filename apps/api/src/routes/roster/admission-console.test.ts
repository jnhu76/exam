import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import type { LightMyRequestResponse } from "fastify";
import { Permission } from "@exam/authz";
import type { RequestContext } from "@exam/domain";
import { schema } from "@exam/db/schema/pg";
import { createAdmissionCredentialRepo } from "@exam/db/repository/admissionCredentialRepo";
import { createAdmissionSessionRepo } from "@exam/db/repository/admissionSessionRepo";
import { createCandidateRepo } from "@exam/db/repository/candidateRepo";
import { createExamRosterRepo } from "@exam/db/repository/examRosterRepo";
import { resetRuntimeConfigForTest } from "../../config/runtimeConfig.js";
import { resetResolvedProductConfigurationForTest } from "../../product/compositionRoot.js";
import { ROUTE_PERMISSION_REGISTRY } from "../../authz/routeRegistry.js";
import type { TestContext } from "../testHelpers.js";
import { buildTestApp } from "../testHelpers.js";
import authRoutes from "../auth.js";
import admissionRosterRoutes from "../admissionRoster.js";
import admissionRedemptionRoutes from "../admissionRedemption.js";
import admissionRecoveryRoutes from "../admissionRecovery.js";
import attemptRoutes from "../attempts.js";
import courseRoutes from "../course.js";
import questionRoutes from "../question.js";
import examRoutes from "../exam.js";

/**
 * ADR-030 D6 (Acceptance 17) — AdmissionConsole read model.
 *
 * The four exam-scoped GETs are the ONLY discovery surface: this test never
 * reuses a rosterEntryId / credentialId / sessionId / lease_generation from
 * an earlier command response. It walks revoke credential -> reissue ->
 * redeem/start -> revoke session -> reissue session -> two authorized
 * takeovers using ids discovered through the console.
 */

const ORIGINAL_PRESET = process.env.PRODUCT_PRESET;
const ORIGINAL_APPEND = process.env.PRODUCT_CAPABILITIES_APPEND;

const SESSION_COOKIE = "admission-session";
const LEASE_COOKIE = "attempt-lease";
const RECOVERY_COOKIE = "recovery-device";

interface AuthzGate {
  authz?: {
    kind?: string;
    permission?: string;
  };
}

interface CapturedRoute {
  method: string;
  url: string;
  preHandlers: unknown[];
}

const capturedRoutes: CapturedRoute[] = [];

function captureRoute(routeOptions: {
  method: unknown;
  url: unknown;
  preHandler?: unknown;
}): void {
  const method =
    typeof routeOptions.method === "string" ? routeOptions.method : "UNKNOWN";
  // Fastify auto-generates one HEAD alias per GET; skip it so the lookup keys
  // are the primary application routes.
  if (method === "HEAD") return;
  const preHandlers = Array.isArray(routeOptions.preHandler)
    ? routeOptions.preHandler
    : routeOptions.preHandler
      ? [routeOptions.preHandler]
      : [];
  capturedRoutes.push({
    method,
    url: routeOptions.url as string,
    preHandlers,
  });
}

/**
 * The scoped capability gate actually attached to a registered route. Reading
 * the real registration (not a second literal) proves the mounted preHandler
 * carries the declared permission.
 */
function scopedGate(method: string, url: string): AuthzGate {
  const route = capturedRoutes.find(
    (candidate) => candidate.method === method && candidate.url === url,
  );
  expect(route, `${method} ${url} must be registered`).toBeDefined();
  const gate = route!.preHandlers.find(
    (preHandler) =>
      (preHandler as AuthzGate | undefined)?.authz?.kind === "scoped",
  );
  expect(
    gate,
    `${method} ${url} must carry a scoped capability gate`,
  ).toBeDefined();
  return gate as AuthzGate;
}

let ctx: TestContext;
let courseId: string;
let questionId: string;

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
    name: "Console Course",
    code: `AC-${courseId.slice(0, 4)}`,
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
}

async function seedRosterExam(): Promise<string> {
  const now = new Date();
  const id = randomUUID();
  await ctx.db.insert(schema.exams).values({
    id,
    organizationId: ctx.org.id,
    title: `Console Exam ${id.slice(0, 4)}`,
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
        type: "true_false",
        content: "1+1=2",
        contentDocument: null,
        answerMode: null,
        attachments: [],
        options: [],
        standardAnswer: "true",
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
      requireQueue: false,
      requireRosterAdmission: true,
      requireSingleActiveDevice: true,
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

function adminCookies() {
  return { cookies: { "auth-token": ctx.adminToken } };
}

function cookieValue(response: LightMyRequestResponse, name: string): string {
  const cookie = response.cookies.find((entry) => entry.name === name);
  expect(cookie?.value, name).toBeTruthy();
  return cookie!.value as string;
}

async function getJson<T>(
  url: string,
  cookies: Record<string, string> = {
    "auth-token": ctx.adminToken,
  },
): Promise<T> {
  const res = await ctx.app.inject({ method: "GET", url, cookies });
  expect(res.statusCode, res.body).toBe(200);
  expect(res.body).not.toMatch(/token|digest/i);
  return res.json() as T;
}

beforeAll(async () => {
  usePairAppended();
  ctx = await buildTestApp(async (fastify) => {
    fastify.addHook("onRoute", (routeOptions) => captureRoute(routeOptions));
    await fastify.register(courseRoutes);
    await fastify.register(questionRoutes);
    await fastify.register(examRoutes, { prefix: "" });
    await fastify.register(authRoutes, { prefix: "/auth" });
    await fastify.register(admissionRosterRoutes);
    await fastify.register(admissionRedemptionRoutes);
    await fastify.register(admissionRecoveryRoutes);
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

describe("AdmissionConsole access control and redaction", () => {
  it("rejects non-admin principals and unknown exams", async () => {
    const examId = await seedRosterExam();
    for (const path of [
      `/api/exams/${examId}/roster`,
      `/api/exams/${examId}/admission-credentials`,
      `/api/exams/${examId}/admission-sessions`,
      `/api/exams/${examId}/attempt-leases`,
    ]) {
      const candidate = await ctx.app.inject({
        method: "GET",
        url: path,
        cookies: { "auth-token": ctx.candidateToken },
      });
      expect(candidate.statusCode, path).toBe(403);

      const unknown = await ctx.app.inject({
        method: "GET",
        url: path.replace(examId, randomUUID()),
        ...adminCookies(),
      });
      expect(unknown.statusCode, path).toBe(404);
    }
  });
});

describe("AdmissionConsole session-list read permission (ADR-031 D2.7)", () => {
  it("gates the session list with the read-only view permission", () => {
    expect(
      scopedGate("GET", "/api/exams/:examId/admission-sessions").authz
        ?.permission,
    ).toBe(Permission.ExamAdmissionSessionView);
  });

  it("keeps session revoke and recovery approval on their command permissions", () => {
    // Separating the read grant must not weaken the commands: the same list's
    // operators still need their own grants to revoke a session or approve a
    // recovery request.
    expect(
      scopedGate("DELETE", "/api/exams/:examId/admission-sessions/:sessionId")
        .authz?.permission,
    ).toBe(Permission.ExamAdmissionSessionRevoke);
    expect(
      scopedGate(
        "POST",
        "/api/exams/:examId/admission-sessions/recovery-requests/:requestId/approve",
      ).authz?.permission,
    ).toBe(Permission.ExamAdmissionSessionReissue);
  });

  it("declares the same read permission in the route registry", () => {
    const entry = ROUTE_PERMISSION_REGISTRY.find(
      (candidate) =>
        candidate.method === "GET" &&
        candidate.path === "/exams/:examId/admission-sessions",
    );
    expect(entry).toBeDefined();
    expect(entry?.permission).toBe(Permission.ExamAdmissionSessionView);
  });
});

describe("No-memory-ID console loop (Acceptance 17)", () => {
  it("discovers every id through the console and completes two takeovers", async () => {
    const examId = await seedRosterExam();
    const registrationKey = `console-${randomUUID()}`;

    // 1. Register; discover the rosterEntryId via the read model.
    const registered = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/roster`,
      payload: { registrationKey, snapshot: { name: "控制台考生" } },
      ...adminCookies(),
    });
    expect(registered.statusCode, registered.body).toBe(201);
    const roster = await getJson<
      Array<{
        id: string;
        registrationKey: string;
        snapshot: { name?: string };
        candidateProfileId: string | null;
      }>
    >(`/api/exams/${examId}/roster`);
    const entry = roster.find(
      (row) => row.registrationKey === registrationKey,
    )!;
    expect(entry).toBeDefined();
    expect(entry.candidateProfileId).not.toBeNull();
    expect(entry.snapshot.name).toBe("控制台考生");

    // 2. Issue a credential, discover it, revoke it, and reissue.
    const issue = async () => {
      const issued = await ctx.app.inject({
        method: "POST",
        url: `/api/exams/${examId}/admission-credentials`,
        payload: {
          rosterEntryId: entry.id,
          operationId: `op-${randomUUID()}`,
          ttlSeconds: 3_600,
        },
        ...adminCookies(),
      });
      expect(issued.statusCode, issued.body).toBe(201);
      return issued.json().token as string;
    };
    await issue();
    let credentials = await getJson<
      Array<{ credentialId: string; rosterEntryId: string; status: string }>
    >(`/api/exams/${examId}/admission-credentials`);
    const first = credentials.find((row) => row.rosterEntryId === entry.id)!;
    expect(first.status).toBe("issued");

    const revokedCredential = await ctx.app.inject({
      method: "DELETE",
      url: `/api/exams/${examId}/admission-credentials/${first.credentialId}`,
      ...adminCookies(),
    });
    expect(revokedCredential.statusCode, revokedCredential.body).toBe(200);
    credentials = await getJson(`/api/exams/${examId}/admission-credentials`);
    expect(
      credentials.find((row) => row.credentialId === first.credentialId)
        ?.status,
    ).toBe("revoked");

    const freshToken = await issue();

    // 3. Redeem and start; discover sessionId and attemptId/generation.
    const redeemed = await ctx.app.inject({
      method: "POST",
      url: "/api/admission-sessions/redeem",
      payload: { token: freshToken },
    });
    expect(redeemed.statusCode, redeemed.body).toBe(200);
    const session = cookieValue(redeemed, SESSION_COOKIE);

    let sessions = await getJson<
      Array<{
        sessionId: string;
        status: string;
        boundAttemptId: string | null;
      }>
    >(`/api/exams/${examId}/admission-sessions`);
    const activeSession = sessions.find((row) => row.status === "active")!;
    expect(activeSession).toBeDefined();

    const started = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/start`,
      cookies: { [SESSION_COOKIE]: session },
    });
    expect(started.statusCode, started.body).toBe(201);

    let leases = await getJson<
      Array<{
        attemptId: string;
        leaseGeneration: number;
        active: boolean;
        holderKind: string;
      }>
    >(`/api/exams/${examId}/attempt-leases`);
    let activeLease = leases.find((row) => row.active)!;
    expect(activeLease).toBeDefined();
    expect(activeLease.leaseGeneration).toBe(0);
    expect(activeLease.holderKind).toBe("admission_session");
    const attemptId = activeLease.attemptId;

    // 4. Revoke the session via the discovered id; the old device dies.
    const revokedSession = await ctx.app.inject({
      method: "DELETE",
      url: `/api/exams/${examId}/admission-sessions/${activeSession.sessionId}`,
      ...adminCookies(),
    });
    expect(revokedSession.statusCode, revokedSession.body).toBe(200);
    const oldDevice = await ctx.app.inject({
      method: "GET",
      url: "/api/auth/me",
      cookies: { [SESSION_COOKIE]: session },
    });
    expect(oldDevice.statusCode).toBe(401);

    // 5. Reissue through recovery-request/approve/claim, discover the new
    // session id.
    const recoveryRequest = await ctx.app.inject({
      method: "POST",
      url: "/api/admission-sessions/recovery-request",
      payload: { examId, registrationKey },
    });
    expect(recoveryRequest.statusCode, recoveryRequest.body).toBe(200);
    const recoveryDevice = cookieValue(recoveryRequest, RECOVERY_COOKIE);
    const requestId = recoveryRequest.json().requestId as string;
    const approved = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/admission-sessions/recovery-requests/${requestId}/approve`,
      payload: { verificationBasis: "考务现场核验持票人" },
      ...adminCookies(),
    });
    expect(approved.statusCode, approved.body).toBe(200);
    const claimedSession = await ctx.app.inject({
      method: "POST",
      url: "/api/admission-sessions/recovery-claim",
      payload: { requestId },
      cookies: { [RECOVERY_COOKIE]: recoveryDevice },
    });
    expect(claimedSession.statusCode, claimedSession.body).toBe(200);
    const newSession = cookieValue(claimedSession, SESSION_COOKIE);

    sessions = await getJson(`/api/exams/${examId}/admission-sessions`);
    expect(sessions).toHaveLength(2);
    expect(sessions.filter((row) => row.status === "active")).toHaveLength(1);
    expect(sessions.filter((row) => row.status === "revoked")).toHaveLength(1);

    // 6. Two consecutive authorized takeovers, each generation discovered
    // from the console rather than remembered.
    async function takeover(generation: number): Promise<string> {
      const request = await ctx.app.inject({
        method: "POST",
        url: `/api/attempts/${attemptId}/lease/takeover-request`,
        cookies: { [SESSION_COOKIE]: newSession },
      });
      expect(request.statusCode, request.body).toBe(200);
      const takeoverRequestId = request.json().requestId as string;

      const applied = await ctx.app.inject({
        method: "POST",
        url: `/api/attempts/${attemptId}/lease/takeover`,
        payload: {
          operationId: randomUUID(),
          mode: "handoff",
          expectedGeneration: generation,
          requestId: takeoverRequestId,
          basis: "console loop",
        },
        ...adminCookies(),
      });
      expect(applied.statusCode, applied.body).toBe(200);

      const claim = await ctx.app.inject({
        method: "POST",
        url: `/api/attempts/${attemptId}/lease/claim`,
        payload: { requestId: takeoverRequestId },
        cookies: { [SESSION_COOKIE]: newSession },
      });
      expect(claim.statusCode, claim.body).toBe(200);
      return cookieValue(claim, `${LEASE_COOKIE}.${attemptId}`);
    }

    const firstLease = await takeover(activeLease.leaseGeneration);
    expect(firstLease).toBeTruthy();
    leases = await getJson(`/api/exams/${examId}/attempt-leases`);
    activeLease = leases.find((row) => row.active)!;
    expect(activeLease.leaseGeneration).toBe(1);

    const secondLease = await takeover(activeLease.leaseGeneration);
    expect(secondLease).toBeTruthy();
    leases = await getJson(`/api/exams/${examId}/attempt-leases`);
    activeLease = leases.find((row) => row.active)!;
    expect(activeLease.leaseGeneration).toBe(2);

    // The credential list never leaked a digest, and the session list never
    // leaked a token (asserted inside getJson for every response).
    credentials = await getJson(`/api/exams/${examId}/admission-credentials`);
    expect(
      credentials.filter((row) => row.rosterEntryId === entry.id),
    ).toHaveLength(2);
  }, 120_000);
});

describe("AdmissionConsole credential provenance (ADR-031 D13)", () => {
  it("lists roster and provisional credentials with their derived source", async () => {
    const examId = await seedRosterExam();
    const now = new Date();
    const tenantCtx: RequestContext = {
      actorId: ctx.admin.id,
      organizationId: ctx.org.id,
      role: "Admin",
      permissions: [],
      sessionId: "console-source",
      targetOrganizationId: ctx.org.id,
    };
    const rosterEntry = await createExamRosterRepo(ctx.db).registerEntry(
      tenantCtx,
      {
        examId,
        registrationKey: `console-source-${randomUUID()}`,
        snapshot: { name: "来源考生" },
        now,
      },
    );
    const credentialRepo = createAdmissionCredentialRepo(ctx.db);
    const issue = (rosterEntryId: string | null, suffix: string) =>
      credentialRepo.issue(tenantCtx, {
        examId,
        rosterEntryId,
        tokenDigest: randomUUID().replace(/-/g, "").repeat(2),
        issuedAt: now,
        expiresAt: new Date(now.getTime() + 3_600_000),
        issuedBy: ctx.admin.id,
        operationId: `op-source-${suffix}-${randomUUID()}`,
      });
    await issue(rosterEntry.id, "roster");
    await issue(null, "provisional");

    const res = await ctx.app.inject({
      method: "GET",
      url: `/api/exams/${examId}/admission-credentials`,
      ...adminCookies(),
    });
    expect(res.statusCode, res.body).toBe(200);
    const rows = res.json() as Array<{
      credentialId: string;
      rosterEntryId: string | null;
      source: string;
    }>;
    expect(rows).toHaveLength(2);
    expect(
      rows.find((row) => row.rosterEntryId === rosterEntry.id),
    ).toMatchObject({ source: "roster" });
    expect(rows.find((row) => row.rosterEntryId === null)).toMatchObject({
      source: "provisional",
    });
  });
});

describe("AdmissionConsole session provenance (ADR-031 D2.5/D13)", () => {
  it("lists roster and provisional sessions with source, credential id and short code", async () => {
    const examId = await seedRosterExam();
    const now = new Date();
    const future = new Date(now.getTime() + 86_400_000);
    const tenantCtx: RequestContext = {
      actorId: ctx.admin.id,
      organizationId: ctx.org.id,
      role: "Admin",
      permissions: [],
      sessionId: "console-session-source",
      targetOrganizationId: ctx.org.id,
    };
    const digest = () => randomUUID().replace(/-/g, "").repeat(2);

    const rosterProfileId = randomUUID();
    await ctx.db.insert(schema.candidateProfiles).values({
      id: rosterProfileId,
      organizationId: ctx.org.id,
      userId: null,
      fields: {},
      source: "roster",
      createdAt: now,
      updatedAt: now,
    });
    const rosterEntryId = randomUUID();
    await ctx.db.insert(schema.examRosterEntries).values({
      id: rosterEntryId,
      organizationId: ctx.org.id,
      examId,
      registrationKey: `console-session-${randomUUID()}`,
      snapshot: { name: "控制台名册考生" },
      candidateProfileId: rosterProfileId,
      status: "claimed",
      revokedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    const credentialRepo = createAdmissionCredentialRepo(ctx.db);
    const sessionRepo = createAdmissionSessionRepo(ctx.db);
    const issue = (rosterEntry: string | null) =>
      credentialRepo.issue(tenantCtx, {
        examId,
        rosterEntryId: rosterEntry,
        tokenDigest: digest(),
        issuedAt: now,
        expiresAt: future,
        issuedBy: ctx.admin.id,
        operationId: `op-console-session-${randomUUID()}`,
      });

    const rosterCredential = await issue(rosterEntryId);
    const rosterSession = await sessionRepo.create(tenantCtx, {
      examId,
      rosterEntryId,
      candidateProfileId: rosterProfileId,
      tokenDigest: digest(),
      issuedAt: now,
      expiresAt: future,
      createdByCredentialId: rosterCredential.row.id,
    });

    const provisionalProfile = await createCandidateRepo(
      ctx.db,
    ).createUnboundProfile(tenantCtx, { source: "provisional", now });
    const provisionalCredential = await issue(null);
    const provisionalSession = await sessionRepo.create(tenantCtx, {
      examId,
      rosterEntryId: null,
      candidateProfileId: provisionalProfile.id,
      tokenDigest: digest(),
      issuedAt: now,
      expiresAt: future,
      createdByCredentialId: provisionalCredential.row.id,
    });

    const res = await ctx.app.inject({
      method: "GET",
      url: `/api/exams/${examId}/admission-sessions`,
      ...adminCookies(),
    });
    expect(res.statusCode, res.body).toBe(200);
    const rows = res.json() as Array<{
      sessionId: string;
      rosterEntryId: string | null;
      candidateProfileId: string;
      source: string;
      credentialId: string | null;
      candidateShortCode: string;
    }>;
    expect(rows).toHaveLength(2);

    expect(
      rows.find((row) => row.sessionId === rosterSession.id),
    ).toMatchObject({
      rosterEntryId,
      candidateProfileId: rosterProfileId,
      source: "roster",
      credentialId: rosterCredential.row.id,
      candidateShortCode: `roster-${rosterProfileId.slice(0, 8)}`,
    });
    expect(
      rows.find((row) => row.sessionId === provisionalSession.id),
    ).toMatchObject({
      rosterEntryId: null,
      candidateProfileId: provisionalProfile.id,
      source: "provisional",
      credentialId: provisionalCredential.row.id,
      candidateShortCode: `provisional-${provisionalProfile.id.slice(0, 8)}`,
    });
  });
});
