import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createPublicKey,
  createSign,
  generateKeyPairSync,
  randomUUID,
} from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { FastifyPluginAsync } from "fastify";
import { hashToken } from "@exam/auth/tokens";
import { hashPassword } from "@exam/auth/password";
import { signJWT } from "@exam/auth/session";
import { createExternalIssuerRepo } from "@exam/db/repository/externalIssuerRepo";
import { createExternalExamBindingRepo } from "@exam/db/repository/externalExamBindingRepo";
import { createExternalIdentityBindingRepo } from "@exam/db/repository/externalIdentityBindingRepo";
import { createCandidateRepo } from "@exam/db/repository/candidateRepo";
import { createLaunchGrantRepo } from "@exam/db/repository/launchGrantRepo";
import { createAdmissionSessionRepo } from "@exam/db/repository/admissionSessionRepo";
import { schema } from "@exam/db/schema/pg";
import { createDatabase } from "@exam/db/database";
import { setupIsolatedTestDb } from "@exam/db/testIsolation";
import { resolveTestDbUrl } from "@exam/db/testDb";
import type { RequestContext } from "@exam/domain";
import {
  getRuntimeConfig,
  resetRuntimeConfigForTest,
} from "../../config/runtimeConfig.js";
import { resetResolvedProductConfigurationForTest } from "../../product/compositionRoot.js";
import { buildTestApp } from "../testHelpers.js";
import type { TestContext } from "../testHelpers.js";
import { registerApiRouteModules } from "../registerApiRouteModules.js";
import { createDeferred, type Deferred } from "../../testing/barrier.js";

/**
 * Integration admin surface (ADR-031 D3.2/D5.1/D5.2/D12, #645 C4.5): the
 * operator-facing federated integration commands — issuer create/update/JIT,
 * the deployment integration read surface (audience and result-signing
 * halves), exam binding
 * create/update/revoke, account-less candidate provision, identity
 * bind/unbind, and the two-step privileged rebind.
 *
 * RED: routes/integrationAdmin.ts does not exist and nothing is mounted in
 * registerApiRouteModules, so every command below fails today with the
 * canonical unmatched-request 404. The assertions are the command contracts
 * the green implementation must satisfy.
 */

const ORIGINAL_PRESET = process.env.PRODUCT_PRESET;
const ORIGINAL_APPEND = process.env.PRODUCT_CAPABILITIES_APPEND;
const ORIGINAL_AUDIENCE = process.env.FEDERATION_AUDIENCE;
const ORIGINAL_RESULT_SIGNING_KEY =
  process.env.EXTERNAL_RESULT_SIGNING_PRIVATE_KEY;
const ORIGINAL_RESULT_SIGNING_ALG =
  process.env.EXTERNAL_RESULT_SIGNING_ALGORITHM;
const ORIGINAL_RESULT_SIGNING_KID = process.env.EXTERNAL_RESULT_SIGNING_KID;

const FIXED_NOW = new Date("2026-06-01T09:00:00.000Z");
const HOUR_MS = 60 * 60 * 1_000;
const AUDIENCE = "integration-admin.exam.internal";

const KEY_PAIR = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PRIVATE_PEM = KEY_PAIR.privateKey.export({
  type: "pkcs8",
  format: "pem",
}) as string;
const PUBLIC_PEM = KEY_PAIR.publicKey.export({
  type: "spki",
  format: "pem",
}) as string;
// Throwaway deployment result-signing key for the external-result ceiling
// cases (the signing leaves are required once integration.external_result is
// appended; the key never leaves this test process).
const RESULT_SIGNING_KEY_PAIR = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});
const RESULT_SIGNING_PRIVATE_PEM = RESULT_SIGNING_KEY_PAIR.privateKey.export({
  type: "pkcs8",
  format: "pem",
}) as string;
const OTHER_KEY_PAIR = generateKeyPairSync("rsa", { modulusLength: 2048 });
const OTHER_PUBLIC_PEM = OTHER_KEY_PAIR.publicKey.export({
  type: "spki",
  format: "pem",
}) as string;

let iso: Awaited<ReturnType<typeof setupIsolatedTestDb>>;
let ctx: TestContext;
// The isolated-schema handle pins max:1 — parked transactions, the liveness
// observer and mid-wait committed writes each need their own connection.
let sideConn: Awaited<ReturnType<typeof createDatabase>>;
let observerConn: Awaited<ReturnType<typeof createDatabase>>;
let insertConn: Awaited<ReturnType<typeof createDatabase>>;
let courseId: string;
let reviewerToken: string;
let teacherToken: string;
let otherOrgId: string;
let otherOrgProfileId: string;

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

/**
 * The full external-result ceiling: `integration.external_result` appended on
 * top of the file-default set. Appending the capability makes the three
 * result-signing leaves REQUIRED at config resolution (D3.1 fail-closed), so
 * this helper sets them too — the private key is a throwaway in-test RSA key.
 */
function useExternalResultCeiling(): void {
  process.env.PRODUCT_CAPABILITIES_APPEND =
    "admission.roster,attempt.single_device,admission.provisional,admission.federated,integration.external_result";
  process.env.FEDERATION_AUDIENCE = AUDIENCE;
  process.env.EXTERNAL_RESULT_SIGNING_PRIVATE_KEY = RESULT_SIGNING_PRIVATE_PEM;
  process.env.EXTERNAL_RESULT_SIGNING_ALGORITHM = "RS256";
  process.env.EXTERNAL_RESULT_SIGNING_KID = "integration-admin-result-key";
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
}

function useDefaultCeiling(): void {
  delete process.env.PRODUCT_CAPABILITIES_APPEND;
  delete process.env.PRODUCT_PRESET;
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
  if (ORIGINAL_RESULT_SIGNING_KEY === undefined)
    delete process.env.EXTERNAL_RESULT_SIGNING_PRIVATE_KEY;
  else
    process.env.EXTERNAL_RESULT_SIGNING_PRIVATE_KEY =
      ORIGINAL_RESULT_SIGNING_KEY;
  if (ORIGINAL_RESULT_SIGNING_ALG === undefined)
    delete process.env.EXTERNAL_RESULT_SIGNING_ALGORITHM;
  else
    process.env.EXTERNAL_RESULT_SIGNING_ALGORITHM = ORIGINAL_RESULT_SIGNING_ALG;
  if (ORIGINAL_RESULT_SIGNING_KID === undefined)
    delete process.env.EXTERNAL_RESULT_SIGNING_KID;
  else process.env.EXTERNAL_RESULT_SIGNING_KID = ORIGINAL_RESULT_SIGNING_KID;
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

function reviewerCookies() {
  return { cookies: { "auth-token": reviewerToken } };
}

function teacherCookies() {
  return { cookies: { "auth-token": teacherToken } };
}

async function seedExam(
  overrides: {
    status?: string;
    requireRosterAdmission?: boolean;
    openAtFuture?: boolean;
  } = {},
): Promise<string> {
  const id = randomUUID();
  const now = FIXED_NOW;
  await ctx.db.insert(schema.exams).values({
    id,
    organizationId: ctx.org.id,
    title: `Integration Admin ${id.slice(0, 4)}`,
    description: "",
    courseId,
    status: overrides.status ?? "published",
    timingMode: "timed_window",
    durationMinutes: 60,
    openAt: overrides.openAtFuture
      ? new Date(now.getTime() + 10 * 60_000)
      : new Date(now.getTime() - 60_000),
    closeAt: new Date(now.getTime() + 24 * HOUR_MS),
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

async function seedIssuer(): Promise<IssuerFixture> {
  const issuerKey = `upstream-${randomUUID().slice(0, 12)}`;
  const issuer = await createExternalIssuerRepo(ctx.db).create(tenantCtx(), {
    issuerKey,
    displayName: `Upstream ${issuerKey.slice(-4)}`,
    algorithm: "RS256",
    publicKey: PUBLIC_PEM,
    keyFingerprint: hashToken(PUBLIC_PEM),
  });
  return { issuerId: issuer.id, issuerKey };
}

async function seedFederatedProfile(): Promise<string> {
  const profile = await createCandidateRepo(ctx.db).createUnboundProfile(
    tenantCtx(),
    { source: "federated", now: FIXED_NOW },
  );
  return profile.id;
}

async function seedIdentityBinding(input: {
  issuerId: string;
  subject?: string;
  profileId?: string;
}): Promise<{ bindingId: string; subject: string; profileId: string }> {
  const subject = input.subject ?? `subject-${randomUUID().slice(0, 10)}`;
  const profileId = input.profileId ?? (await seedFederatedProfile());
  const binding = await createExternalIdentityBindingRepo(ctx.db).create(
    tenantCtx(),
    {
      issuerId: input.issuerId,
      externalSubject: subject,
      candidateProfileId: profileId,
      origin: "staff",
      createdBy: ctx.admin.id,
    },
  );
  return { bindingId: binding.id, subject, profileId };
}

async function seedExamBinding(input: {
  issuerId: string;
  examId: string;
  externalExamKey?: string;
}): Promise<{ bindingId: string; externalExamKey: string }> {
  const externalExamKey =
    input.externalExamKey ?? `exam-key-${randomUUID().slice(0, 8)}`;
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
  return { bindingId: binding.id, externalExamKey };
}

/**
 * Seeds a consumed LaunchGrant + a live federated admission session directly
 * (the evidence rows a revoke must NOT retroactively touch, D5.2 :1175).
 */
async function seedFederatedSession(input: {
  issuerId: string;
  examId: string;
  profileId: string;
  externalSubject: string;
  externalExamKey: string;
}): Promise<string> {
  const grant = await createLaunchGrantRepo(ctx.db).insert(tenantCtx(), {
    issuerId: input.issuerId,
    jti: `jti-${randomUUID().replace(/-/g, "")}`,
    externalSubject: input.externalSubject,
    externalExamKey: input.externalExamKey,
    examId: input.examId,
    iat: FIXED_NOW,
    expiresAt: new Date(FIXED_NOW.getTime() + 120_000),
    consumedAt: FIXED_NOW,
  });
  const token = hashToken(`seeded-session-${randomUUID()}`);
  const session = await createAdmissionSessionRepo(ctx.db).create(tenantCtx(), {
    examId: input.examId,
    rosterEntryId: null,
    candidateProfileId: input.profileId,
    tokenDigest: token,
    issuedAt: FIXED_NOW,
    expiresAt: new Date(FIXED_NOW.getTime() + HOUR_MS),
    createdByCredentialId: null,
    launchGrantId: grant.id,
    boundAttemptId: null,
  });
  return session.id;
}

/** Issues + redeems a provisional ticket: returns the consumed ticket plaintext and the profile it minted. */
async function seedProvisionalTarget(examId: string): Promise<{
  profileId: string;
  ticket: string;
  credentialId: string;
}> {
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
  const ticket = issue.json().token as string;
  const redeem = await ctx.app.inject({
    method: "POST",
    url: "/api/admission-sessions/redeem",
    payload: { token: ticket },
  });
  expect(redeem.statusCode, redeem.body).toBe(200);
  const session = (
    await ctx.db
      .select()
      .from(schema.admissionSessions)
      .where(eq(schema.admissionSessions.examId, examId))
  )[0]!;
  return { profileId: session.candidateProfileId, ticket, credentialId };
}

async function auditRows(action: string) {
  return ctx.db
    .select()
    .from(schema.auditLogs)
    .where(eq(schema.auditLogs.action, action));
}

async function integrationAuditCount(): Promise<number> {
  const rows = await ctx.db
    .select({ count: sql<number>`count(*)::int` })
    .from(schema.auditLogs)
    .where(sql`${schema.auditLogs.action} like 'integration.%'`);
  return rows[0]!.count;
}

function createIssuerPayload(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    issuerKey: `create-${randomUUID().slice(0, 12)}`,
    displayName: "Integration Admin Upstream",
    algorithm: "RS256",
    publicKey: PUBLIC_PEM,
    keyFingerprint: hashToken(PUBLIC_PEM),
    ...overrides,
  };
}

function createIssuer(payload: Record<string, unknown>) {
  return ctx.app.inject({
    method: "POST",
    url: "/api/integration/issuers",
    payload,
    ...adminCookies(),
  });
}

interface HeldIssuerLock {
  locked: Deferred<void>;
  release: () => void;
  done: Promise<unknown>;
}

/**
 * Parks a dedicated connection holding the issuer row FOR NO KEY UPDATE:
 * strong enough to block the command's explicit issuer-row lock, weak enough
 * to let an independent INSERT/UPDATE through (FK KEY SHARE compatibility) —
 * the discriminator the claim × exam-row precedent established.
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

const routePlugin: FastifyPluginAsync = registerApiRouteModules;

beforeAll(async () => {
  useFederatedCeiling();
  iso = await setupIsolatedTestDb({
    namespace: "integration-admin",
    databaseUrl: resolveTestDbUrl(),
  });
  ctx = await buildTestApp(routePlugin, {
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
    name: "Integration Admin Course",
    code: `IAC-${courseId.slice(0, 4)}`,
    description: "",
    createdAt: FIXED_NOW,
    updatedAt: FIXED_NOW,
  });

  // A second active Admin (the rebind REVIEWER — the review identity is
  // resolved from the authenticated context, never from a request field,
  // D3.2 :901-903) and a staff role account that holds no integration
  // capability (the 403 probes).
  const now = FIXED_NOW;
  const reviewerId = crypto.randomUUID();
  const teacherId = crypto.randomUUID();
  await ctx.db.insert(schema.users).values([
    {
      id: reviewerId,
      organizationId: ctx.org.id,
      username: `integration-reviewer-${reviewerId.slice(0, 8)}`,
      passwordHash: await hashPassword("reviewer-pass-1"),
      name: "Integration Reviewer",
      role: "Admin",
      isActive: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: teacherId,
      organizationId: ctx.org.id,
      username: `integration-teacher-${teacherId.slice(0, 8)}`,
      passwordHash: await hashPassword("teacher-pass-1"),
      name: "Integration Teacher",
      role: "Teacher",
      isActive: true,
      createdAt: now,
      updatedAt: now,
    },
  ]);
  await ctx.db.insert(schema.userRoleAssignments).values([
    {
      id: crypto.randomUUID(),
      organizationId: ctx.org.id,
      userId: reviewerId,
      role: "Admin" as never,
      isPrimary: true,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: crypto.randomUUID(),
      organizationId: ctx.org.id,
      userId: teacherId,
      role: "Teacher" as never,
      isPrimary: true,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    },
  ]);
  reviewerToken = signJWT(
    {
      actorId: reviewerId,
      role: "Admin",
      organizationId: ctx.org.id,
      authEpoch: 0,
    },
    getRuntimeConfig().authSecret.jwtSecret,
  );
  teacherToken = signJWT(
    {
      actorId: teacherId,
      role: "Teacher",
      organizationId: ctx.org.id,
      authEpoch: 0,
    },
    getRuntimeConfig().authSecret.jwtSecret,
  );

  // A second organization with one candidate profile: every cross-org
  // target must 404, never leak (D3.2 :921).
  otherOrgId = crypto.randomUUID();
  await ctx.db.insert(schema.organizations).values({
    id: otherOrgId,
    name: "Integration Other Org",
    displayName: "Integration Other Org",
    slug: `integration-other-${otherOrgId.slice(0, 8)}`,
    createdAt: now,
    updatedAt: now,
  });
  otherOrgProfileId = crypto.randomUUID();
  await ctx.db.insert(schema.candidateProfiles).values({
    id: otherOrgProfileId,
    organizationId: otherOrgId,
    userId: null,
    fields: {},
    source: "federated",
    createdAt: now,
    updatedAt: now,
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

describe("issuer management commands (D3.2 :876-923)", () => {
  it(
    "creates an issuer from a consistent trust root with a same-transaction audit",
    { timeout: 20_000 },
    async () => {
      // Configuring a webhook endpoint is a NEW integration.external_result
      // commitment (D11.1 :1817-1820), so this create carries the full
      // external-result ceiling; the issuer itself only needs
      // admission.federated (pinned by the ceiling-refusal case below).
      useExternalResultCeiling();
      try {
        const payload = createIssuerPayload({
          webhookEndpointUrl: "https://upstream.example.com/exam-events",
        });
        const created = await createIssuer(payload);
        expect(created.statusCode, created.body).toBe(201);
        const body = created.json();
        const rows = await ctx.db
          .select()
          .from(schema.externalIssuers)
          .where(eq(schema.externalIssuers.id, body.id));
        expect(rows).toHaveLength(1);
        const row = rows[0]!;
        expect(row.issuerKey).toBe(payload.issuerKey);
        expect(row.status).toBe("enabled");
        expect(row.allowJit).toBe(false);
        expect(row.algorithm).toBe("RS256");
        expect(row.keyFingerprint).toBe(hashToken(payload.publicKey as string));
        expect(row.webhookEndpointUrl).toBe(payload.webhookEndpointUrl);

        await ctx.drainAuditWritesStrict();
        const audits = await auditRows("integration.issuer.create");
        const ours = audits.filter((entry) => entry.targetId === body.id);
        expect(ours).toHaveLength(1);
        expect(ours[0]!.actorId).toBe(ctx.admin.id);
      } finally {
        useFederatedCeiling();
      }
    },
  );

  it("rejects a public key that does not parse for the algorithm (400)", async () => {
    const created = await createIssuer(
      createIssuerPayload({
        publicKey: "-----BEGIN NOT A KEY-----\nZm9v\n-----END NOT A KEY-----",
        keyFingerprint: hashToken(
          "-----BEGIN NOT A KEY-----\nZm9v\n-----END NOT A KEY-----",
        ),
      }),
    );
    expect(created.statusCode, created.body).toBe(400);
    expect(created.json().error.code).toBe("VALIDATION_ERROR");
  });

  it("rejects a key_fingerprint that does not match the public key (400)", async () => {
    const created = await createIssuer(
      createIssuerPayload({ keyFingerprint: hashToken(OTHER_PUBLIC_PEM) }),
    );
    expect(created.statusCode, created.body).toBe(400);
    expect(created.json().error.code).toBe("VALIDATION_ERROR");
  });

  it("rejects a webhook endpoint that is not an absolute http(s) URL (400)", async () => {
    for (const bad of [
      "ftp://upstream.example.com/hook",
      "/relative/path",
      "upstream.example.com/hook",
    ]) {
      const created = await createIssuer(
        createIssuerPayload({ webhookEndpointUrl: bad }),
      );
      expect(created.statusCode, `${bad}: ${created.body}`).toBe(400);
    }
  });

  it("rejects a webhook endpoint carrying userinfo or a fragment (400)", async () => {
    for (const bad of [
      "https://user:pass@upstream.example.com/hook",
      "https://upstream.example.com/hook#fragment",
    ]) {
      const created = await createIssuer(
        createIssuerPayload({ webhookEndpointUrl: bad }),
      );
      expect(created.statusCode, `${bad}: ${created.body}`).toBe(400);
    }
  });

  it("rejects a duplicate issuer_key with 409", async () => {
    const issuerKey = `dup-${randomUUID().slice(0, 12)}`;
    const first = await createIssuer(createIssuerPayload({ issuerKey }));
    expect(first.statusCode, first.body).toBe(201);
    const second = await createIssuer(createIssuerPayload({ issuerKey }));
    expect(second.statusCode, second.body).toBe(409);
  });

  it("updates display name and webhook endpoint through the same validation point", async () => {
    // The webhook reconfiguration is a NEW integration.external_result
    // commitment (D11.1 :1817-1820); renaming alone stays available under any
    // ceiling (R2).
    useExternalResultCeiling();
    try {
      const issuer = await seedIssuer();
      const updated = await ctx.app.inject({
        method: "PATCH",
        url: `/api/integration/issuers/${issuer.issuerId}`,
        payload: {
          displayName: "Renamed Upstream",
          webhookEndpointUrl: "https://upstream.example.com/v2/events",
        },
        ...adminCookies(),
      });
      expect(updated.statusCode, updated.body).toBe(200);
      const rows = await ctx.db
        .select()
        .from(schema.externalIssuers)
        .where(eq(schema.externalIssuers.id, issuer.issuerId));
      expect(rows[0]!.displayName).toBe("Renamed Upstream");
      expect(rows[0]!.webhookEndpointUrl).toBe(
        "https://upstream.example.com/v2/events",
      );

      await ctx.drainAuditWritesStrict();
      const audits = await auditRows("integration.issuer.update");
      expect(
        audits.some((entry) => entry.targetId === issuer.issuerId),
        "issuer update must carry its own audit row",
      ).toBe(true);

      const invalid = await ctx.app.inject({
        method: "PATCH",
        url: `/api/integration/issuers/${issuer.issuerId}`,
        payload: { webhookEndpointUrl: "https://evil@example.com/hook" },
        ...adminCookies(),
      });
      expect(invalid.statusCode, invalid.body).toBe(400);
    } finally {
      useFederatedCeiling();
    }
  });

  it("grants and revokes issuer-level JIT with before/after metadata (D3.2 :887)", async () => {
    const issuer = await seedIssuer();
    const grant = await ctx.app.inject({
      method: "PUT",
      url: `/api/integration/issuers/${issuer.issuerId}/jit`,
      payload: { allowJit: true },
      ...adminCookies(),
    });
    expect(grant.statusCode, grant.body).toBe(200);
    const rows = await ctx.db
      .select()
      .from(schema.externalIssuers)
      .where(eq(schema.externalIssuers.id, issuer.issuerId));
    expect(rows[0]!.allowJit).toBe(true);

    await ctx.drainAuditWritesStrict();
    const audits = await auditRows("integration.issuer.update").then((list) =>
      list.filter((entry) => entry.targetId === issuer.issuerId),
    );
    expect(audits).toHaveLength(1);
    const metadata = audits[0]!.metadata as Record<string, unknown>;
    expect(metadata).toMatchObject({ previousAllowJit: false, allowJit: true });

    const revoke = await ctx.app.inject({
      method: "PUT",
      url: `/api/integration/issuers/${issuer.issuerId}/jit`,
      payload: { allowJit: false },
      ...adminCookies(),
    });
    expect(revoke.statusCode, revoke.body).toBe(200);
    const after = await ctx.db
      .select()
      .from(schema.externalIssuers)
      .where(eq(schema.externalIssuers.id, issuer.issuerId));
    expect(after[0]!.allowJit).toBe(false);
  });

  it("refuses issuer creation when the ceiling omits admission.federated (D3.2 :912-915)", async () => {
    useDefaultCeiling();
    try {
      const created = await createIssuer(createIssuerPayload());
      expect(created.statusCode, created.body).toBe(400);
      expect(created.json().error.code).toBe("VALIDATION_ERROR");
      expect(created.json().error.details).toMatchObject({
        capability: "admission.federated",
      });
    } finally {
      useFederatedCeiling();
    }
  });
});

describe("external result webhook ceiling (D11.1 :1817-1820, #645 PR-5)", () => {
  // ADR-031 D11.1: configuring an issuer's webhook_endpoint_url is a NEW
  // product commitment under `integration.external_result`, so the write
  // guard joins the authoritative admissionCapabilityGuard family (the same
  // same-shaped assert discipline as roster/provisional/federated) and both
  // issuer write paths consume it beside their existing family calls. The
  // deployment ceiling is deployment-level (not an actor permission): a
  // ceiling that omits the capability refuses the configuration even for a
  // full-permission Admin, naming the capability.
  it(
    "refuses webhook endpoint configuration when the ceiling omits integration.external_result (create and PATCH)",
    { timeout: 20_000 },
    async () => {
      // The file-default ceiling admits admission.federated but NOT
      // integration.external_result — registration alone never widens
      // behavior (EXSEM-19).
      useFederatedCeiling();
      try {
        const created = await createIssuer(
          createIssuerPayload({
            webhookEndpointUrl: "https://upstream.example.com/exam-events",
          }),
        );
        expect(created.statusCode, created.body).toBe(400);
        expect(created.json().error.code).toBe("VALIDATION_ERROR");
        expect(created.json().error.details).toMatchObject({
          capability: "integration.external_result",
        });

        // PATCH carries the same commitment through the same guard family.
        const issuer = await seedIssuer();
        const patched = await ctx.app.inject({
          method: "PATCH",
          url: `/api/integration/issuers/${issuer.issuerId}`,
          payload: {
            webhookEndpointUrl: "https://upstream.example.com/exam-events",
          },
          ...adminCookies(),
        });
        expect(patched.statusCode, patched.body).toBe(400);
        expect(patched.json().error.code).toBe("VALIDATION_ERROR");
        expect(patched.json().error.details).toMatchObject({
          capability: "integration.external_result",
        });
        const rows = await ctx.db
          .select()
          .from(schema.externalIssuers)
          .where(eq(schema.externalIssuers.id, issuer.issuerId));
        expect(rows[0]!.webhookEndpointUrl).toBeNull();
      } finally {
        useFederatedCeiling();
      }
    },
  );

  it("admits webhook endpoint configuration once the ceiling admits integration.external_result", async () => {
    useExternalResultCeiling();
    try {
      const created = await createIssuer(
        createIssuerPayload({
          webhookEndpointUrl: "https://upstream.example.com/exam-events",
        }),
      );
      expect(created.statusCode, created.body).toBe(201);
      expect(created.json().webhookEndpointUrl).toBe(
        "https://upstream.example.com/exam-events",
      );
    } finally {
      useFederatedCeiling();
    }
  });
});

describe("deployment integration info read surface (D3.2 :896)", () => {
  it("returns the federation audience and writes no audit row", async () => {
    const before = await integrationAuditCount();
    const read = await ctx.app.inject({
      method: "GET",
      url: "/api/integration/deployment",
      ...adminCookies(),
    });
    expect(read.statusCode, read.body).toBe(200);
    expect(read.json()).toMatchObject({ federationAudience: AUDIENCE });
    expect(await integrationAuditCount()).toBe(before);
  });

  it("is gated by IntegrationIssuerManage (401 anonymous, 403 staff)", async () => {
    const anonymous = await ctx.app.inject({
      method: "GET",
      url: "/api/integration/deployment",
    });
    expect(anonymous.statusCode).toBe(401);

    const teacher = await ctx.app.inject({
      method: "GET",
      url: "/api/integration/deployment",
      ...teacherCookies(),
    });
    expect(teacher.statusCode, teacher.body).toBe(403);
  });

  it("exposes the result signing public key, algorithm and kid under the external-result ceiling", async () => {
    useExternalResultCeiling();
    try {
      const read = await ctx.app.inject({
        method: "GET",
        url: "/api/integration/deployment",
        ...adminCookies(),
      });
      expect(read.statusCode, read.body).toBe(200);
      const body = read.json();
      // D8.5 :1680-1681: the upstream integration selects the verification
      // key by kid out of its trusted public-key set, so the operator must
      // be able to read the public key, algorithm and kid out of the
      // product to hand them upstream.
      expect(body.resultSigning).toMatchObject({
        alg: "RS256",
        kid: "integration-admin-result-key",
      });
      expect(typeof body.resultSigning?.publicKey).toBe("string");
      // The exposed key must parse and be the exact public counterpart of
      // the configured signing private key (derived at read time from the
      // same configured material), and the response must never carry the
      // private half (D12 :1957-1961).
      const parsed = createPublicKey(body.resultSigning.publicKey);
      const exposedDer = parsed.export({ type: "spki", format: "der" });
      const expectedDer = createPublicKey(RESULT_SIGNING_PRIVATE_PEM).export({
        type: "spki",
        format: "der",
      });
      expect(Buffer.compare(exposedDer as Buffer, expectedDer as Buffer)).toBe(
        0,
      );
      const serialized = JSON.stringify(body);
      expect(serialized).not.toContain(RESULT_SIGNING_PRIVATE_PEM.trim());
      expect(serialized).not.toContain("PRIVATE KEY");
    } finally {
      useFederatedCeiling();
    }
  });

  it("returns resultSigning null without the external-result ceiling", async () => {
    // The route stays usable for deployments that never appended the
    // capability: no result-signing configuration exists, so the additive
    // field is null rather than an error.
    useFederatedCeiling();
    const read = await ctx.app.inject({
      method: "GET",
      url: "/api/integration/deployment",
      ...adminCookies(),
    });
    expect(read.statusCode, read.body).toBe(200);
    expect(read.json().resultSigning).toBeNull();
  });
});

describe("exam binding commands (D5.2 :1147-1183)", () => {
  it("creates an exam binding and audits it", async () => {
    const issuer = await seedIssuer();
    const examId = await seedExam();
    const externalExamKey = `exam-key-${randomUUID().slice(0, 8)}`;
    const created = await ctx.app.inject({
      method: "POST",
      url: `/api/integration/issuers/${issuer.issuerId}/exam-bindings`,
      payload: { externalExamKey, examId, allowJitEnrollment: false },
      ...adminCookies(),
    });
    expect(created.statusCode, created.body).toBe(201);
    const body = created.json();
    expect(body).toMatchObject({
      externalExamKey,
      examId,
      allowJitEnrollment: false,
      status: "active",
    });

    await ctx.drainAuditWritesStrict();
    const audits = await auditRows("integration.exam_binding.create");
    expect(audits.some((entry) => entry.targetId === body.id)).toBe(true);
  });

  it("rejects creation for a draft exam (409)", async () => {
    const issuer = await seedIssuer();
    const examId = await seedExam({ status: "draft" });
    const created = await ctx.app.inject({
      method: "POST",
      url: `/api/integration/issuers/${issuer.issuerId}/exam-bindings`,
      payload: { externalExamKey: `k-${randomUUID().slice(0, 8)}`, examId },
      ...adminCookies(),
    });
    expect(created.statusCode, created.body).toBe(409);
  });

  it("rejects creation for a requireRosterAdmission exam (409)", async () => {
    const issuer = await seedIssuer();
    const examId = await seedExam({ requireRosterAdmission: true });
    const created = await ctx.app.inject({
      method: "POST",
      url: `/api/integration/issuers/${issuer.issuerId}/exam-bindings`,
      payload: { externalExamKey: `k-${randomUUID().slice(0, 8)}`, examId },
      ...adminCookies(),
    });
    expect(created.statusCode, created.body).toBe(409);
  });

  it("rejects creation for a canceled or archived exam — the create allow-set is {published, open, closed} (409, D5.2 :1172-1173)", async () => {
    const issuer = await seedIssuer();
    for (const status of ["canceled", "archived"] as const) {
      const examId = await seedExam({ status });
      const created = await ctx.app.inject({
        method: "POST",
        url: `/api/integration/issuers/${issuer.issuerId}/exam-bindings`,
        payload: { externalExamKey: `k-${randomUUID().slice(0, 8)}`, examId },
        ...adminCookies(),
      });
      expect(created.statusCode, `${status}: ${created.body}`).toBe(409);
      const actives = await ctx.db
        .select()
        .from(schema.externalExamBindings)
        .where(eq(schema.externalExamBindings.examId, examId));
      expect(actives).toHaveLength(0);
    }
  });

  it("rejects creation against an unknown or cross-organization issuer (404, not the composite FK's 500)", async () => {
    const examId = await seedExam();
    const missing = await ctx.app.inject({
      method: "POST",
      url: `/api/integration/issuers/${randomUUID()}/exam-bindings`,
      payload: { externalExamKey: `k-${randomUUID().slice(0, 8)}`, examId },
      ...adminCookies(),
    });
    expect(missing.statusCode, missing.body).toBe(404);

    const crossOrgIssuer = await createExternalIssuerRepo(ctx.db).create(
      tenantCtx(otherOrgId),
      {
        issuerKey: `other-org-${randomUUID().slice(0, 12)}`,
        displayName: "Other Org Upstream",
        algorithm: "RS256",
        publicKey: PUBLIC_PEM,
        keyFingerprint: hashToken(PUBLIC_PEM),
      },
    );
    const crossOrg = await ctx.app.inject({
      method: "POST",
      url: `/api/integration/issuers/${crossOrgIssuer.id}/exam-bindings`,
      payload: { externalExamKey: `k-${randomUUID().slice(0, 8)}`, examId },
      ...adminCookies(),
    });
    expect(crossOrg.statusCode, crossOrg.body).toBe(404);
  });

  it("rejects creation for a cross-organization or unknown exam (404)", async () => {
    const issuer = await seedIssuer();
    const crossOrg = await ctx.app.inject({
      method: "POST",
      url: `/api/integration/issuers/${issuer.issuerId}/exam-bindings`,
      payload: {
        externalExamKey: `k-${randomUUID().slice(0, 8)}`,
        examId: randomUUID(),
      },
      ...adminCookies(),
    });
    expect(crossOrg.statusCode, crossOrg.body).toBe(404);
  });

  it("rejects a second active binding for the same (issuer, exam_key) or (issuer, exam) (409)", async () => {
    const issuer = await seedIssuer();
    const examId = await seedExam();
    const externalExamKey = `exam-key-${randomUUID().slice(0, 8)}`;
    const first = await ctx.app.inject({
      method: "POST",
      url: `/api/integration/issuers/${issuer.issuerId}/exam-bindings`,
      payload: { externalExamKey, examId },
      ...adminCookies(),
    });
    expect(first.statusCode, first.body).toBe(201);

    const sameKey = await ctx.app.inject({
      method: "POST",
      url: `/api/integration/issuers/${issuer.issuerId}/exam-bindings`,
      payload: { externalExamKey, examId: await seedExam() },
      ...adminCookies(),
    });
    expect(sameKey.statusCode, sameKey.body).toBe(409);

    const sameExam = await ctx.app.inject({
      method: "POST",
      url: `/api/integration/issuers/${issuer.issuerId}/exam-bindings`,
      payload: {
        externalExamKey: `exam-key-${randomUUID().slice(0, 8)}`,
        examId,
      },
      ...adminCookies(),
    });
    expect(sameExam.statusCode, sameExam.body).toBe(409);
  });

  it("updates allow_jit_enrollment with before/after metadata", async () => {
    const issuer = await seedIssuer();
    const examId = await seedExam();
    const binding = await seedExamBinding({
      issuerId: issuer.issuerId,
      examId,
    });
    const updated = await ctx.app.inject({
      method: "PATCH",
      url: `/api/integration/exam-bindings/${binding.bindingId}`,
      payload: { allowJitEnrollment: true },
      ...adminCookies(),
    });
    expect(updated.statusCode, updated.body).toBe(200);

    await ctx.drainAuditWritesStrict();
    const audits = await auditRows("integration.exam_binding.update").then(
      (list) => list.filter((entry) => entry.targetId === binding.bindingId),
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]!.metadata).toMatchObject({
      previousAllowJitEnrollment: false,
      allowJitEnrollment: true,
    });
  });

  it("revokes a binding without retroactive effect on admitted sessions", async () => {
    const issuer = await seedIssuer();
    const examId = await seedExam();
    const binding = await seedExamBinding({
      issuerId: issuer.issuerId,
      examId,
    });
    const profileId = await seedFederatedProfile();
    await seedFederatedSession({
      issuerId: issuer.issuerId,
      examId,
      profileId,
      externalSubject: "revoked-binding-subject",
      externalExamKey: binding.externalExamKey,
    });

    const revoked = await ctx.app.inject({
      method: "DELETE",
      url: `/api/integration/exam-bindings/${binding.bindingId}`,
      ...adminCookies(),
    });
    expect(revoked.statusCode, revoked.body).toBe(200);

    const rows = await ctx.db
      .select()
      .from(schema.externalExamBindings)
      .where(eq(schema.externalExamBindings.id, binding.bindingId));
    expect(rows[0]!.status).toBe("revoked");
    const sessions = await ctx.db
      .select()
      .from(schema.admissionSessions)
      .where(eq(schema.admissionSessions.examId, examId));
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.revokedAt).toBeNull();

    await ctx.drainAuditWritesStrict();
    const audits = await auditRows("integration.exam_binding.revoke");
    expect(audits.some((entry) => entry.targetId === binding.bindingId)).toBe(
      true,
    );

    const second = await ctx.app.inject({
      method: "DELETE",
      url: `/api/integration/exam-bindings/${binding.bindingId}`,
      ...adminCookies(),
    });
    expect(second.statusCode, second.body).toBe(409);
  });

  it("blocks draft deletion while an exam binding references the exam (409 FK mapping, D5.2 :1180-1183)", async () => {
    const issuer = await seedIssuer();
    // A published exam whose window has not opened can go back to draft.
    const examId = await seedExam({ openAtFuture: true });
    await seedExamBinding({ issuerId: issuer.issuerId, examId });
    const unpublished = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/unpublish`,
      ...adminCookies(),
    });
    expect(unpublished.statusCode, unpublished.body).toBe(200);

    const deleted = await ctx.app.inject({
      method: "DELETE",
      url: `/api/exams/${examId}`,
      ...adminCookies(),
    });
    expect(deleted.statusCode, deleted.body).toBe(409);
    const stillThere = await ctx.db
      .select()
      .from(schema.exams)
      .where(eq(schema.exams.id, examId));
    expect(stillThere).toHaveLength(1);

    // Control: an unreferenced draft still deletes — the 409 comes from the
    // federation FK, not from a blanket draft-deletion ban.
    const controlExamId = await seedExam({ openAtFuture: true });
    const controlUnpublish = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${controlExamId}/unpublish`,
      ...adminCookies(),
    });
    expect(controlUnpublish.statusCode, controlUnpublish.body).toBe(200);
    const controlDelete = await ctx.app.inject({
      method: "DELETE",
      url: `/api/exams/${controlExamId}`,
      ...adminCookies(),
    });
    expect(controlDelete.statusCode, controlDelete.body).toBe(204);
  });
});

describe("federated candidate provision (D5.1 :1077-1092)", () => {
  it("provisions an account-less federated profile with a same-transaction audit", async () => {
    const created = await ctx.app.inject({
      method: "POST",
      url: "/api/integration/candidates/provision",
      payload: {},
      ...adminCookies(),
    });
    expect(created.statusCode, created.body).toBe(201);
    const candidateId = created.json().candidateId as string;
    const rows = await ctx.db
      .select()
      .from(schema.candidateProfiles)
      .where(eq(schema.candidateProfiles.id, candidateId));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.source).toBe("federated");
    expect(rows[0]!.userId).toBeNull();
    expect(rows[0]!.fields).toEqual({});

    await ctx.drainAuditWritesStrict();
    const audits = await auditRows("integration.candidate.provision");
    const ours = audits.filter((entry) => entry.targetId === candidateId);
    expect(ours).toHaveLength(1);
    expect(ours[0]!.actorId).toBe(ctx.admin.id);
  });

  it(
    "is rate-limited per route (admissionRecovery precedent)",
    { timeout: 30_000 },
    async () => {
      delete process.env.RATE_LIMIT_DISABLED;
      resetRuntimeConfigForTest();
      const rlCtx = await buildTestApp(registerApiRouteModules, {
        rateLimit: true,
        databaseUrl: iso.databaseUrl,
        schemaName: iso.schemaName,
      });
      try {
        const statuses: number[] = [];
        for (let i = 0; i < 31; i += 1) {
          const res = await rlCtx.app.inject({
            method: "POST",
            url: "/api/integration/candidates/provision",
            payload: {},
            cookies: { "auth-token": rlCtx.adminToken },
          });
          statuses.push(res.statusCode);
        }
        expect(statuses.filter((code) => code === 429)).toHaveLength(1);
        expect(statuses.slice(0, 30).every((code) => code !== 429)).toBe(true);
      } finally {
        await rlCtx.cleanup();
        process.env.RATE_LIMIT_DISABLED = "true";
        resetRuntimeConfigForTest();
      }
    },
  );
});

describe("external identity bind / unbind (D5.1 :1048-1145)", () => {
  it("binds an existing profile, states both grants, and audits the bind", async () => {
    const issuer = await seedIssuer();
    const profileId = await seedFederatedProfile();
    const subject = `bind-${randomUUID().slice(0, 10)}`;
    const bound = await ctx.app.inject({
      method: "POST",
      url: `/api/candidates/${profileId}/external-identities`,
      payload: {
        issuerId: issuer.issuerId,
        externalSubject: subject,
        basis: "考务核验后办理",
      },
      ...adminCookies(),
    });
    expect(bound.statusCode, bound.body).toBe(201);
    // D5.1 :1099-1106: the confirmation text states BOTH delegations — the
    // launch entry and the result-read projection.
    const message = String(bound.json().message ?? "");
    expect(message).toContain("入场");
    expect(message).toContain("结果");

    await ctx.drainAuditWritesStrict();
    // D12 :1931 metadata: 依据 + the profile pointers, keyed by the binding
    // row (the subject itself is the binding row's own column).
    const audits = await auditRows("integration.identity_binding.bind");
    const ours = audits.filter(
      (entry) =>
        (entry.metadata as Record<string, unknown>).identityBindingId ===
        bound.json().bindingId,
    );
    expect(ours).toHaveLength(1);
    expect(ours[0]!.actorId).toBe(ctx.admin.id);
    expect(ours[0]!.metadata).toMatchObject({
      issuerId: issuer.issuerId,
      candidateProfileId: profileId,
      basis: "考务核验后办理",
    });
  });

  it("rejects a bind target that is missing or in another organization (404)", async () => {
    const issuer = await seedIssuer();
    const missing = await ctx.app.inject({
      method: "POST",
      url: `/api/candidates/${randomUUID()}/external-identities`,
      payload: {
        issuerId: issuer.issuerId,
        externalSubject: `bind-404-${randomUUID().slice(0, 6)}`,
        basis: "考务核验后办理",
      },
      ...adminCookies(),
    });
    expect(missing.statusCode, missing.body).toBe(404);

    const crossOrg = await ctx.app.inject({
      method: "POST",
      url: `/api/candidates/${otherOrgProfileId}/external-identities`,
      payload: {
        issuerId: issuer.issuerId,
        externalSubject: `bind-xorg-${randomUUID().slice(0, 6)}`,
        basis: "考务核验后办理",
      },
      ...adminCookies(),
    });
    expect(crossOrg.statusCode, crossOrg.body).toBe(404);
  });

  it("rejects binding against an unknown or cross-organization issuer (404, not the composite FK's 500)", async () => {
    const profileId = await seedFederatedProfile();
    const missing = await ctx.app.inject({
      method: "POST",
      url: `/api/candidates/${profileId}/external-identities`,
      payload: {
        issuerId: randomUUID(),
        externalSubject: `bind-issuer-404-${randomUUID().slice(0, 6)}`,
        basis: "考务核验后办理",
      },
      ...adminCookies(),
    });
    expect(missing.statusCode, missing.body).toBe(404);

    const crossOrgIssuer = await createExternalIssuerRepo(ctx.db).create(
      tenantCtx(otherOrgId),
      {
        issuerKey: `other-org-${randomUUID().slice(0, 12)}`,
        displayName: "Other Org Upstream",
        algorithm: "RS256",
        publicKey: PUBLIC_PEM,
        keyFingerprint: hashToken(PUBLIC_PEM),
      },
    );
    const crossOrg = await ctx.app.inject({
      method: "POST",
      url: `/api/candidates/${profileId}/external-identities`,
      payload: {
        issuerId: crossOrgIssuer.id,
        externalSubject: `bind-issuer-xorg-${randomUUID().slice(0, 6)}`,
        basis: "考务核验后办理",
      },
      ...adminCookies(),
    });
    expect(crossOrg.statusCode, crossOrg.body).toBe(404);
    const actives = await ctx.db
      .select()
      .from(schema.externalIdentityBindings)
      .where(eq(schema.externalIdentityBindings.candidateProfileId, profileId));
    expect(actives).toHaveLength(0);
  });

  it("rejects binding a subject that is already bound to another profile (409 EXTERNAL_IDENTITY_CONFLICT)", async () => {
    const issuer = await seedIssuer();
    const subject = `conflict-${randomUUID().slice(0, 10)}`;
    const first = await seedIdentityBinding({
      issuerId: issuer.issuerId,
      subject,
    });
    const second = await seedFederatedProfile();
    const bound = await ctx.app.inject({
      method: "POST",
      url: `/api/candidates/${second}/external-identities`,
      payload: {
        issuerId: issuer.issuerId,
        externalSubject: subject,
        basis: "考务核验后办理",
      },
      ...adminCookies(),
    });
    expect(bound.statusCode, bound.body).toBe(409);
    expect(bound.json().error.code).toBe("EXTERNAL_IDENTITY_CONFLICT");
    const actives = await ctx.db
      .select()
      .from(schema.externalIdentityBindings)
      .where(
        and(
          eq(schema.externalIdentityBindings.issuerId, issuer.issuerId),
          eq(schema.externalIdentityBindings.externalSubject, subject),
          eq(schema.externalIdentityBindings.status, "active"),
        ),
      );
    expect(actives).toHaveLength(1);
    expect(actives[0]!.candidateProfileId).toBe(first.profileId);
  });

  it("rejects a second active subject for the same candidate and issuer (409 EXTERNAL_IDENTITY_CONFLICT)", async () => {
    const issuer = await seedIssuer();
    const profileId = await seedFederatedProfile();
    await seedIdentityBinding({ issuerId: issuer.issuerId, profileId });
    const bound = await ctx.app.inject({
      method: "POST",
      url: `/api/candidates/${profileId}/external-identities`,
      payload: {
        issuerId: issuer.issuerId,
        externalSubject: `other-${randomUUID().slice(0, 10)}`,
        basis: "考务核验后办理",
      },
      ...adminCookies(),
    });
    expect(bound.statusCode, bound.body).toBe(409);
    expect(bound.json().error.code).toBe("EXTERNAL_IDENTITY_CONFLICT");
  });

  it(
    "sees a JIT binding committed while it waits on the issuer row lock (READ COMMITTED, D5.1 :1059-1060)",
    { timeout: 30_000 },
    async () => {
      const issuer = await seedIssuer();
      const profileId = await seedFederatedProfile();
      const subject = `rc-${randomUUID().slice(0, 10)}`;
      const holder = holdIssuerRow(issuer.issuerId);
      await holder.locked.promise;
      const bound = ctx.app.inject({
        method: "POST",
        url: `/api/candidates/${profileId}/external-identities`,
        payload: {
          issuerId: issuer.issuerId,
          externalSubject: subject,
          basis: "考务核验后办理",
        },
        ...adminCookies(),
      });
      bound.catch(() => undefined);
      try {
        // The bind must queue on the held issuer row (D5.1 lock order :1093).
        await waitForLockWait('from "external_issuers"');
        // While it waits, the JIT arm of a concurrent launch commits its own
        // binding for the SAME subject (plain insert: FK KEY SHARE is
        // compatible with the FOR NO KEY UPDATE hold).
        const jitProfileId = await createCandidateRepo(
          insertConn.db,
        ).createUnboundProfile(
          {
            actorId: ctx.admin.id,
            organizationId: ctx.org.id,
            role: "Admin",
            permissions: [],
            sessionId: "seed",
            targetOrganizationId: ctx.org.id,
          } satisfies RequestContext,
          { source: "federated", now: FIXED_NOW },
        );
        await createExternalIdentityBindingRepo(insertConn.db).create(
          {
            actorId: ctx.admin.id,
            organizationId: ctx.org.id,
            role: "Admin",
            permissions: [],
            sessionId: "seed",
            targetOrganizationId: ctx.org.id,
          } satisfies RequestContext,
          {
            issuerId: issuer.issuerId,
            externalSubject: subject,
            candidateProfileId: jitProfileId.id,
            origin: "jit",
            createdBy: null,
          },
        );
      } finally {
        holder.release();
        await holder.done;
      }
      // READ COMMITTED: the waiting bind re-reads and maps the committed
      // binding to the named conflict. A REPEATABLE READ snapshot taken before
      // the wait would hide the insert and crash on the partial unique instead.
      const response = await bound;
      expect(response.statusCode, response.body).toBe(409);
      expect(response.json().error.code).toBe("EXTERNAL_IDENTITY_CONFLICT");
      const actives = await ctx.db
        .select()
        .from(schema.externalIdentityBindings)
        .where(
          and(
            eq(schema.externalIdentityBindings.issuerId, issuer.issuerId),
            eq(schema.externalIdentityBindings.externalSubject, subject),
            eq(schema.externalIdentityBindings.status, "active"),
          ),
        );
      expect(actives).toHaveLength(1);
    },
  );

  it("binds a provisional target only against its consumed ticket (D5.1 :1104, D2.6)", async () => {
    const issuer = await seedIssuer();
    const examId = await seedExam();
    const target = await seedProvisionalTarget(examId);
    const subject = `ticketed-${randomUUID().slice(0, 10)}`;

    const missing = await ctx.app.inject({
      method: "POST",
      url: `/api/candidates/${target.profileId}/external-identities`,
      payload: {
        issuerId: issuer.issuerId,
        externalSubject: subject,
        basis: "考务核验持票人",
      },
      ...adminCookies(),
    });
    expect(missing.statusCode, missing.body).toBe(400);

    const wrong = await ctx.app.inject({
      method: "POST",
      url: `/api/candidates/${target.profileId}/external-identities`,
      payload: {
        issuerId: issuer.issuerId,
        externalSubject: subject,
        basis: "考务核验持票人",
        token: `wrong-ticket-${randomUUID()}`,
      },
      ...adminCookies(),
    });
    expect(wrong.statusCode, wrong.body).toBe(409);

    const bound = await ctx.app.inject({
      method: "POST",
      url: `/api/candidates/${target.profileId}/external-identities`,
      payload: {
        issuerId: issuer.issuerId,
        externalSubject: subject,
        basis: "考务核验持票人",
        token: target.ticket,
      },
      ...adminCookies(),
    });
    expect(bound.statusCode, bound.body).toBe(201);

    await ctx.drainAuditWritesStrict();
    // D12 :1931: the bind audit carries 依据 + the profile pointers — the
    // ticket PLAINTEXT is unrepresentable; the verification basis states the
    // ticket discipline (D5.1 :1104, D2.6).
    const audits = await auditRows("integration.identity_binding.bind");
    const ours = audits.filter(
      (entry) =>
        (entry.metadata as Record<string, unknown>).identityBindingId ===
        bound.json().bindingId,
    );
    expect(ours).toHaveLength(1);
    expect(ours[0]!.metadata).toMatchObject({
      candidateProfileId: target.profileId,
      basis: "考务核验持票人",
    });
  });

  it("unbinds a binding and refuses a second unbind (409)", async () => {
    const issuer = await seedIssuer();
    const binding = await seedIdentityBinding({ issuerId: issuer.issuerId });
    const unbound = await ctx.app.inject({
      method: "POST",
      url: `/api/candidates/${binding.profileId}/external-identities/${binding.bindingId}/unbind`,
      payload: { basis: "考务核验解除绑定" },
      ...adminCookies(),
    });
    expect(unbound.statusCode, unbound.body).toBe(200);
    const rows = await ctx.db
      .select()
      .from(schema.externalIdentityBindings)
      .where(eq(schema.externalIdentityBindings.id, binding.bindingId));
    expect(rows[0]!.status).toBe("revoked");
    expect(rows[0]!.revokedAt).not.toBeNull();

    await ctx.drainAuditWritesStrict();
    const audits = await auditRows("integration.identity_binding.unbind");
    expect(audits.some((entry) => entry.targetId === binding.bindingId)).toBe(
      true,
    );

    const again = await ctx.app.inject({
      method: "POST",
      url: `/api/candidates/${binding.profileId}/external-identities/${binding.bindingId}/unbind`,
      payload: { basis: "考务核验解除绑定" },
      ...adminCookies(),
    });
    expect(again.statusCode, again.body).toBe(409);
  });
});

describe("two-phase identity rebind (D5.1 :1107-1141)", () => {
  interface RebindFixture {
    issuer: IssuerFixture;
    bindingId: string;
    subject: string;
    fromProfileId: string;
    toProfileId: string;
    requestId: string;
  }

  /** Seeds an active binding and opens a rebind request from the admin route. */
  async function seedPendingRequest(): Promise<RebindFixture> {
    const issuer = await seedIssuer();
    const binding = await seedIdentityBinding({ issuerId: issuer.issuerId });
    const toProfileId = await seedFederatedProfile();
    const request = await ctx.app.inject({
      method: "POST",
      url: `/api/candidates/${binding.profileId}/external-identities/rebind-requests`,
      payload: {
        identityBindingId: binding.bindingId,
        toCandidateProfileId: toProfileId,
      },
      ...adminCookies(),
    });
    expect(request.statusCode, request.body).toBe(201);
    return {
      issuer,
      bindingId: binding.bindingId,
      subject: binding.subject,
      fromProfileId: binding.profileId,
      toProfileId,
      requestId: request.json().requestId as string,
    };
  }

  function approve(requestId: string, payload: Record<string, unknown> = {}) {
    return ctx.app.inject({
      method: "POST",
      url: `/api/integration/identity-binding-rebind-requests/${requestId}/approve`,
      payload,
      ...adminCookies(),
    });
  }

  /** The rebind REVIEW is the reviewer's command — the reviewer identity is
   * the authenticated caller and must differ from the admin who requested. */
  function approveViaReviewer(
    requestId: string,
    payload: Record<string, unknown> = {},
  ) {
    return ctx.app.inject({
      method: "POST",
      url: `/api/integration/identity-binding-rebind-requests/${requestId}/approve`,
      payload,
      ...reviewerCookies(),
    });
  }

  it("opens one pending request per binding and refuses a second (409)", async () => {
    const fixture = await seedPendingRequest();
    const duplicate = await ctx.app.inject({
      method: "POST",
      url: `/api/candidates/${fixture.fromProfileId}/external-identities/rebind-requests`,
      payload: {
        identityBindingId: fixture.bindingId,
        toCandidateProfileId: fixture.toProfileId,
      },
      ...adminCookies(),
    });
    expect(duplicate.statusCode, duplicate.body).toBe(409);

    await ctx.drainAuditWritesStrict();
    const audits = await auditRows(
      "integration.identity_binding.rebind.request",
    );
    expect(audits.some((entry) => entry.targetId === fixture.requestId)).toBe(
      true,
    );
  });

  it("rejects a to-candidate that is missing or in another organization (404)", async () => {
    const issuer = await seedIssuer();
    const binding = await seedIdentityBinding({ issuerId: issuer.issuerId });
    const missing = await ctx.app.inject({
      method: "POST",
      url: `/api/candidates/${binding.profileId}/external-identities/rebind-requests`,
      payload: {
        identityBindingId: binding.bindingId,
        toCandidateProfileId: randomUUID(),
      },
      ...adminCookies(),
    });
    expect(missing.statusCode, missing.body).toBe(404);
    const crossOrg = await ctx.app.inject({
      method: "POST",
      url: `/api/candidates/${binding.profileId}/external-identities/rebind-requests`,
      payload: {
        identityBindingId: binding.bindingId,
        toCandidateProfileId: otherOrgProfileId,
      },
      ...adminCookies(),
    });
    expect(crossOrg.statusCode, crossOrg.body).toBe(404);
  });

  it("requires the to-candidate bind capability on request and review (403)", async () => {
    const issuer = await seedIssuer();
    const binding = await seedIdentityBinding({ issuerId: issuer.issuerId });
    const toProfileId = await seedFederatedProfile();
    const teacherRequest = await ctx.app.inject({
      method: "POST",
      url: `/api/candidates/${binding.profileId}/external-identities/rebind-requests`,
      payload: {
        identityBindingId: binding.bindingId,
        toCandidateProfileId: toProfileId,
      },
      ...teacherCookies(),
    });
    expect(teacherRequest.statusCode, teacherRequest.body).toBe(403);
  });

  it("approves with a distinct reviewer: old binding revoked, new binding active, both audits", async () => {
    const fixture = await seedPendingRequest();
    const approved = await ctx.app.inject({
      method: "POST",
      url: `/api/integration/identity-binding-rebind-requests/${fixture.requestId}/approve`,
      payload: {},
      ...reviewerCookies(),
    });
    expect(approved.statusCode, approved.body).toBe(200);

    const actives = await ctx.db
      .select()
      .from(schema.externalIdentityBindings)
      .where(
        and(
          eq(schema.externalIdentityBindings.issuerId, fixture.issuer.issuerId),
          eq(schema.externalIdentityBindings.externalSubject, fixture.subject),
          eq(schema.externalIdentityBindings.status, "active"),
        ),
      );
    expect(actives).toHaveLength(1);
    expect(actives[0]!.candidateProfileId).toBe(fixture.toProfileId);
    const olds = await ctx.db
      .select()
      .from(schema.externalIdentityBindings)
      .where(eq(schema.externalIdentityBindings.id, fixture.bindingId));
    expect(olds[0]!.status).toBe("revoked");

    const requestRows = await ctx.db
      .select()
      .from(schema.externalIdentityRebindRequests)
      .where(eq(schema.externalIdentityRebindRequests.id, fixture.requestId));
    expect(requestRows[0]!.status).toBe("approved");

    await ctx.drainAuditWritesStrict();
    const rebindAudits = await auditRows("integration.identity_binding.rebind");
    const approveAudits = await auditRows(
      "integration.identity_binding.rebind.approve",
    );
    expect(
      rebindAudits.some((entry) => entry.targetId === fixture.bindingId),
    ).toBe(true);
    expect(
      approveAudits.some((entry) => entry.targetId === fixture.requestId),
    ).toBe(true);
    // The reviewer identity is the approving CALLER, recorded server-side
    // (D3.2 :901-903), and the pair request/reviewer is reconstructable
    // (D12 :1911-1912).
    expect(approveAudits[0]!.actorId).not.toBe(ctx.admin.id);
    expect(
      (approveAudits[0]!.metadata as Record<string, unknown>).requestedBy,
    ).toBe(ctx.admin.id);
  });

  it("refuses self-review with 403 (D3.2 :901-903)", async () => {
    const fixture = await seedPendingRequest();
    const selfReview = await approve(fixture.requestId);
    expect(selfReview.statusCode, selfReview.body).toBe(403);
  });

  it("fails 409 and cancels the request when the binding changed underneath (D5.1 :1124-1128)", async () => {
    const fixture = await seedPendingRequest();
    // The request/review gap unbinds the binding.
    const unbound = await ctx.app.inject({
      method: "POST",
      url: `/api/candidates/${fixture.fromProfileId}/external-identities/${fixture.bindingId}/unbind`,
      payload: { basis: "复核前解绑" },
      ...adminCookies(),
    });
    expect(unbound.statusCode, unbound.body).toBe(200);

    const approved = await approveViaReviewer(fixture.requestId);
    expect(approved.statusCode, approved.body).toBe(409);

    const requestRows = await ctx.db
      .select()
      .from(schema.externalIdentityRebindRequests)
      .where(eq(schema.externalIdentityRebindRequests.id, fixture.requestId));
    expect(requestRows[0]!.status).toBe("cancelled");
    // The old binding stays revoked and NO new binding was created.
    const olds = await ctx.db
      .select()
      .from(schema.externalIdentityBindings)
      .where(eq(schema.externalIdentityBindings.id, fixture.bindingId));
    expect(olds[0]!.status).toBe("revoked");
    const actives = await ctx.db
      .select()
      .from(schema.externalIdentityBindings)
      .where(
        and(
          eq(schema.externalIdentityBindings.issuerId, fixture.issuer.issuerId),
          eq(schema.externalIdentityBindings.externalSubject, fixture.subject),
          eq(schema.externalIdentityBindings.status, "active"),
        ),
      );
    expect(actives).toHaveLength(0);
  });

  it(
    "sees an unbind committed while it waits on the issuer row lock (READ COMMITTED, D5.1 :1124-1128)",
    { timeout: 30_000 },
    async () => {
      const fixture = await seedPendingRequest();
      const holder = holdIssuerRow(fixture.issuer.issuerId);
      await holder.locked.promise;
      const approved = ctx.app.inject({
        method: "POST",
        url: `/api/integration/identity-binding-rebind-requests/${fixture.requestId}/approve`,
        payload: {},
        ...reviewerCookies(),
      });
      approved.catch(() => undefined);
      try {
        // The review queues on the issuer row FIRST (unified lock order :1352).
        await waitForLockWait('from "external_issuers"');
        // While it waits, the binding is unbound through an independent
        // connection (no issuer-row conflict for a plain UPDATE).
        await insertConn.db
          .update(schema.externalIdentityBindings)
          .set({
            status: "revoked" as const,
            revokedAt: FIXED_NOW,
            revokedBy: ctx.admin.id,
            updatedAt: FIXED_NOW,
          })
          .where(eq(schema.externalIdentityBindings.id, fixture.bindingId));
      } finally {
        holder.release();
        await holder.done;
      }
      // The re-read under the lock must observe the committed unbind: 409
      // with the request cancelled, never a rebinding of a revoked row and
      // never a 500.
      const response = await approved;
      expect(response.statusCode, response.body).toBe(409);
      const requestRows = await ctx.db
        .select()
        .from(schema.externalIdentityRebindRequests)
        .where(eq(schema.externalIdentityRebindRequests.id, fixture.requestId));
      expect(requestRows[0]!.status).toBe("cancelled");
      const actives = await ctx.db
        .select()
        .from(schema.externalIdentityBindings)
        .where(
          and(
            eq(
              schema.externalIdentityBindings.issuerId,
              fixture.issuer.issuerId,
            ),
            eq(
              schema.externalIdentityBindings.externalSubject,
              fixture.subject,
            ),
            eq(schema.externalIdentityBindings.status, "active"),
          ),
        );
      expect(actives).toHaveLength(0);
    },
  );

  it("rejects an expired request via CAS and leaves the binding untouched", async () => {
    const fixture = await seedPendingRequest();
    await ctx.db
      .update(schema.externalIdentityRebindRequests)
      .set({ expiresAt: new Date(FIXED_NOW.getTime() - 1_000) })
      .where(eq(schema.externalIdentityRebindRequests.id, fixture.requestId));

    const approved = await approveViaReviewer(fixture.requestId);
    expect(approved.statusCode, approved.body).toBe(409);

    const requestRows = await ctx.db
      .select()
      .from(schema.externalIdentityRebindRequests)
      .where(eq(schema.externalIdentityRebindRequests.id, fixture.requestId));
    expect(requestRows[0]!.status).not.toBe("approved");
    const actives = await ctx.db
      .select()
      .from(schema.externalIdentityBindings)
      .where(
        and(
          eq(schema.externalIdentityBindings.issuerId, fixture.issuer.issuerId),
          eq(schema.externalIdentityBindings.externalSubject, fixture.subject),
          eq(schema.externalIdentityBindings.status, "active"),
        ),
      );
    expect(actives).toHaveLength(1);
    expect(actives[0]!.candidateProfileId).toBe(fixture.fromProfileId);
  });

  it("rebinding to a provisional target requires the consumed ticket; a mismatch is the same 409 and keeps the request pending", async () => {
    const issuer = await seedIssuer();
    const binding = await seedIdentityBinding({ issuerId: issuer.issuerId });
    const examId = await seedExam();
    const target = await seedProvisionalTarget(examId);
    const request = await ctx.app.inject({
      method: "POST",
      url: `/api/candidates/${binding.profileId}/external-identities/rebind-requests`,
      payload: {
        identityBindingId: binding.bindingId,
        toCandidateProfileId: target.profileId,
      },
      ...adminCookies(),
    });
    expect(request.statusCode, request.body).toBe(201);
    const requestId = request.json().requestId as string;

    const noTicket = await approveViaReviewer(requestId);
    expect(noTicket.statusCode, noTicket.body).toBe(409);
    const wrongTicket = await approveViaReviewer(requestId, {
      token: `bad-${randomUUID()}`,
    });
    expect(wrongTicket.statusCode, wrongTicket.body).toBe(409);

    // Both mismatches share ONE shape and leave the request row untouched.
    expect(noTicket.json().error.code).toBe(wrongTicket.json().error.code);
    const stillPending = await ctx.db
      .select()
      .from(schema.externalIdentityRebindRequests)
      .where(eq(schema.externalIdentityRebindRequests.id, requestId));
    expect(stillPending[0]!.status).toBe("pending");
    const actives = await ctx.db
      .select()
      .from(schema.externalIdentityBindings)
      .where(
        and(
          eq(schema.externalIdentityBindings.issuerId, issuer.issuerId),
          eq(schema.externalIdentityBindings.externalSubject, binding.subject),
          eq(schema.externalIdentityBindings.status, "active"),
        ),
      );
    expect(actives).toHaveLength(1);
    expect(actives[0]!.candidateProfileId).toBe(binding.profileId);

    const withTicket = await approveViaReviewer(requestId, {
      token: target.ticket,
    });
    expect(withTicket.statusCode, withTicket.body).toBe(200);
    await ctx.drainAuditWritesStrict();
    const rebindAudits = await auditRows("integration.identity_binding.rebind");
    const ours = rebindAudits.filter(
      (entry) => entry.targetId === binding.bindingId,
    );
    expect(ours).toHaveLength(1);
    expect(ours[0]!.metadata).toMatchObject({
      credentialId: target.credentialId,
    });
  });

  it("lets the requester cancel and refuses to review a cancelled request", async () => {
    const fixture = await seedPendingRequest();
    const cancelled = await ctx.app.inject({
      method: "POST",
      url: `/api/integration/identity-binding-rebind-requests/${fixture.requestId}/cancel`,
      payload: {},
      ...adminCookies(),
    });
    expect(cancelled.statusCode, cancelled.body).toBe(200);

    await ctx.drainAuditWritesStrict();
    const audits = await auditRows(
      "integration.identity_binding.rebind.cancel",
    );
    expect(audits.some((entry) => entry.targetId === fixture.requestId)).toBe(
      true,
    );

    const requestRows = await ctx.db
      .select()
      .from(schema.externalIdentityRebindRequests)
      .where(eq(schema.externalIdentityRebindRequests.id, fixture.requestId));
    expect(requestRows[0]!.status).toBe("cancelled");

    const approved = await approveViaReviewer(fixture.requestId);
    expect(approved.statusCode, approved.body).toBe(409);
  });
});

// ── C5.8: external-result admin commands (D3.2 :886/:895, D8.4, D8.6, D12) ──
//
// RED: the three routes (pull-key rotation, the delivery diagnostics read
// face, dead-letter requeue) do not exist and nothing is registered in
// ROUTE_PERMISSION_REGISTRY, so every command below fails today with the
// canonical unmatched-request 404. The assertions are the command contracts
// the green implementation must satisfy.

const OUTBOX_PAYLOAD_MARKER = "external-result-admin-secret-payload";

/**
 * Seeds one CHECK-valid external_result_outbox row directly (diagnostics /
 * requeue fixtures start from any status without walking the delivery loop).
 */
async function seedOutboxDelivery(input: {
  issuerId: string;
  organizationId?: string;
  status?: "pending" | "retry_wait" | "sent" | "dead" | "cancelled";
  attemptCount?: number;
  payload?: Record<string, unknown>;
}): Promise<string> {
  const status = input.status ?? "pending";
  const now = new Date();
  const dead = status === "dead";
  const sent = status === "sent";
  const retryWait = status === "retry_wait";
  const cancelled = status === "cancelled";
  const [row] = await ctx.db
    .insert(schema.externalResultOutbox)
    .values({
      id: randomUUID(),
      organizationId: input.organizationId ?? ctx.org.id,
      issuerId: input.issuerId,
      payload: input.payload ?? { marker: OUTBOX_PAYLOAD_MARKER },
      externalSubject: `subject-${randomUUID().slice(0, 10)}`,
      externalExamKey: `exam-key-${randomUUID().slice(0, 8)}`,
      attemptNo: 1,
      resultVersion: 1,
      status,
      attemptCount: input.attemptCount ?? 0,
      maxAttempts: 24,
      lockedAt: null,
      lockedBy: null,
      nextAttemptAt: retryWait ? new Date(now.getTime() + 60_000) : null,
      sentAt: sent ? now : null,
      lastStatusCode: null,
      lastError: dead ? "upstream_5xx" : null,
      cancelReason: cancelled ? "exam_binding_revoked" : null,
      createdAt: now,
      updatedAt: now,
    } as never)
    .returning();
  return row!.id;
}

describe("pull API key rotation (D3.2 :886, D8.6, #645 PR-5 C5.8)", () => {
  function rotatePullKey(issuerId: string) {
    return ctx.app.inject({
      method: "POST",
      url: `/api/integration/issuers/${issuerId}/pull-key-rotate`,
      payload: {},
      ...adminCookies(),
    });
  }

  it(
    "returns the plaintext key exactly once, stores only its digest, and retires the previous key",
    { timeout: 20_000 },
    async () => {
      const previousKey = "previous-pull-key-8f2c1a94b7d6e5304c9a1b2c";
      const issuer = await createExternalIssuerRepo(ctx.db).create(
        tenantCtx(),
        {
          issuerKey: `pullkey-${randomUUID().slice(0, 12)}`,
          displayName: "Pull Key Upstream",
          algorithm: "RS256",
          publicKey: PUBLIC_PEM,
          keyFingerprint: hashToken(PUBLIC_PEM),
          resultApiKeyDigest: hashToken(previousKey),
        },
      );

      const rotated = await rotatePullKey(issuer.id);
      expect(rotated.statusCode, rotated.body).toBe(200);

      // The plaintext comes back in the ONE response that ever shows it, as a
      // high-entropy token (范式同票据: 256-bit generateToken).
      const apiKey = rotated.json().apiKey as string;
      expect(typeof apiKey).toBe("string");
      expect(apiKey.length).toBeGreaterThanOrEqual(40);
      expect(apiKey).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(rotated.body).toContain(apiKey);

      // Only the SHA-256 digest is stored, and it is the NEW key's digest —
      // the previous key's digest is replaced, so the old plaintext no longer
      // matches anything (its consuming auth boundary is the C5.9 Pull
      // route; the digest swap here IS the invalidation).
      const rows = await ctx.db
        .select()
        .from(schema.externalIssuers)
        .where(eq(schema.externalIssuers.id, issuer.id));
      expect(rows[0]!.resultApiKeyDigest).toBe(hashToken(apiKey));
      expect(rows[0]!.resultApiKeyDigest).not.toBe(hashToken(previousKey));
      expect(rows[0]!.resultApiKeyDigest).not.toBe(apiKey);

      // The response body never carries the digest either.
      expect(rotated.body).not.toContain(rows[0]!.resultApiKeyDigest!);

      // The D12 row (:1942) names the rotation, never the key or its digest.
      await ctx.drainAuditWritesStrict();
      const audits = await auditRows("integration.pull_key.rotate");
      const ours = audits.filter((entry) => entry.targetId === issuer.id);
      expect(ours).toHaveLength(1);
      expect(ours[0]!.actorId).toBe(ctx.admin.id);
      const metadata = JSON.stringify(ours[0]!.metadata);
      expect(metadata).not.toContain(apiKey);
      expect(metadata).not.toContain(rows[0]!.resultApiKeyDigest!);
    },
  );

  it("is gated by IntegrationPullKeyManage (401 anonymous, 403 staff) and 404s on unknown issuers", async () => {
    const issuer = await seedIssuer();

    const anonymous = await ctx.app.inject({
      method: "POST",
      url: `/api/integration/issuers/${issuer.issuerId}/pull-key-rotate`,
      payload: {},
    });
    expect(anonymous.statusCode).toBe(401);

    const teacher = await ctx.app.inject({
      method: "POST",
      url: `/api/integration/issuers/${issuer.issuerId}/pull-key-rotate`,
      payload: {},
      ...teacherCookies(),
    });
    expect(teacher.statusCode, teacher.body).toBe(403);

    const missing = await rotatePullKey(randomUUID());
    expect(missing.statusCode, missing.body).toBe(404);
  });
});

describe("result delivery diagnostics (D8.4 :1643-1644, #645 PR-5 C5.8)", () => {
  it("lists the org's delivery rows with issuer/status filters and never echoes the payload", async () => {
    const issuerA = await seedIssuer();
    const issuerB = await seedIssuer();
    const deadId = await seedOutboxDelivery({
      issuerId: issuerA.issuerId,
      status: "dead",
      attemptCount: 24,
    });
    const pendingId = await seedOutboxDelivery({
      issuerId: issuerA.issuerId,
      status: "pending",
    });
    const otherIssuerDeadId = await seedOutboxDelivery({
      issuerId: issuerB.issuerId,
      status: "dead",
    });
    const crossOrgIssuer = await createExternalIssuerRepo(ctx.db).create(
      tenantCtx(otherOrgId),
      {
        issuerKey: `other-org-${randomUUID().slice(0, 10)}`,
        displayName: "Other Org Upstream",
        algorithm: "RS256",
        publicKey: PUBLIC_PEM,
        keyFingerprint: hashToken(PUBLIC_PEM),
      },
    );
    const crossOrgId = await seedOutboxDelivery({
      issuerId: crossOrgIssuer.id,
      organizationId: otherOrgId,
      status: "dead",
    });

    const listed = await ctx.app.inject({
      method: "GET",
      url: "/api/integration/result-deliveries",
      ...adminCookies(),
    });
    expect(listed.statusCode, listed.body).toBe(200);
    const rows = listed.json() as Array<Record<string, unknown>>;
    const ids = rows.map((row) => row.id).sort();
    expect(ids).toContain(deadId);
    expect(ids).toContain(pendingId);
    expect(ids).toContain(otherIssuerDeadId);
    // Cross-org deliveries are unreachable — no existence leak (D8.6).
    expect(ids).not.toContain(crossOrgId);

    // The dead row carries the operator facts (D8.4: dead letters are VISIBLE
    // — the console must be able to show the charge and the failure class).
    const deadRow = rows.find((row) => row.id === deadId)!;
    expect(deadRow.status).toBe("dead");
    expect(deadRow.attemptCount).toBe(24);

    // status filter: the dead-letter view.
    const deadOnly = await ctx.app.inject({
      method: "GET",
      url: "/api/integration/result-deliveries?status=dead",
      ...adminCookies(),
    });
    expect(deadOnly.statusCode, deadOnly.body).toBe(200);
    expect(
      (deadOnly.json() as Array<{ id: string }>).map((row) => row.id).sort(),
    ).toEqual([deadId, otherIssuerDeadId].sort());

    // issuer filter.
    const issuerRows = await ctx.app.inject({
      method: "GET",
      url: `/api/integration/result-deliveries?issuerId=${issuerB.issuerId}`,
      ...adminCookies(),
    });
    expect(issuerRows.statusCode, issuerRows.body).toBe(200);
    expect(
      (issuerRows.json() as Array<{ id: string }>).map((row) => row.id).sort(),
    ).toEqual([otherIssuerDeadId].sort());

    // The read window is bounded: limit caps the newest-first list (the repo
    // clamps to [1, 100]), so the console never serializes the org's whole
    // delivery history.
    const windowed = await ctx.app.inject({
      method: "GET",
      url: "/api/integration/result-deliveries?limit=2",
      ...adminCookies(),
    });
    expect(windowed.statusCode, windowed.body).toBe(200);
    expect(windowed.json() as unknown[]).toHaveLength(2);

    // The controlled projection never echoes the payload snapshot.
    expect(listed.body).not.toContain(OUTBOX_PAYLOAD_MARKER);
  });

  it("is gated by IntegrationResultDeliveryView (401 anonymous, 403 staff) and writes no audit row", async () => {
    const before = await integrationAuditCount();
    const read = await ctx.app.inject({
      method: "GET",
      url: "/api/integration/result-deliveries",
      ...adminCookies(),
    });
    expect(read.statusCode, read.body).toBe(200);
    await ctx.drainAuditWritesStrict();
    expect(await integrationAuditCount()).toBe(before);

    const anonymous = await ctx.app.inject({
      method: "GET",
      url: "/api/integration/result-deliveries",
    });
    expect(anonymous.statusCode).toBe(401);

    const teacher = await ctx.app.inject({
      method: "GET",
      url: "/api/integration/result-deliveries",
      ...teacherCookies(),
    });
    expect(teacher.statusCode, teacher.body).toBe(403);
  });
});

describe("dead letter requeue (D8.4 :1645-1646, D12 :1949, #645 PR-5 C5.8)", () => {
  function requeue(deliveryId: string) {
    return ctx.app.inject({
      method: "POST",
      url: `/api/integration/result-deliveries/${deliveryId}/requeue`,
      payload: {},
      ...adminCookies(),
    });
  }

  it("resets a dead delivery to pending and audits the operator command", async () => {
    const issuer = await seedIssuer();
    const deliveryId = await seedOutboxDelivery({
      issuerId: issuer.issuerId,
      status: "dead",
      attemptCount: 24,
    });

    const requeued = await requeue(deliveryId);
    expect(requeued.statusCode, requeued.body).toBe(200);

    const rows = await ctx.db
      .select()
      .from(schema.externalResultOutbox)
      .where(eq(schema.externalResultOutbox.id, deliveryId));
    expect(rows[0]!.status).toBe("pending");
    expect(rows[0]!.lockedAt).toBeNull();
    expect(rows[0]!.lockedBy).toBeNull();
    expect(rows[0]!.nextAttemptAt).toBeNull();
    // The claim charge stands — requeue re-arms the row, it does not reset
    // the bounded-retry budget (D8.4 :1641 attempts ceiling).
    expect(rows[0]!.attemptCount).toBe(24);

    // D12 :1949: the actor is the OPERATOR, the row names the delivery and
    // its charge; exactly one audit row composes with the transition.
    await ctx.drainAuditWritesStrict();
    const audits = await auditRows("integration.result_delivery.requeue");
    const ours = audits.filter((entry) => entry.targetId === deliveryId);
    expect(ours).toHaveLength(1);
    expect(ours[0]!.actorId).toBe(ctx.admin.id);
    expect(ours[0]!.metadata).toMatchObject({
      deliveryId,
      issuerId: issuer.issuerId,
      attemptCount: 24,
    });
  });

  it("is gated by IntegrationResultDeliveryRequeue (401 anonymous, 403 staff)", async () => {
    const issuer = await seedIssuer();
    const deliveryId = await seedOutboxDelivery({
      issuerId: issuer.issuerId,
      status: "dead",
    });

    const anonymous = await ctx.app.inject({
      method: "POST",
      url: `/api/integration/result-deliveries/${deliveryId}/requeue`,
      payload: {},
    });
    expect(anonymous.statusCode).toBe(401);

    const teacher = await ctx.app.inject({
      method: "POST",
      url: `/api/integration/result-deliveries/${deliveryId}/requeue`,
      payload: {},
      ...teacherCookies(),
    });
    expect(teacher.statusCode, teacher.body).toBe(403);

    // The gate is real: neither probe moved the row.
    const rows = await ctx.db
      .select()
      .from(schema.externalResultOutbox)
      .where(eq(schema.externalResultOutbox.id, deliveryId));
    expect(rows[0]!.status).toBe("dead");
  });

  it("404s on unknown or cross-org deliveries and 409s on non-dead rows", async () => {
    const issuer = await seedIssuer();
    const pendingId = await seedOutboxDelivery({
      issuerId: issuer.issuerId,
      status: "pending",
    });

    const missing = await requeue(randomUUID());
    expect(missing.statusCode, missing.body).toBe(404);

    const crossOrgIssuer = await createExternalIssuerRepo(ctx.db).create(
      tenantCtx(otherOrgId),
      {
        issuerKey: `other-org-${randomUUID().slice(0, 10)}`,
        displayName: "Other Org Upstream",
        algorithm: "RS256",
        publicKey: PUBLIC_PEM,
        keyFingerprint: hashToken(PUBLIC_PEM),
      },
    );
    const crossOrgId = await seedOutboxDelivery({
      issuerId: crossOrgIssuer.id,
      organizationId: otherOrgId,
      status: "dead",
    });
    const crossOrg = await requeue(crossOrgId);
    expect(crossOrg.statusCode, crossOrg.body).toBe(404);

    // Only dead rows requeue — a live row is a state conflict, not a requeue.
    const live = await requeue(pendingId);
    expect(live.statusCode, live.body).toBe(409);
    const rows = await ctx.db
      .select()
      .from(schema.externalResultOutbox)
      .where(eq(schema.externalResultOutbox.id, pendingId));
    expect(rows[0]!.status).toBe("pending");
  });
});
