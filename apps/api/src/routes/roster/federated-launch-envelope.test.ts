import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createSign, generateKeyPairSync, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { RequestContext } from "@exam/domain";
import { hashToken } from "@exam/auth/tokens";
import { schema } from "@exam/db/schema/pg";
import { createExternalIssuerRepo } from "@exam/db/repository/externalIssuerRepo";
import { createExternalExamBindingRepo } from "@exam/db/repository/externalExamBindingRepo";
import { createExternalIdentityBindingRepo } from "@exam/db/repository/externalIdentityBindingRepo";
import { createCandidateRepo } from "@exam/db/repository/candidateRepo";
import { createEnrollmentRepo } from "@exam/db/repository/enrollmentRepo";
import { resetRuntimeConfigForTest } from "../../config/runtimeConfig.js";
import { resetResolvedProductConfigurationForTest } from "../../product/compositionRoot.js";
import type { TestContext } from "../testHelpers.js";
import { buildTestApp } from "../testHelpers.js";
import { registerApiRouteModules } from "../registerApiRouteModules.js";

/**
 * ADR-031 D14 (FEDERATED_LAUNCH envelope, :2072-2080, #645 C4.4).
 *
 * The envelope claim is measured on REAL PostgreSQL and RECORDED — no wall
 * clock threshold is frozen (the Mode C precedent). What this file pins as
 * deterministic CI assertions:
 *
 *   1. the chain never touches the Argon2/password path (a source-scan of
 *      the launch chain files);
 *   2. the chain makes NO outbound network call (a fetch tripwire around the
 *      real request — verification uses only the local whitelisted public
 *      key, D3.4);
 *   3. the asymmetric signature is verified exactly ONCE in the normal case
 *      and at most TWICE inside the key-overlap window (D3.4 :957-958);
 *   4. the launch transaction's write set is the bounded row-class list.
 *
 * Red state: the launch route/verifier modules do not exist, so every
 * envelope assertion fails today against the missing endpoint.
 */

/** Wraps the asymmetric mechanism with a counter once the module lands. */
const verificationCounter = { asymmetricVerify: 0 };

vi.mock("@exam/auth/launchGrant", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@exam/auth/launchGrant")>();
  const wrapped: Record<string, unknown> = { ...actual };
  const real = actual.verifyLaunchGrantToken.bind(actual);
  wrapped.verifyLaunchGrantToken = (...args: Parameters<typeof real>) => {
    verificationCounter.asymmetricVerify += 1;
    return real(...args);
  };
  return wrapped as typeof actual;
});

const ORIGINAL_APPEND = process.env.PRODUCT_CAPABILITIES_APPEND;
const ORIGINAL_AUDIENCE = process.env.FEDERATION_AUDIENCE;

const FIXED_NOW = new Date("2026-06-01T09:00:00.000Z");
const HOUR_MS = 60 * 60 * 1_000;
const AUDIENCE = "launch-envelope.exam.internal";

const FEDERATION_ROUTE_FILE = new URL(
  "../../../src/routes/federation.ts",
  import.meta.url,
);
const VERIFIER_FILE = new URL(
  "../../../src/lib/federation/launchGrantVerifier.ts",
  import.meta.url,
);

const KEY_PAIR = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PRIVATE_PEM = KEY_PAIR.privateKey.export({
  type: "pkcs8",
  format: "pem",
}) as string;
const PUBLIC_PEM = KEY_PAIR.publicKey.export({
  type: "spki",
  format: "pem",
}) as string;
const OLD_KEY_PAIR = generateKeyPairSync("rsa", { modulusLength: 2048 });
const OLD_PRIVATE_PEM = OLD_KEY_PAIR.privateKey.export({
  type: "pkcs8",
  format: "pem",
}) as string;
const OLD_PUBLIC_PEM = OLD_KEY_PAIR.publicKey.export({
  type: "spki",
  format: "pem",
}) as string;

let ctx: TestContext;
let courseId: string;
let outboundFetchCalls = 0;
const realFetch = globalThis.fetch;

function useFederatedCeiling(): void {
  process.env.PRODUCT_CAPABILITIES_APPEND = "admission.federated";
  process.env.FEDERATION_AUDIENCE = AUDIENCE;
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
}

function tenantCtx(): RequestContext {
  return {
    actorId: ctx.admin.id,
    organizationId: ctx.org.id,
    role: "Admin",
    permissions: [],
    sessionId: "seed",
    targetOrganizationId: ctx.org.id,
  };
}

async function seedExam(): Promise<string> {
  const id = randomUUID();
  const now = FIXED_NOW;
  await ctx.db.insert(schema.exams).values({
    id,
    organizationId: ctx.org.id,
    title: `Launch Envelope ${id.slice(0, 4)}`,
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
    questionIds: [],
    questionSnapshot: [],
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

async function seedIssuer(
  overrides: { allowJit?: boolean; overlapWindow?: boolean } = {},
): Promise<{ issuerId: string; issuerKey: string }> {
  const issuerKey = `envelope-${randomUUID().slice(0, 12)}`;
  const issuer = await createExternalIssuerRepo(ctx.db).create(tenantCtx(), {
    issuerKey,
    displayName: `Envelope ${issuerKey.slice(-4)}`,
    algorithm: "RS256",
    publicKey: PUBLIC_PEM,
    keyFingerprint: hashToken(PUBLIC_PEM),
  });
  const updates: Record<string, unknown> = {};
  if (overrides.allowJit !== undefined) updates.allowJit = overrides.allowJit;
  if (overrides.overlapWindow) {
    updates.previousPublicKey = OLD_PUBLIC_PEM;
    updates.previousKeyExpiresAt = new Date(FIXED_NOW.getTime() + 60_000);
  }
  if (Object.keys(updates).length > 0) {
    await ctx.db
      .update(schema.externalIssuers)
      .set(updates)
      .where(eq(schema.externalIssuers.id, issuer.id));
  }
  return { issuerId: issuer.id, issuerKey };
}

function b64u(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function signGrant(input: {
  issuerKey: string;
  subject: string;
  examKey: string;
  privateKey?: string;
  jti?: string;
}): string {
  const nowSec = Math.floor(ctx.app.now().getTime() / 1000);
  const payload = {
    iss: input.issuerKey,
    sub: input.subject,
    aud: AUDIENCE,
    iat: nowSec,
    exp: nowSec + 120,
    jti: input.jti ?? `jti-${randomUUID().replace(/-/g, "")}`,
    exam_key: input.examKey,
  };
  const signingInput = `${b64u({ alg: "RS256", typ: "exam-launch+jwt" })}.${b64u(payload)}`;
  const signer = createSign("RSA-SHA256");
  signer.update(signingInput);
  return `${signingInput}.${Buffer.from(signer.sign(input.privateKey ?? PRIVATE_PEM)).toString("base64url")}`;
}

async function seedE0Candidate(input: {
  issuerId: string;
  subject: string;
  examId: string;
}): Promise<string> {
  const profile = await createCandidateRepo(ctx.db).createUnboundProfile(
    tenantCtx(),
    {
      source: "federated",
      now: FIXED_NOW,
    },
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

type CountableTable =
  | typeof schema.launchGrants
  | typeof schema.admissionSessions
  | typeof schema.auditLogs
  | typeof schema.candidateProfiles
  | typeof schema.examEnrollments
  | typeof schema.examRosterEntries
  | typeof schema.examAttempts
  | typeof schema.attemptLeases
  | typeof schema.users
  | typeof schema.notifications
  | typeof schema.emailOutbox;

async function countOf(table: CountableTable): Promise<number> {
  const rows = await ctx.db.select().from(table);
  return rows.length;
}

interface LaunchFixture {
  grant: string;
}

/** Seeds one E0 candidate + binding on a fresh exam (fixture, not measured). */
async function seedLaunchFixture(): Promise<LaunchFixture> {
  const issuer = await seedIssuer();
  const examId = await seedExam();
  const subject = `envelope-subject-${randomUUID().slice(0, 8)}`;
  await seedE0Candidate({ issuerId: issuer.issuerId, subject, examId });
  const binding = await createExternalExamBindingRepo(ctx.db).create(
    tenantCtx(),
    {
      issuerId: issuer.issuerId,
      externalExamKey: `envelope-key-${randomUUID().slice(0, 8)}`,
      examId,
      allowJitEnrollment: false,
      createdBy: ctx.admin.id,
    },
  );
  return {
    grant: signGrant({
      issuerKey: issuer.issuerKey,
      subject,
      examKey: binding.externalExamKey,
    }),
  };
}

/** One real E0 launch through the public endpoint; returns the response. */
async function realLaunch(): Promise<{
  ok: boolean;
  statusCode: number;
  elapsedMs: number;
}> {
  const { grant } = await seedLaunchFixture();
  const started = Date.now();
  const res = await ctx.app.inject({
    method: "POST",
    url: "/api/federation/launch",
    payload: { grant },
  });
  const elapsedMs = Date.now() - started;
  // Measurement, not a threshold (D14 :2072-2073): recorded into the test
  // output for the slice's evidence; CI never gates on the number.
  console.info(
    JSON.stringify({
      envelope: "FEDERATED_LAUNCH",
      measured: { statusCode: res.statusCode, wallClockMs: elapsedMs },
    }),
  );
  return { ok: res.statusCode === 200, statusCode: res.statusCode, elapsedMs };
}

beforeAll(async () => {
  useFederatedCeiling();
  // Outbound-network tripwire: the launch chain must never call the outside
  // (D3.4 :967-968 — verification uses only the local whitelisted key).
  globalThis.fetch = (async (...args: Parameters<typeof realFetch>) => {
    outboundFetchCalls += 1;
    throw new Error(
      "FEDERATED_LAUNCH envelope: outbound network call attempted",
    );
  }) as typeof fetch;
  ctx = await buildTestApp(registerApiRouteModules);
  ctx.setNow(FIXED_NOW);
  courseId = randomUUID();
  await ctx.db.insert(schema.courses).values({
    id: courseId,
    organizationId: ctx.org.id,
    name: "Launch Envelope Course",
    code: `LEC-${courseId.slice(0, 4)}`,
    description: "",
    createdAt: FIXED_NOW,
    updatedAt: FIXED_NOW,
  });
}, 120_000);

afterAll(async () => {
  globalThis.fetch = realFetch;
  ctx.setNow(null);
  await ctx.cleanup();
  if (ORIGINAL_APPEND === undefined)
    delete process.env.PRODUCT_CAPABILITIES_APPEND;
  else process.env.PRODUCT_CAPABILITIES_APPEND = ORIGINAL_APPEND;
  if (ORIGINAL_AUDIENCE === undefined) delete process.env.FEDERATION_AUDIENCE;
  else process.env.FEDERATION_AUDIENCE = ORIGINAL_AUDIENCE;
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
}, 60_000);

describe("FEDERATED_LAUNCH envelope (ADR-031 D14 :2072-2080)", () => {
  it("keeps the launch chain off the Argon2/password path", () => {
    const chainFiles = [FEDERATION_ROUTE_FILE, VERIFIER_FILE];
    for (const file of chainFiles) {
      expect(
        existsSync(file),
        `${String(file)} must exist — the launch chain files are the envelope's subject`,
      ).toBe(true);
      const source = readFileSync(file, "utf8");
      expect(source, `${String(file)} must not import argon2`).not.toMatch(
        /argon2/i,
      );
      expect(
        source,
        `${String(file)} must not import the password mechanism`,
      ).not.toMatch(/@exam\/auth\/password/);
    }
  });

  it("verifies the signature locally with NO outbound network call", async () => {
    const result = await realLaunch();
    expect(result.statusCode, `launch failed: ${result.statusCode}`).toBe(200);
    expect(outboundFetchCalls).toBe(0);
  });

  it("performs the asymmetric verification exactly once in the normal case", async () => {
    verificationCounter.asymmetricVerify = 0;
    const result = await realLaunch();
    expect(result.statusCode, `launch failed: ${result.statusCode}`).toBe(200);
    expect(verificationCounter.asymmetricVerify).toBe(1);
  });

  it("verifies an old-key grant at most twice inside the overlap window (D3.4 :957-958)", async () => {
    const issuer = await seedIssuer({ overlapWindow: true });
    const examId = await seedExam();
    const subject = `overlap-${randomUUID().slice(0, 8)}`;
    await seedE0Candidate({ issuerId: issuer.issuerId, subject, examId });
    const binding = await createExternalExamBindingRepo(ctx.db).create(
      tenantCtx(),
      {
        issuerId: issuer.issuerId,
        externalExamKey: `overlap-key-${randomUUID().slice(0, 8)}`,
        examId,
        allowJitEnrollment: false,
        createdBy: ctx.admin.id,
      },
    );
    const externalExamKey = binding.externalExamKey;
    const grant = signGrant({
      issuerKey: issuer.issuerKey,
      subject,
      examKey: externalExamKey,
      privateKey: OLD_PRIVATE_PEM,
    });
    verificationCounter.asymmetricVerify = 0;
    const res = await ctx.app.inject({
      method: "POST",
      url: "/api/federation/launch",
      payload: { grant },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(verificationCounter.asymmetricVerify).toBeLessThanOrEqual(2);
    expect(verificationCounter.asymmetricVerify).toBeGreaterThanOrEqual(1);
  });

  it("bounds the launch transaction write set to the declared row classes", async () => {
    // Seed FIRST: the envelope counts the LAUNCH transaction's write set,
    // never the fixture rows.
    const { grant } = await seedLaunchFixture();
    const before = {
      grants: await countOf(schema.launchGrants),
      sessions: await countOf(schema.admissionSessions),
      audits: await countOf(schema.auditLogs),
      profiles: await countOf(schema.candidateProfiles),
      enrollments: await countOf(schema.examEnrollments),
      roster: await countOf(schema.examRosterEntries),
      attempts: await countOf(schema.examAttempts),
      leases: await countOf(schema.attemptLeases),
      users: await countOf(schema.users),
      notifications: await countOf(schema.notifications),
      email: await countOf(schema.emailOutbox),
    };
    const result = await ctx.app.inject({
      method: "POST",
      url: "/api/federation/launch",
      payload: { grant },
    });
    expect(result.statusCode, `launch failed: ${result.statusCode}`).toBe(200);
    const after = {
      grants: await countOf(schema.launchGrants),
      sessions: await countOf(schema.admissionSessions),
      audits: await countOf(schema.auditLogs),
      profiles: await countOf(schema.candidateProfiles),
      enrollments: await countOf(schema.examEnrollments),
      roster: await countOf(schema.examRosterEntries),
      attempts: await countOf(schema.examAttempts),
      leases: await countOf(schema.attemptLeases),
      users: await countOf(schema.users),
      notifications: await countOf(schema.notifications),
      email: await countOf(schema.emailOutbox),
    };
    // E0 path: grant evidence + session + one audit row. Nothing else.
    expect(after.grants).toBe(before.grants + 1);
    expect(after.sessions).toBe(before.sessions + 1);
    expect(after.audits).toBe(before.audits + 1);
    expect(after.profiles).toBe(before.profiles);
    expect(after.enrollments).toBe(before.enrollments);
    expect(after.roster).toBe(before.roster);
    expect(after.attempts).toBe(before.attempts);
    expect(after.leases).toBe(before.leases);
    expect(after.users).toBe(before.users);
    expect(after.notifications).toBe(before.notifications);
    expect(after.email).toBe(before.email);
  });
});
