import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSign, generateKeyPairSync, randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { generateToken, hashToken } from "@exam/auth/tokens";
import { schema } from "@exam/db/schema/pg";
import { createDatabase } from "@exam/db/database";
import { setupIsolatedTestDb } from "@exam/db/testIsolation";
import { resolveTestDbUrl } from "@exam/db/testDb";
import { createExternalExamBindingRepo } from "@exam/db/repository/externalExamBindingRepo";
import { createExternalIdentityBindingRepo } from "@exam/db/repository/externalIdentityBindingRepo";
import { createAdmissionSessionRepo } from "@exam/db/repository/admissionSessionRepo";
import { createCandidateRepo } from "@exam/db/repository/candidateRepo";
import { createEnrollmentRepo } from "@exam/db/repository/enrollmentRepo";
import { createExternalIssuerRepo } from "@exam/db/repository/externalIssuerRepo";
import { createLaunchGrantRepo } from "@exam/db/repository/launchGrantRepo";
import type { RequestContext } from "@exam/domain";
import { resetRuntimeConfigForTest } from "../../config/runtimeConfig.js";
import { resetResolvedProductConfigurationForTest } from "../../product/compositionRoot.js";
import { createDeferred, type Deferred } from "../../testing/barrier.js";
import { buildTestApp } from "../testHelpers.js";
import type { TestContext } from "../testHelpers.js";
import { registerApiRouteModules } from "../registerApiRouteModules.js";

/**
 * Issuer lifecycle commands (ADR-031 D3.3 / D3.4, #645): the trust-root
 * kill switch and key rotation.
 *
 * Wire contract exercised here (the D3.2 command table's operator surface):
 *   - POST /integration/issuers/:issuerId/disable            (IntegrationIssuerManage)
 *   - POST /integration/issuers/:issuerId/enable             (IntegrationIssuerManage, body { expectedKeyFingerprint })
 *   - POST /integration/issuers/:issuerId/key-rotate         (IntegrationIssuerKeyManage,
 *       body { publicKey, keyFingerprint, algorithm?, overlapSeconds? })
 *
 * RED: none of the three lifecycle endpoints exist in routes/integrationAdmin.ts,
 * so every command below fails today with the canonical unmatched-request 404.
 * The assertions are the transaction semantics the green implementation must
 * satisfy:
 *
 *   - Disable is ONE transaction (D3.3 :930-933): issuer → disabled, every
 *     unrevoked session granted by the issuer → revoked, audit
 *     `integration.issuer.disable` with the revoked-session count and the
 *     frozen `disabledKeyFingerprint`. The next protected request is
 *     401 ADMISSION_SESSION_ENDED while the attempt stays in_progress and
 *     unsubmitted (Acceptance 8). Lock order 签发方 → 其会话 (D7 :1348).
 *   - Disable runs under READ COMMITTED (D3.3 :930-933/:939): a launch that
 *     COMMITS while the disable waits on the issuer row must have its fresh
 *     grant + session revoked too — a REPEATABLE READ snapshot taken before
 *     the wait would hide the just-committed rows and leave a live session on
 *     a disabled issuer.
 *   - Re-enable requires rotation (D3.4 :959-963): current fingerprint ≠
 *     disabled fingerprint AND the caller-confirmed expectedKeyFingerprint
 *     must match — otherwise 409.
 *   - Rotation (D3.4 :944-958, Acceptance 16): default switches immediately;
 *     an explicit overlapSeconds ≤ 24h parks the old key in previous_*;
 *     a default rotation terminates the window; an algorithm change is
 *     refused (409) while a window is open; the audit carries both
 *     fingerprints and the window, never key material.
 */

const ORIGINAL_PRESET = process.env.PRODUCT_PRESET;
const ORIGINAL_APPEND = process.env.PRODUCT_CAPABILITIES_APPEND;
const ORIGINAL_AUDIENCE = process.env.FEDERATION_AUDIENCE;

const FIXED_NOW = new Date("2026-06-01T09:00:00.000Z");
const HOUR_MS = 60 * 60 * 1_000;
const AUDIENCE = "issuer-lifecycle.exam.internal";
const SESSION_COOKIE = "admission-session";

const TRUST_PAIR = generateKeyPairSync("rsa", { modulusLength: 2048 });
const TRUST_PRIVATE = TRUST_PAIR.privateKey.export({
  type: "pkcs8",
  format: "pem",
}) as string;
const TRUST_PUBLIC = TRUST_PAIR.publicKey.export({
  type: "spki",
  format: "pem",
}) as string;
const TRUST_FP = hashToken(TRUST_PUBLIC);

const SECOND_PAIR = generateKeyPairSync("rsa", { modulusLength: 2048 });
const SECOND_PRIVATE = SECOND_PAIR.privateKey.export({
  type: "pkcs8",
  format: "pem",
}) as string;
const SECOND_PUBLIC = SECOND_PAIR.publicKey.export({
  type: "spki",
  format: "pem",
}) as string;
const SECOND_FP = hashToken(SECOND_PUBLIC);

const THIRD_PAIR = generateKeyPairSync("rsa", { modulusLength: 2048 });
const THIRD_PRIVATE = THIRD_PAIR.privateKey.export({
  type: "pkcs8",
  format: "pem",
}) as string;
const THIRD_PUBLIC = THIRD_PAIR.publicKey.export({
  type: "spki",
  format: "pem",
}) as string;
const THIRD_FP = hashToken(THIRD_PUBLIC);

const ES_PAIR = generateKeyPairSync("ec", { namedCurve: "P-256" });
const ES_PUBLIC = ES_PAIR.publicKey.export({
  type: "spki",
  format: "pem",
}) as string;
const ES_FP = hashToken(ES_PUBLIC);

let iso: Awaited<ReturnType<typeof setupIsolatedTestDb>>;
let ctx: TestContext;
// The isolated-schema handle pins max:1 — the parked issuer lock, the lock
// observer and the mid-wait committed launch each need their own connection.
let sideConn: Awaited<ReturnType<typeof createDatabase>>;
let observerConn: Awaited<ReturnType<typeof createDatabase>>;
let insertConn: Awaited<ReturnType<typeof createDatabase>>;
let courseId: string;
const questionId = randomUUID();

interface IssuerFixture {
  issuerId: string;
  issuerKey: string;
}

function useFederatedCeiling(): void {
  process.env.PRODUCT_CAPABILITIES_APPEND =
    "admission.roster,attempt.single_device,admission.provisional,admission.federated";
  process.env.FEDERATION_AUDIENCE = AUDIENCE;
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
}

/** Default deployment: no capabilities appended, no federation audience. */
function useDefaultCeiling(): void {
  delete process.env.PRODUCT_CAPABILITIES_APPEND;
  delete process.env.PRODUCT_PRESET;
  delete process.env.FEDERATION_AUDIENCE;
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
}

function restoreEnv(): void {
  if (ORIGINAL_PRESET === undefined) delete process.env.PRODUCT_PRESET;
  else process.env.PRODUCT_PRESET = ORIGINAL_PRESET;
  if (ORIGINAL_APPEND === undefined)
    delete process.env.PRODUCT_CAPABILITIES_APPEND;
  else process.env.PRODUCT_CAPABILITIES_APPEND = ORIGINAL_APPEND;
  if (ORIGINAL_AUDIENCE === undefined) delete process.env.FEDERATION_AUDIENCE;
  else process.env.FEDERATION_AUDIENCE = ORIGINAL_AUDIENCE;
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
}

function tenantCtx(organizationId = ctx.org.id): RequestContext {
  return {
    actorId: ctx.admin.id,
    organizationId,
    role: "Admin",
    permissions: [],
    sessionId: "seed",
    targetOrganizationId: organizationId,
  } satisfies RequestContext;
}

function adminCookies() {
  return { cookies: { "auth-token": ctx.adminToken } };
}

async function seedExam(): Promise<string> {
  const now = FIXED_NOW;
  const id = randomUUID();
  await ctx.db.insert(schema.exams).values({
    id,
    organizationId: ctx.org.id,
    title: `Issuer Lifecycle ${id.slice(0, 4)}`,
    description: "",
    courseId,
    status: "published",
    timingMode: "timed_window",
    durationMinutes: 60,
    openAt: new Date(now.getTime() - 60_000),
    closeAt: new Date(now.getTime() + 24 * HOUR_MS),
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
      requireRosterAdmission: false,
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

/** One fresh enabled RSA issuer row per test (issuer_key is unique, D3.1). */
async function seedIssuer(): Promise<IssuerFixture> {
  const issuerKey = `upstream-${randomUUID().slice(0, 12)}`;
  const issuer = await createExternalIssuerRepo(ctx.db).create(tenantCtx(), {
    issuerKey,
    displayName: `Upstream ${issuerKey.slice(-4)}`,
    algorithm: "RS256",
    publicKey: TRUST_PUBLIC,
    keyFingerprint: TRUST_FP,
  });
  return { issuerId: issuer.id, issuerKey };
}

async function seedExamBinding(input: {
  issuerId: string;
  examId: string;
}): Promise<string> {
  const externalExamKey = `key-${randomUUID().slice(0, 8)}`;
  const binding = await createExternalExamBindingRepo(ctx.db).create(
    tenantCtx(),
    {
      issuerId: input.issuerId,
      externalExamKey,
      examId: input.examId,
      allowJitEnrollment: false,
      createdBy: ctx.admin.id,
    },
  );
  return binding.externalExamKey;
}

/** E0 candidate: federated profile + staff identity binding + enrollment. */
async function seedFederatedCandidate(input: {
  issuerId: string;
  subject: string;
  examId: string;
}): Promise<string> {
  const profile = await createCandidateRepo(ctx.db).createUnboundProfile(
    tenantCtx(),
    { source: "federated", now: FIXED_NOW },
  );
  await createExternalIdentityBindingRepo(ctx.db).create(tenantCtx(), {
    issuerId: input.issuerId,
    externalSubject: input.subject,
    candidateProfileId: profile.id,
    origin: "staff",
    createdBy: ctx.admin.id,
  });
  await createEnrollmentRepo(ctx.db).ensureAssigned(tenantCtx(), {
    examId: input.examId,
    candidateId: profile.id,
    now: FIXED_NOW,
  });
  return profile.id;
}

function b64u(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function rsSign(signingInput: string, privateKeyPem: string): string {
  const signer = createSign("RSA-SHA256");
  signer.update(signingInput);
  return Buffer.from(signer.sign(privateKeyPem)).toString("base64url");
}

/** Hand-rolled RS256 LaunchGrant (the upstream issuer's job, not a product path). */
function signGrant(overrides: {
  issuerKey: string;
  subject: string;
  examKey: string;
  privateKey?: string;
}): { token: string; jti: string } {
  const nowSec = Math.floor(ctx.app.now().getTime() / 1000);
  const jti = `jti-${randomUUID().replace(/-/g, "")}`;
  const payload = {
    iss: overrides.issuerKey,
    sub: overrides.subject,
    aud: AUDIENCE,
    iat: nowSec,
    exp: nowSec + 120,
    jti,
    exam_key: overrides.examKey,
  };
  const header = { alg: "RS256", typ: "exam-launch+jwt" };
  const signingInput = `${b64u(header)}.${b64u(payload)}`;
  return {
    token: `${signingInput}.${rsSign(signingInput, overrides.privateKey ?? TRUST_PRIVATE)}`,
    jti,
  };
}

function launch(grant: string) {
  return ctx.app.inject({
    method: "POST",
    url: "/api/federation/launch",
    payload: { grant },
  });
}

function sessionCookieOf(res: {
  cookies: { name: string; value: string }[];
}): string {
  const cookie = res.cookies.find((entry) => entry.name === SESSION_COOKIE);
  expect(
    cookie?.value,
    "launch must deliver the admission-session cookie",
  ).toBeTruthy();
  return cookie!.value;
}

function disable(issuerId: string) {
  return ctx.app.inject({
    method: "POST",
    url: `/api/integration/issuers/${issuerId}/disable`,
    payload: {},
    ...adminCookies(),
  });
}

function enable(issuerId: string, expectedKeyFingerprint: string) {
  return ctx.app.inject({
    method: "POST",
    url: `/api/integration/issuers/${issuerId}/enable`,
    payload: { expectedKeyFingerprint },
    ...adminCookies(),
  });
}

function keyRotate(issuerId: string, body: Record<string, unknown>) {
  return ctx.app.inject({
    method: "POST",
    url: `/api/integration/issuers/${issuerId}/key-rotate`,
    payload: body,
    ...adminCookies(),
  });
}

async function issuerRow(issuerId: string) {
  const rows = await ctx.db
    .select()
    .from(schema.externalIssuers)
    .where(eq(schema.externalIssuers.id, issuerId));
  return rows[0]!;
}

async function sessionById(sessionId: string) {
  const rows = await ctx.db
    .select()
    .from(schema.admissionSessions)
    .where(eq(schema.admissionSessions.id, sessionId));
  return rows[0] ?? null;
}

async function liveSessionIdsOfIssuer(issuerId: string): Promise<string[]> {
  const rows = await ctx.db
    .select({ id: schema.admissionSessions.id })
    .from(schema.launchGrants)
    .innerJoin(
      schema.admissionSessions,
      eq(schema.admissionSessions.launchGrantId, schema.launchGrants.id),
    )
    .where(
      and(
        eq(schema.launchGrants.issuerId, issuerId),
        sql`${schema.admissionSessions.revokedAt} is null`,
      ),
    );
  return rows.map((row) => row.id);
}

async function auditRows(action: string) {
  return ctx.db
    .select()
    .from(schema.auditLogs)
    .where(eq(schema.auditLogs.action, action));
}

/**
 * This file's isolated schema is per-FILE: audit rows accumulate across its
 * tests, so every lifecycle assertion filters down to ONE issuer's rows.
 */
async function issuerAudits(action: string, issuerId: string) {
  const rows = await auditRows(action);
  return rows.filter((row) => row.targetId === issuerId);
}

interface HeldIssuerLock {
  locked: Deferred<void>;
  release: () => void;
  done: Promise<unknown>;
}

/**
 * Parks a dedicated connection holding the issuer row FOR NO KEY UPDATE:
 * strong enough to block the disable command's explicit issuer-row lock,
 * weak enough to let the mid-wait launch's INSERTs through (FK KEY SHARE
 * compatibility).
 */
function holdIssuerRow(issuerId: string): HeldIssuerLock {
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

/** Bounded liveness: resolve only when another backend is WAITING on `needle`. */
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

beforeAll(async () => {
  useFederatedCeiling();
  iso = await setupIsolatedTestDb({
    namespace: "integration-issuer-lifecycle",
    databaseUrl: resolveTestDbUrl(),
  });
  ctx = await buildTestApp(registerApiRouteModules, {
    databaseUrl: iso.databaseUrl,
    schemaName: iso.schemaName,
  });
  ctx.setNow(FIXED_NOW);
  sideConn = await createDatabase(iso.databaseUrl, iso.schemaName);
  observerConn = await createDatabase(iso.databaseUrl, iso.schemaName);
  insertConn = await createDatabase(iso.databaseUrl, iso.schemaName);
  courseId = randomUUID();
  await ctx.db.insert(schema.courses).values({
    id: courseId,
    organizationId: ctx.org.id,
    name: "Issuer Lifecycle Course",
    code: `ILC-${courseId.slice(0, 4)}`,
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

afterAll(async () => {
  ctx.setNow(null);
  await insertConn.sql.end();
  await observerConn.sql.end();
  await sideConn.sql.end();
  await ctx.cleanup();
  await iso.cleanup();
  restoreEnv();
}, 60_000);

describe("POST /integration/issuers/:issuerId/disable (D3.3, Acceptance 8)", () => {
  it("revokes every live session in the same transaction; the next protected request is 401 ADMISSION_SESSION_ENDED while the attempt stays in_progress", async () => {
    const issuer = await seedIssuer();
    const examId = await seedExam();
    const externalExamKey = await seedExamBinding({
      issuerId: issuer.issuerId,
      examId,
    });
    const profileId = await seedFederatedCandidate({
      issuerId: issuer.issuerId,
      subject: "disable-live-candidate",
      examId,
    });
    const grant = signGrant({
      issuerKey: issuer.issuerKey,
      subject: "disable-live-candidate",
      examKey: externalExamKey,
    });
    const launched = await launch(grant.token);
    expect(launched.statusCode, launched.body).toBe(200);
    const cookie = sessionCookieOf(launched);

    const started = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/start`,
      cookies: { [SESSION_COOKIE]: cookie },
    });
    expect(started.statusCode, started.body).toBe(201);
    const attemptId = started.json().id as string;

    const heartbeatBefore = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${attemptId}/heartbeat`,
      cookies: { [SESSION_COOKIE]: cookie },
    });
    expect(heartbeatBefore.statusCode, heartbeatBefore.body).toBe(200);

    const disabled = await disable(issuer.issuerId);
    expect(disabled.statusCode, disabled.body).toBe(200);

    const row = await issuerRow(issuer.issuerId);
    expect(row.status).toBe("disabled");
    expect(row.disabledKeyFingerprint).toBe(TRUST_FP);
    expect(row.disabledAt).not.toBeNull();
    expect(row.disabledBy).toBe(ctx.admin.id);

    expect(await liveSessionIdsOfIssuer(issuer.issuerId)).toHaveLength(0);
    const sessionRows = await ctx.db
      .select()
      .from(schema.admissionSessions)
      .where(
        and(
          eq(schema.admissionSessions.examId, examId),
          eq(schema.admissionSessions.candidateProfileId, profileId),
        ),
      );
    expect(sessionRows).toHaveLength(1);
    expect(sessionRows[0]!.revokedAt).not.toBeNull();

    const heartbeatAfter = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${attemptId}/heartbeat`,
      cookies: { [SESSION_COOKIE]: cookie },
    });
    expect(heartbeatAfter.statusCode, heartbeatAfter.body).toBe(401);
    expect(heartbeatAfter.json().error?.code).toBe("ADMISSION_SESSION_ENDED");

    // SI4: the revocation is not retroactive on the attempt (Acceptance 8).
    const attempts = await ctx.db
      .select()
      .from(schema.examAttempts)
      .where(eq(schema.examAttempts.id, attemptId));
    expect(attempts).toHaveLength(1);
    expect(attempts[0]!.status).toBe("in_progress");
    expect(attempts[0]!.submittedAt).toBeNull();

    const audits = await issuerAudits(
      "integration.issuer.disable",
      issuer.issuerId,
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]!.targetType).toBe("external_issuer");
    expect(audits[0]!.targetId).toBe(issuer.issuerId);
    expect(audits[0]!.metadata).toMatchObject({
      revokedSessionCount: 1,
      disabledKeyFingerprint: TRUST_FP,
    });
  });

  it(
    "revokes a launch that commits while the disable waits on the issuer row lock (READ COMMITTED, D3.3 :930-933/:939)",
    { timeout: 30_000 },
    async () => {
      const issuer = await seedIssuer();
      const examId = await seedExam();
      const externalExamKey = await seedExamBinding({
        issuerId: issuer.issuerId,
        examId,
      });
      await seedFederatedCandidate({
        issuerId: issuer.issuerId,
        subject: "rc-live-candidate",
        examId,
      });
      const midwaitProfileId = await seedFederatedCandidate({
        issuerId: issuer.issuerId,
        subject: "rc-midwait-candidate",
        examId,
      });

      // A live session minted BEFORE the disable even starts.
      const pre = signGrant({
        issuerKey: issuer.issuerKey,
        subject: "rc-live-candidate",
        examKey: externalExamKey,
      });
      const preRes = await launch(pre.token);
      expect(preRes.statusCode, preRes.body).toBe(200);

      const holder = holdIssuerRow(issuer.issuerId);
      await holder.locked.promise;
      const disablePromise = disable(issuer.issuerId);
      disablePromise.catch(() => undefined);
      let midToken: string;
      try {
        // The disable must queue on the held issuer row (D7 :1348).
        await waitForLockWait('from "external_issuers"');
        // While it waits, a launch COMMITS its grant evidence row and its
        // session (plain inserts: FK KEY SHARE is compatible with the FOR NO
        // KEY UPDATE hold). A REPEATABLE READ snapshot taken before this
        // commit would hide both rows from the batch revoke.
        const midGrant = await createLaunchGrantRepo(insertConn.db).insert(
          tenantCtx(),
          {
            issuerId: issuer.issuerId,
            jti: `jti-${randomUUID().replace(/-/g, "")}`,
            externalSubject: "rc-midwait-candidate",
            externalExamKey,
            examId,
            iat: FIXED_NOW,
            expiresAt: new Date(FIXED_NOW.getTime() + 120_000),
            consumedAt: FIXED_NOW,
          },
        );
        midToken = generateToken();
        await createAdmissionSessionRepo(insertConn.db).create(tenantCtx(), {
          examId,
          rosterEntryId: null,
          candidateProfileId: midwaitProfileId,
          tokenDigest: hashToken(midToken),
          issuedAt: FIXED_NOW,
          expiresAt: new Date(FIXED_NOW.getTime() + HOUR_MS),
          createdByCredentialId: null,
          launchGrantId: midGrant.id,
          boundAttemptId: null,
        });
      } finally {
        holder.release();
        await holder.done;
      }

      const response = await disablePromise;
      expect(response.statusCode, response.body).toBe(200);

      // BOTH sessions are gone — the pre-existing one AND the one committed
      // behind the disable's back.
      expect(await liveSessionIdsOfIssuer(issuer.issuerId)).toHaveLength(0);

      // The mid-wait session's very next protected request is 401
      // ADMISSION_SESSION_ENDED (D3.3 :935).
      const blocked = await ctx.app.inject({
        method: "POST",
        url: `/api/attempts/${examId}/start`,
        cookies: { [SESSION_COOKIE]: midToken },
      });
      expect(blocked.statusCode, blocked.body).toBe(401);
      expect(blocked.json().error?.code).toBe("ADMISSION_SESSION_ENDED");

      const audits = await issuerAudits(
        "integration.issuer.disable",
        issuer.issuerId,
      );
      expect(audits).toHaveLength(1);
      expect(audits[0]!.metadata).toMatchObject({ revokedSessionCount: 2 });
    },
  );

  it("refuses a second disable with a state conflict (409)", async () => {
    const issuer = await seedIssuer();
    const first = await disable(issuer.issuerId);
    expect(first.statusCode, first.body).toBe(200);
    const second = await disable(issuer.issuerId);
    expect(second.statusCode, second.body).toBe(409);
    expect(second.json().error?.code).toBe("RESOURCE_CONFLICT");
  });
});

describe("POST /integration/issuers/:issuerId/enable (D3.4 :959-963)", () => {
  it("refuses to re-enable the same key that was disabled (409) and a request without expectedKeyFingerprint is 400", async () => {
    const issuer = await seedIssuer();
    expect((await disable(issuer.issuerId)).statusCode).toBe(200);

    const missing = await ctx.app.inject({
      method: "POST",
      url: `/api/integration/issuers/${issuer.issuerId}/enable`,
      payload: {},
      ...adminCookies(),
    });
    expect(missing.statusCode, missing.body).toBe(400);

    const notRotated = await enable(issuer.issuerId, TRUST_FP);
    expect(notRotated.statusCode, notRotated.body).toBe(409);
    expect(notRotated.json().error?.code).toBe("RESOURCE_CONFLICT");
    expect((await issuerRow(issuer.issuerId)).status).toBe("disabled");
  });

  it("refuses a stale expectedKeyFingerprint even after rotation (409)", async () => {
    const issuer = await seedIssuer();
    expect((await disable(issuer.issuerId)).statusCode).toBe(200);
    const rotated = await keyRotate(issuer.issuerId, {
      publicKey: SECOND_PUBLIC,
      keyFingerprint: SECOND_FP,
    });
    expect(rotated.statusCode, rotated.body).toBe(200);

    const stale = await enable(issuer.issuerId, TRUST_FP);
    expect(stale.statusCode, stale.body).toBe(409);
    expect(stale.json().error?.code).toBe("RESOURCE_CONFLICT");
    expect((await issuerRow(issuer.issuerId)).status).toBe("disabled");
  });

  it("enables after rotation with the matching expectedKeyFingerprint and federation flows again", async () => {
    const issuer = await seedIssuer();
    const examId = await seedExam();
    const externalExamKey = await seedExamBinding({
      issuerId: issuer.issuerId,
      examId,
    });
    await seedFederatedCandidate({
      issuerId: issuer.issuerId,
      subject: "re-enable-candidate",
      examId,
    });
    expect((await disable(issuer.issuerId)).statusCode).toBe(200);
    expect(
      (
        await keyRotate(issuer.issuerId, {
          publicKey: SECOND_PUBLIC,
          keyFingerprint: SECOND_FP,
        })
      ).statusCode,
    ).toBe(200);

    const enabled = await enable(issuer.issuerId, SECOND_FP);
    expect(enabled.statusCode, enabled.body).toBe(200);
    expect((await issuerRow(issuer.issuerId)).status).toBe("enabled");
    expect(
      await issuerAudits("integration.issuer.enable", issuer.issuerId),
    ).toHaveLength(1);

    // A fresh grant under the NEW key launches again.
    const fresh = signGrant({
      issuerKey: issuer.issuerKey,
      subject: "re-enable-candidate",
      examKey: externalExamKey,
      privateKey: SECOND_PRIVATE,
    });
    const relaunched = await launch(fresh.token);
    expect(relaunched.statusCode, relaunched.body).toBe(200);
  });

  it("refuses to re-enable when the deployment ceiling dropped admission.federated (D11.1 :1835-1837)", async () => {
    const issuer = await seedIssuer();
    expect((await disable(issuer.issuerId)).statusCode).toBe(200);
    expect(
      (
        await keyRotate(issuer.issuerId, {
          publicKey: SECOND_PUBLIC,
          keyFingerprint: SECOND_FP,
        })
      ).statusCode,
    ).toBe(200);

    // Enabling is a NEW federated commitment (D11.1 :1835-1837): a
    // deployment that no longer admits the capability must refuse it, even
    // though disabling/rotating (not new commitments) stayed available.
    useDefaultCeiling();
    try {
      const refused = await enable(issuer.issuerId, SECOND_FP);
      expect(refused.statusCode, refused.body).toBe(400);
      expect(refused.json().error?.code).toBe("VALIDATION_ERROR");
      expect((await issuerRow(issuer.issuerId)).status).toBe("disabled");
    } finally {
      useFederatedCeiling();
    }
  });
});

describe("POST /integration/issuers/:issuerId/key-rotate (D3.4 :944-958, Acceptance 16)", () => {
  it("switches immediately by default: the old key stops verifying, no overlap window is kept, and the audit carries both fingerprints but no key material", async () => {
    const issuer = await seedIssuer();
    const examId = await seedExam();
    const externalExamKey = await seedExamBinding({
      issuerId: issuer.issuerId,
      examId,
    });
    await seedFederatedCandidate({
      issuerId: issuer.issuerId,
      subject: "rotate-default-candidate",
      examId,
    });
    // Sanity: the trust key verifies before the rotation.
    expect(
      (
        await launch(
          signGrant({
            issuerKey: issuer.issuerKey,
            subject: "rotate-default-candidate",
            examKey: externalExamKey,
          }).token,
        )
      ).statusCode,
    ).toBe(200);

    const rotated = await keyRotate(issuer.issuerId, {
      publicKey: SECOND_PUBLIC,
      keyFingerprint: SECOND_FP,
    });
    expect(rotated.statusCode, rotated.body).toBe(200);

    const row = await issuerRow(issuer.issuerId);
    expect(row.publicKey).toBe(SECOND_PUBLIC);
    expect(row.keyFingerprint).toBe(SECOND_FP);
    expect(row.previousPublicKey).toBeNull();
    expect(row.previousKeyExpiresAt).toBeNull();

    const staleGrant = signGrant({
      issuerKey: issuer.issuerKey,
      subject: "rotate-default-candidate",
      examKey: externalExamKey,
    });
    const staleRes = await launch(staleGrant.token);
    expect(staleRes.statusCode, staleRes.body).toBe(401);
    expect(staleRes.json().error?.code).toBe("LAUNCH_GRANT_INVALID");

    const freshGrant = signGrant({
      issuerKey: issuer.issuerKey,
      subject: "rotate-default-candidate",
      examKey: externalExamKey,
      privateKey: SECOND_PRIVATE,
    });
    const freshRes = await launch(freshGrant.token);
    expect(freshRes.statusCode, freshRes.body).toBe(200);

    const audits = await issuerAudits(
      "integration.issuer.key_rotate",
      issuer.issuerId,
    );
    expect(audits).toHaveLength(1);
    const metadata = audits[0]!.metadata as Record<string, unknown>;
    expect(metadata).toMatchObject({
      issuerId: issuer.issuerId,
      previousKeyFingerprint: TRUST_FP,
      keyFingerprint: SECOND_FP,
    });
    // The audit ledger must never carry key material (D3.4 :946-948).
    expect(JSON.stringify(metadata)).not.toContain("BEGIN");
    expect(JSON.stringify(metadata)).not.toContain("PRIVATE");
  });

  it("keeps an explicit overlap window: the old key still verifies and the window length rides the audit", async () => {
    const issuer = await seedIssuer();
    const examId = await seedExam();
    const externalExamKey = await seedExamBinding({
      issuerId: issuer.issuerId,
      examId,
    });
    await seedFederatedCandidate({
      issuerId: issuer.issuerId,
      subject: "rotate-window-candidate",
      examId,
    });

    const rotated = await keyRotate(issuer.issuerId, {
      publicKey: SECOND_PUBLIC,
      keyFingerprint: SECOND_FP,
      overlapSeconds: 3_600,
    });
    expect(rotated.statusCode, rotated.body).toBe(200);

    const row = await issuerRow(issuer.issuerId);
    expect(row.publicKey).toBe(SECOND_PUBLIC);
    expect(row.previousPublicKey).toBe(TRUST_PUBLIC);
    expect(row.previousKeyExpiresAt?.getTime()).toBe(
      FIXED_NOW.getTime() + 3_600_000,
    );

    // The windowed key keeps admitting launches (D4.2 step 5's retry).
    const windowedGrant = signGrant({
      issuerKey: issuer.issuerKey,
      subject: "rotate-window-candidate",
      examKey: externalExamKey,
    });
    const windowedRes = await launch(windowedGrant.token);
    expect(windowedRes.statusCode, windowedRes.body).toBe(200);

    const audits = await issuerAudits(
      "integration.issuer.key_rotate",
      issuer.issuerId,
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]!.metadata).toMatchObject({
      previousKeyFingerprint: TRUST_FP,
      keyFingerprint: SECOND_FP,
      overlapSeconds: 3_600,
    });
  });

  it("refuses an overlap window beyond 24 hours (400) and accepts exactly 24 hours", async () => {
    const issuer = await seedIssuer();

    const tooLong = await keyRotate(issuer.issuerId, {
      publicKey: SECOND_PUBLIC,
      keyFingerprint: SECOND_FP,
      overlapSeconds: 24 * 3_600 + 1,
    });
    expect(tooLong.statusCode, tooLong.body).toBe(400);
    expect(tooLong.json().error?.code).toBe("VALIDATION_ERROR");
    // The refusal left the trust root untouched.
    const untouched = await issuerRow(issuer.issuerId);
    expect(untouched.keyFingerprint).toBe(TRUST_FP);
    expect(untouched.previousPublicKey).toBeNull();

    const boundary = await keyRotate(issuer.issuerId, {
      publicKey: SECOND_PUBLIC,
      keyFingerprint: SECOND_FP,
      overlapSeconds: 24 * 3_600,
    });
    expect(boundary.statusCode, boundary.body).toBe(200);
    expect((await issuerRow(issuer.issuerId)).previousPublicKey).toBe(
      TRUST_PUBLIC,
    );
  });

  it("a default rotation terminates an open overlap window: the windowed key stops verifying (Acceptance 16 early termination)", async () => {
    const issuer = await seedIssuer();
    const examId = await seedExam();
    const externalExamKey = await seedExamBinding({
      issuerId: issuer.issuerId,
      examId,
    });
    await seedFederatedCandidate({
      issuerId: issuer.issuerId,
      subject: "rotate-terminate-candidate",
      examId,
    });

    expect(
      (
        await keyRotate(issuer.issuerId, {
          publicKey: SECOND_PUBLIC,
          keyFingerprint: SECOND_FP,
          overlapSeconds: 3_600,
        })
      ).statusCode,
    ).toBe(200);
    // The windowed (trust) key still verifies while the window is open.
    const windowed = signGrant({
      issuerKey: issuer.issuerKey,
      subject: "rotate-terminate-candidate",
      examKey: externalExamKey,
    });
    expect((await launch(windowed.token)).statusCode).toBe(200);

    expect(
      (
        await keyRotate(issuer.issuerId, {
          publicKey: THIRD_PUBLIC,
          keyFingerprint: THIRD_FP,
        })
      ).statusCode,
    ).toBe(200);

    const row = await issuerRow(issuer.issuerId);
    expect(row.publicKey).toBe(THIRD_PUBLIC);
    expect(row.previousPublicKey).toBeNull();
    expect(row.previousKeyExpiresAt).toBeNull();

    // Early termination is immediate: the windowed key is untrusted again.
    const afterTerminate = await launch(windowed.token);
    expect(afterTerminate.statusCode, afterTerminate.body).toBe(401);
    expect(afterTerminate.json().error?.code).toBe("LAUNCH_GRANT_INVALID");
    const current = signGrant({
      issuerKey: issuer.issuerKey,
      subject: "rotate-terminate-candidate",
      examKey: externalExamKey,
      privateKey: THIRD_PRIVATE,
    });
    expect((await launch(current.token)).statusCode).toBe(200);
  });

  it("refuses an algorithm change while an overlap window is open (409) and allows it once the window is cleared", async () => {
    const issuer = await seedIssuer();
    expect(
      (
        await keyRotate(issuer.issuerId, {
          publicKey: SECOND_PUBLIC,
          keyFingerprint: SECOND_FP,
          overlapSeconds: 3_600,
        })
      ).statusCode,
    ).toBe(200);

    const esAttempt = await keyRotate(issuer.issuerId, {
      algorithm: "ES256",
      publicKey: ES_PUBLIC,
      keyFingerprint: ES_FP,
    });
    expect(esAttempt.statusCode, esAttempt.body).toBe(409);
    expect(esAttempt.json().error?.code).toBe("RESOURCE_CONFLICT");
    const untouched = await issuerRow(issuer.issuerId);
    expect(untouched.algorithm).toBe("RS256");
    expect(untouched.keyFingerprint).toBe(SECOND_FP);

    // Clear the window with a default rotation, then the algorithm change goes through.
    expect(
      (
        await keyRotate(issuer.issuerId, {
          publicKey: THIRD_PUBLIC,
          keyFingerprint: THIRD_FP,
        })
      ).statusCode,
    ).toBe(200);
    const esOk = await keyRotate(issuer.issuerId, {
      algorithm: "ES256",
      publicKey: ES_PUBLIC,
      keyFingerprint: ES_FP,
    });
    expect(esOk.statusCode, esOk.body).toBe(200);
    const row = await issuerRow(issuer.issuerId);
    expect(row.algorithm).toBe("ES256");
    expect(row.keyFingerprint).toBe(ES_FP);
    expect(row.previousPublicKey).toBeNull();
  });
});
