import { createSign, generateKeyPairSync, randomUUID } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashToken } from "@exam/auth/tokens";
import { hashPassword } from "@exam/auth/password";
import { signJWT } from "@exam/auth/session";
import { schema } from "@exam/db/schema/pg";
import { setupIsolatedTestDb } from "@exam/db/testIsolation";
import { resolveTestDbUrl } from "@exam/db/testDb";
import { createExternalIssuerRepo } from "@exam/db/repository/externalIssuerRepo";
import { createExternalExamBindingRepo } from "@exam/db/repository/externalExamBindingRepo";
import { createExternalIdentityBindingRepo } from "@exam/db/repository/externalIdentityBindingRepo";
import { createCandidateRepo } from "@exam/db/repository/candidateRepo";
import { createEnrollmentRepo } from "@exam/db/repository/enrollmentRepo";
import type { RequestContext } from "@exam/domain";
import {
  getRuntimeConfig,
  resetRuntimeConfigForTest,
} from "../../config/runtimeConfig.js";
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
import federationRoutes from "../federation.js";
import authRoutes from "../auth.js";
import { exportRoutes } from "../export.js";
import {
  DEFAULT_CONTROL_FLAGS,
  buildExamPayload,
} from "../attempts/__tests__/attempts.testHelpers.js";

/**
 * ADR-031 Acceptance 26 (federated half, D13 R1/R2 :2055-2068, #645 C4.7) —
 * the R2 withdrawal rehearsal for `admission.federated` on real PostgreSQL.
 *
 * The deployment reads its bootstrap append list ONCE per app construction,
 * so the restart is a SECOND app instance over the same isolated schema:
 * instance A appends `admission.federated`, launches three federated
 * candidates (one answered, one with an approved-and-claimed handoff path,
 * one with an approved-but-unclaimed handoff) and signs one fresh grant;
 * instance B starts with the append removed. B must keep every already-
 * admitted path alive — reconnect, take/save/heartbeat, the D7.1 manual
 * recovery of an approved handoff, submit, grading, publication-gated score
 * export — while NEW entry ("回到上游再次启动") is refused with the SAME
 * shape as an unknown grant, and an approved-but-unclaimed handoff does not
 * resurrect once the issuer kill switch (D13 R2's second closure) fires.
 *
 * RED: the recovery-handoff propose/confirm endpoints do not exist yet, so
 * instance A's preparation fails with the canonical unmatched-request 404.
 */

const ORIGINAL_PRESET = process.env.PRODUCT_PRESET;
const ORIGINAL_APPEND = process.env.PRODUCT_CAPABILITIES_APPEND;
const ORIGINAL_AUDIENCE = process.env.FEDERATION_AUDIENCE;

const AUDIENCE = "federated-r2.exam.internal";
const FEDERATION_COOKIE = "admission-session";

let iso: Awaited<ReturnType<typeof setupIsolatedTestDb>>;
let appA: TestContext;
let appB: TestContext | null = null;
let courseId: string;
let questionId: string;
// A second active Admin: the handoff reviewer must differ from the proposer
// (ADR-031 D7.1/D3.2 :901-903).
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
  await fastify.register(authRoutes, { prefix: "/auth" });
  await fastify.register(exportRoutes);
};

const GRANT_KEY_PAIR = generateKeyPairSync("rsa", { modulusLength: 2048 });
const GRANT_PRIVATE = GRANT_KEY_PAIR.privateKey.export({
  type: "pkcs8",
  format: "pem",
}) as string;
const GRANT_PUBLIC = GRANT_KEY_PAIR.publicKey.export({
  type: "spki",
  format: "pem",
}) as string;

function useFederatedAppended(): void {
  process.env.PRODUCT_PRESET = "standard";
  process.env.PRODUCT_CAPABILITIES_APPEND = "admission.federated";
  process.env.FEDERATION_AUDIENCE = AUDIENCE;
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
}

function restoreEnv(): void {
  if (ORIGINAL_PRESET === undefined) delete process.env.PRODUCT_PRESET;
  else process.env.PRODUCT_PRESET = ORIGINAL_PRESET;
  if (ORIGINAL_APPEND === undefined) {
    delete process.env.PRODUCT_CAPABILITIES_APPEND;
  } else {
    process.env.PRODUCT_CAPABILITIES_APPEND = ORIGINAL_APPEND;
  }
  if (ORIGINAL_AUDIENCE === undefined) delete process.env.FEDERATION_AUDIENCE;
  else process.env.FEDERATION_AUDIENCE = ORIGINAL_AUDIENCE;
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
}

function adminCookies(app: TestContext) {
  return { cookies: { "auth-token": app.adminToken } };
}

function reviewerCookies() {
  return { cookies: { "auth-token": reviewerToken } };
}

function seedCtx(app: TestContext): RequestContext {
  return {
    actorId: app.admin.id,
    organizationId: app.org.id,
    role: "Admin",
    permissions: [],
    sessionId: "seed",
    targetOrganizationId: app.org.id,
  };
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

function b64u(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

/** Hand-rolled RS256 LaunchGrant (the upstream issuer's job, not a product path). */
function signGrant(input: {
  issuerKey: string;
  subject: string;
  examKey: string;
}): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = {
    iss: input.issuerKey,
    sub: input.subject,
    aud: AUDIENCE,
    iat: nowSec,
    exp: nowSec + 120,
    jti: `jti-${randomUUID().replace(/-/g, "")}`,
    exam_key: input.examKey,
  };
  const signingInput = `${b64u({ alg: "RS256", typ: "exam-launch+jwt" })}.${b64u(payload)}`;
  const signer = createSign("RSA-SHA256");
  signer.update(signingInput);
  return `${signingInput}.${Buffer.from(signer.sign(GRANT_PRIVATE)).toString("base64url")}`;
}

async function launch(
  app: TestContext,
  grant: string,
): Promise<{ ok: boolean; sessionCookie: string | null; examId?: string }> {
  const res = await app.app.inject({
    method: "POST",
    url: "/api/federation/launch",
    payload: { grant },
  });
  if (res.statusCode !== 200) return { ok: false, sessionCookie: null };
  return {
    ok: true,
    sessionCookie: cookieFrom(res, FEDERATION_COOKIE),
    examId: res.json().examId as string,
  };
}

interface FederatedCandidate {
  profileId: string;
  bindingId: string;
  sessionCookie: string;
  sessionId: string;
  launchGrantId: string;
}

/** E0 candidate: federated profile + staff binding + enrollment + launch. */
async function seedLaunchedCandidate(input: {
  app: TestContext;
  examId: string;
  issuerId: string;
  issuerKey: string;
  externalExamKey: string;
}): Promise<FederatedCandidate> {
  const app = input.app;
  const subject = `r2-subject-${randomUUID().slice(0, 10)}`;
  const profile = await createCandidateRepo(app.db).createUnboundProfile(
    seedCtx(app),
    { source: "federated", now: new Date() },
  );
  const binding = await createExternalIdentityBindingRepo(app.db).create(
    seedCtx(app),
    {
      issuerId: input.issuerId,
      externalSubject: subject,
      candidateProfileId: profile.id,
      origin: "staff",
      createdBy: app.admin.id,
    },
  );
  await createEnrollmentRepo(app.db).ensureAssigned(seedCtx(app), {
    examId: input.examId,
    candidateId: profile.id,
    now: new Date(),
  });
  const result = await launch(
    app,
    signGrant({
      issuerKey: input.issuerKey,
      subject,
      examKey: input.externalExamKey,
    }),
  );
  expect(result.ok, "instance A must still be able to launch").toBe(true);
  const sessions = await app.db
    .select()
    .from(schema.admissionSessions)
    .where(eq(schema.admissionSessions.examId, input.examId));
  const session = sessions.find(
    (entry) => entry.candidateProfileId === profile.id,
  )!;
  return {
    profileId: profile.id,
    bindingId: binding.id,
    sessionCookie: result.sessionCookie!,
    sessionId: session.id,
    launchGrantId: session.launchGrantId!,
  };
}

async function proposeHandoff(
  app: TestContext,
  examId: string,
  candidate: FederatedCandidate,
) {
  return app.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/admission-sessions/recovery-handoffs`,
    payload: {
      candidateProfileId: candidate.profileId,
      sessionId: candidate.sessionId,
      verificationBasis: "考生当面核验，身份由上游记录核对",
    },
    ...adminCookies(app),
  });
}

async function initiateHandoff(
  app: TestContext,
  examId: string,
  handoffCode: string,
) {
  return app.app.inject({
    method: "POST",
    url: "/api/admission-sessions/recovery-request",
    payload: { examId, handoffCode },
  });
}

async function confirmHandoff(
  app: TestContext,
  examId: string,
  requestId: string,
) {
  return app.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/admission-sessions/recovery-requests/${requestId}/confirm`,
    payload: { verificationBasis: "复核者现场核对提议与考生新设备" },
    ...reviewerCookies(),
  });
}

async function claimHandoff(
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

interface Prepared {
  examId: string;
  issuerId: string;
  issuerKey: string;
  externalExamKey: string;
  answered: FederatedCandidate & { attemptId: string; deadline: Date };
  claimable: {
    candidate: FederatedCandidate;
    requestId: string;
    deviceToken: string;
  };
  dormant: {
    candidate: FederatedCandidate;
    requestId: string;
    deviceToken: string;
  };
  freshGrant: string;
}

let prepared: Prepared;

beforeAll(async () => {
  useFederatedAppended();
  iso = await setupIsolatedTestDb({
    namespace: "federated-r2",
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
    name: "Federated R2 Course",
    code: `FR2-${courseId.slice(0, 4)}`,
    description: "",
    createdAt: now,
    updatedAt: now,
  });
  await appA.db.insert(schema.questions).values({
    id: questionId,
    organizationId: appA.org.id,
    courseId,
    type: "text_response",
    content: "Federated R2 rehearsal prompt",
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

  // Second Admin (the handoff reviewer): differs from the proposing admin.
  const reviewerId = randomUUID();
  await appA.db.insert(schema.users).values({
    id: reviewerId,
    organizationId: appA.org.id,
    username: `r2-reviewer-${reviewerId.slice(0, 8)}`,
    passwordHash: await hashPassword("federated-r2-reviewer-pass"),
    name: "Federated R2 Reviewer",
    role: "Admin",
    isActive: true,
    createdAt: now,
    updatedAt: now,
  });
  await appA.db.insert(schema.userRoleAssignments).values({
    id: randomUUID(),
    organizationId: appA.org.id,
    userId: reviewerId,
    role: "Admin" as never,
    isPrimary: true,
    isActive: true,
    createdAt: now,
    updatedAt: now,
  });
  reviewerToken = signJWT(
    {
      actorId: reviewerId,
      role: "Admin",
      organizationId: appA.org.id,
      authEpoch: 0,
    },
    getRuntimeConfig().authSecret.jwtSecret,
  );
}, 180_000);

afterAll(async () => {
  appB?.setNow(null);
  appA.setNow(null);
  if (appB) await appB.cleanup();
  await appA.cleanup();
  await iso.cleanup();
  restoreEnv();
}, 60_000);

describe("Acceptance 26 — withdraw admission.federated and restart", () => {
  it(
    "instance A prepares launched candidates, an approved handoff, an approved-unclaimed handoff and a fresh grant",
    { timeout: 120_000 },
    async () => {
      const created = await appA.app.inject({
        method: "POST",
        url: "/api/exams",
        payload: buildExamPayload({
          title: `Federated R2 ${randomUUID().slice(0, 6)}`,
          courseId,
          questionIds: [questionId],
          totalScore: 50,
          passingScore: 0,
          maxAttempts: 1,
          controlFlags: { ...DEFAULT_CONTROL_FLAGS },
        }),
        ...adminCookies(appA),
      });
      expect(created.statusCode, created.body).toBe(201);
      const examId = created.json().id as string;
      const closeAt = new Date(created.json().closeAt as string);
      const publish = await appA.app.inject({
        method: "POST",
        url: `/api/exams/${examId}/publish`,
        ...adminCookies(appA),
      });
      expect(publish.statusCode, publish.body).toBe(200);
      expect(
        getResolvedProductConfiguration().allows("admission.federated"),
      ).toBe(true);

      const issuerKey = `r2-upstream-${randomUUID().slice(0, 12)}`;
      const issuer = await createExternalIssuerRepo(appA.db).create(
        seedCtx(appA),
        {
          issuerKey,
          displayName: `R2 Upstream ${issuerKey.slice(-4)}`,
          algorithm: "RS256",
          publicKey: GRANT_PUBLIC,
          keyFingerprint: hashToken(GRANT_PUBLIC),
        },
      );
      const examBinding = await createExternalExamBindingRepo(appA.db).create(
        seedCtx(appA),
        {
          issuerId: issuer.id,
          externalExamKey: `r2-key-${randomUUID().slice(0, 8)}`,
          examId,
          allowJitEnrollment: false,
          createdBy: appA.admin.id,
        },
      );

      // Candidate 1: launched, started, answered — the continuity leg.
      const answered = await seedLaunchedCandidate({
        app: appA,
        examId,
        issuerId: issuer.id,
        issuerKey,
        externalExamKey: examBinding.externalExamKey,
      });
      const start = await appA.app.inject({
        method: "POST",
        url: `/api/attempts/${examId}/start`,
        cookies: { [FEDERATION_COOKIE]: answered.sessionCookie },
      });
      expect(start.statusCode, start.body).toBe(201);
      const attemptId = start.json().id as string;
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
        cookies: { [FEDERATION_COOKIE]: answered.sessionCookie },
      });
      expect(save.statusCode, save.body).toBe(200);
      expect(save.json()).toMatchObject({ accepted: true, serverVersion: 1 });
      const heartbeat = await appA.app.inject({
        method: "POST",
        url: `/api/attempts/${attemptId}/heartbeat`,
        cookies: { [FEDERATION_COOKIE]: answered.sessionCookie },
      });
      expect(heartbeat.statusCode, heartbeat.body).toBe(200);
      const attempt = (await attemptRows(appA, attemptId))[0]!;
      expect(attempt.status).toBe("in_progress");

      // Candidate 2: full D7.1 proposal approved — the recovery-stays-alive leg.
      const claimableCandidate = await seedLaunchedCandidate({
        app: appA,
        examId,
        issuerId: issuer.id,
        issuerKey,
        externalExamKey: examBinding.externalExamKey,
      });
      const claimablePropose = await proposeHandoff(
        appA,
        examId,
        claimableCandidate,
      );
      expect(claimablePropose.statusCode, claimablePropose.body).toBe(201);
      const claimableCode = (claimablePropose.json() as { handoffCode: string })
        .handoffCode;
      const claimableRequestId = (
        claimablePropose.json() as { requestId: string }
      ).requestId;
      const claimableInitiate = await initiateHandoff(
        appA,
        examId,
        claimableCode,
      );
      expect(claimableInitiate.statusCode, claimableInitiate.body).toBe(200);
      const claimableConfirm = await confirmHandoff(
        appA,
        examId,
        claimableRequestId,
      );
      expect(claimableConfirm.statusCode, claimableConfirm.body).toBe(200);

      // Candidate 3: approved but UNCLAIMED — the no-resurrection leg.
      const dormantCandidate = await seedLaunchedCandidate({
        app: appA,
        examId,
        issuerId: issuer.id,
        issuerKey,
        externalExamKey: examBinding.externalExamKey,
      });
      const dormantPropose = await proposeHandoff(
        appA,
        examId,
        dormantCandidate,
      );
      expect(dormantPropose.statusCode, dormantPropose.body).toBe(201);
      const dormantCode = (dormantPropose.json() as { handoffCode: string })
        .handoffCode;
      const dormantRequestId = (dormantPropose.json() as { requestId: string })
        .requestId;
      const dormantInitiate = await initiateHandoff(appA, examId, dormantCode);
      expect(dormantInitiate.statusCode, dormantInitiate.body).toBe(200);
      const dormantConfirm = await confirmHandoff(
        appA,
        examId,
        dormantRequestId,
      );
      expect(dormantConfirm.statusCode, dormantConfirm.body).toBe(200);

      prepared = {
        examId,
        issuerId: issuer.id,
        issuerKey,
        externalExamKey: examBinding.externalExamKey,
        answered: {
          ...answered,
          attemptId,
          deadline: attempt.deadlineAt!,
        },
        claimable: {
          candidate: claimableCandidate,
          requestId: claimableRequestId,
          deviceToken: cookieFrom(claimableInitiate, "recovery-device"),
        },
        dormant: {
          candidate: dormantCandidate,
          requestId: dormantRequestId,
          deviceToken: cookieFrom(dormantInitiate, "recovery-device"),
        },
        // A fresh grant for the "回到上游再次启动" refusal leg (new jti).
        freshGrant: signGrant({
          issuerKey,
          subject: `r2-subject-return-${randomUUID().slice(0, 8)}`,
          examKey: examBinding.externalExamKey,
        }),
      };
      void closeAt;
    },
  );

  it(
    "instance B restarts without the capability: admitted paths stay live, new launch is refused, the kill-switched handoff does not resurrect",
    { timeout: 120_000 },
    async () => {
      delete process.env.PRODUCT_CAPABILITIES_APPEND;
      delete process.env.FEDERATION_AUDIENCE;
      resetRuntimeConfigForTest();
      resetResolvedProductConfigurationForTest();
      appB = await buildTestApp(routePlugin, {
        databaseUrl: iso.databaseUrl,
        schemaName: iso.schemaName,
      });
      const app = appB;
      expect(
        getResolvedProductConfiguration().allows("admission.federated"),
      ).toBe(false);

      // 1. Reconnect with the EXISTING federated session (auth never reads
      //    the ceiling, D13 R2).
      const me = await app.app.inject({
        method: "GET",
        url: "/api/auth/me",
        cookies: { [FEDERATION_COOKIE]: prepared.answered.sessionCookie },
      });
      expect(me.statusCode, me.body).toBe(200);
      expect(me.json()).toMatchObject({
        id: prepared.answered.profileId,
        name: "外部考生",
      });

      // 2. Restore the saved answer and the original deadline, then keep
      //    saving and beating.
      const take = await app.app.inject({
        method: "GET",
        url: `/api/candidate/attempts/${prepared.answered.attemptId}/take`,
        cookies: { [FEDERATION_COOKIE]: prepared.answered.sessionCookie },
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
        cookies: { [FEDERATION_COOKIE]: prepared.answered.sessionCookie },
      });
      expect(saveAgain.statusCode, saveAgain.body).toBe(200);
      expect(saveAgain.json()).toMatchObject({
        accepted: true,
        serverVersion: 2,
      });
      const heartbeat = await app.app.inject({
        method: "POST",
        url: `/api/attempts/${prepared.answered.attemptId}/heartbeat`,
        cookies: { [FEDERATION_COOKIE]: prepared.answered.sessionCookie },
      });
      expect(heartbeat.statusCode, heartbeat.body).toBe(200);

      // 3. The D7.1 manual recovery of an APPROVED proposal still delivers
      //    after the capability withdrawal (the ceiling gates NEW entry only).
      const before = await sessionRows(app, prepared.examId);
      const recovered = await claimHandoff(
        app,
        prepared.claimable.requestId,
        prepared.claimable.deviceToken,
      );
      expect(recovered.statusCode, recovered.body).toBe(200);
      const reissuedCookie = cookieFrom(recovered, FEDERATION_COOKIE);
      const after = await sessionRows(app, prepared.examId);
      expect(after.length).toBe(before.length + 1);
      const reissued = after.find(
        (entry) =>
          entry.candidateProfileId === prepared.claimable.candidate.profileId &&
          entry.id !== prepared.claimable.candidate.sessionId,
      )!;
      expect(reissued.launchGrantId).toBe(
        prepared.claimable.candidate.launchGrantId,
      );
      const reissuedMe = await app.app.inject({
        method: "GET",
        url: "/api/auth/me",
        cookies: { [FEDERATION_COOKIE]: reissuedCookie },
      });
      expect(reissuedMe.statusCode, reissuedMe.body).toBe(200);

      // 4. The approved-but-unclaimed handoff does NOT resurrect once the
      //    D13 R2 issuer kill switch fires: the claim re-checks `enabled`.
      const sessionsBeforeDormantClaim = await sessionRows(
        app,
        prepared.examId,
      );
      await app.db
        .update(schema.externalIssuers)
        .set({
          status: "disabled" as const,
          disabledAt: new Date(),
          disabledBy: app.admin.id,
        })
        .where(eq(schema.externalIssuers.id, prepared.issuerId));
      const dormantClaim = await claimHandoff(
        app,
        prepared.dormant.requestId,
        prepared.dormant.deviceToken,
      );
      expect(dormantClaim.statusCode, dormantClaim.body).toBe(409);
      expect(dormantClaim.json().error.code).toBe("RESOURCE_CONFLICT");
      expect(await sessionRows(app, prepared.examId)).toHaveLength(
        sessionsBeforeDormantClaim.length,
      );
      const dormantRow = (
        await app.db
          .select()
          .from(schema.admissionSessionRecoveryRequests)
          .where(
            eq(
              schema.admissionSessionRecoveryRequests.id,
              prepared.dormant.requestId,
            ),
          )
      )[0]!;
      expect(dormantRow.consumedAt).toBeNull();

      // 5. NEW entry is refused with the SAME opaque shape as an unknown
      //    grant ("回到上游再次启动" is a new launch, D13 R2).
      const refuse = (body: {
        statusCode: number;
        json: () => { error?: { code?: string; message?: string } };
      }) => ({
        statusCode: body.statusCode,
        code: body.json().error?.code,
        message: body.json().error?.message,
      });
      const fresh = refuse(
        await app.app.inject({
          method: "POST",
          url: "/api/federation/launch",
          payload: { grant: prepared.freshGrant },
        }),
      );
      const unknown = refuse(
        await app.app.inject({
          method: "POST",
          url: "/api/federation/launch",
          payload: { grant: "garbage-grant-token" },
        }),
      );
      expect(fresh.statusCode).toBe(401);
      expect(fresh.code).toBe("LAUNCH_GRANT_INVALID");
      expect([fresh.code, fresh.message]).toEqual([
        unknown.code,
        unknown.message,
      ]);

      // 6. Submit, grade, publish, export — all unchanged by the withdrawal.
      const submit = await app.app.inject({
        method: "POST",
        url: `/api/attempts/${prepared.answered.attemptId}/submit`,
        cookies: { [FEDERATION_COOKIE]: prepared.answered.sessionCookie },
      });
      expect(submit.statusCode, submit.body).toBe(200);
      expect(submit.json().status).toMatch(/submitted|graded/);

      const gradingQueue = await app.app.inject({
        method: "GET",
        url: `/api/admin/grading-queue?examId=${prepared.examId}`,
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

      const exam = (
        await app.db
          .select()
          .from(schema.exams)
          .where(eq(schema.exams.id, prepared.examId))
      )[0]!;
      app.setNow(new Date(exam.closeAt!.getTime() + 1_000));
      const publishResults = await app.app.inject({
        method: "POST",
        url: `/api/exams/${prepared.examId}/publish-results`,
        ...adminCookies(app),
      });
      expect(publishResults.statusCode, publishResults.body).toBe(200);

      const exported = await app.app.inject({
        method: "GET",
        url: `/api/exams/${prepared.examId}/export/scores`,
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
    },
  );
});
