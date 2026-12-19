import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createHmac,
  createSign,
  generateKeyPairSync,
  randomUUID,
} from "node:crypto";
import { Writable } from "node:stream";
import { and, eq, sql as drizzleSql } from "drizzle-orm";
import type { RequestContext } from "@exam/domain";
import { hashToken } from "@exam/auth/tokens";
import { schema } from "@exam/db/schema/pg";
import { createExternalIssuerRepo } from "@exam/db/repository/externalIssuerRepo";
import { createExternalExamBindingRepo } from "@exam/db/repository/externalExamBindingRepo";
import { createExternalIdentityBindingRepo } from "@exam/db/repository/externalIdentityBindingRepo";
import { createCandidateRepo } from "@exam/db/repository/candidateRepo";
import { createEnrollmentRepo } from "@exam/db/repository/enrollmentRepo";
import { admissionSessionExpiry } from "../../lib/examSessionPolicy.js";
import { resetRuntimeConfigForTest } from "../../config/runtimeConfig.js";
import { resetResolvedProductConfigurationForTest } from "../../product/compositionRoot.js";
import type { TestContext } from "../testHelpers.js";
import { buildTestApp } from "../testHelpers.js";
import {
  LogCapture,
  buildFaultSchemaApp,
  envelopeRequestIdOf,
} from "../dbFaultTestHelpers.js";
import { registerApiRouteModules } from "../registerApiRouteModules.js";

/**
 * SI5 gate-outage injection harnesses: both mocks WRAP (not replace) the
 * real repositories and pass through unless a test arms a failure, so the
 * rest of this file still exercises the genuine data path (same shape as
 * identityResolverFailure.test.ts).
 */
const admissionSessionRepoHarness = vi.hoisted(() => ({
  failure: null as Error | null,
}));

vi.mock("@exam/db/repository/admissionSessionRepo", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@exam/db/repository/admissionSessionRepo")
    >();
  return {
    ...actual,
    createAdmissionSessionRepo: (
      db: Parameters<typeof actual.createAdmissionSessionRepo>[0],
    ) => {
      const repo = actual.createAdmissionSessionRepo(db);
      return {
        ...repo,
        findByIdByTokenDigest: async (
          ...args: Parameters<typeof repo.findByIdByTokenDigest>
        ) => {
          if (admissionSessionRepoHarness.failure) {
            throw admissionSessionRepoHarness.failure;
          }
          return repo.findByIdByTokenDigest(...args);
        },
      };
    },
  };
});

const userRepoHarness = vi.hoisted(() => ({
  failure: null as Error | null,
}));

vi.mock("@exam/db/repository/userRepo", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@exam/db/repository/userRepo")>();
  return {
    ...actual,
    createUserRepo: (db: Parameters<typeof actual.createUserRepo>[0]) => {
      const repo = actual.createUserRepo(db);
      return {
        ...repo,
        findByOrganizationAndId: async (
          ...args: Parameters<typeof repo.findByOrganizationAndId>
        ) => {
          if (userRepoHarness.failure) {
            throw userRepoHarness.failure;
          }
          return repo.findByOrganizationAndId(...args);
        },
      };
    },
  };
});

/**
 * ADR-031 D4/D6/D7/D9/D12 (#645, C4.4): POST /federation/launch — the public
 * federated entry. The endpoint, the LaunchGrant verification funnel, the
 * launch redemption transaction and the audit projections do not exist yet
 * (Mode D has zero route code), so EVERY launch assertion fails today with
 * the canonical unmatched-request 404: the red is the missing endpoint, and
 * the same assertions become the green acceptance matrix.
 *
 * The app is built from the REAL route composition
 * (`registerApiRouteModules`), so the green implementation is exercised
 * through its production mount and the closed-set metadata stays honest.
 */

const ORIGINAL_PRESET = process.env.PRODUCT_PRESET;
const ORIGINAL_APPEND = process.env.PRODUCT_CAPABILITIES_APPEND;
const ORIGINAL_AUDIENCE = process.env.FEDERATION_AUDIENCE;

const FIXED_NOW = new Date("2026-06-01T09:00:00.000Z");
const HOUR_MS = 60 * 60 * 1_000;
const AUDIENCE = "launch-audience.exam.internal";
const FEDERATION_COOKIE = "admission-session";

const GRANT_KEY_PAIR = generateKeyPairSync("rsa", { modulusLength: 2048 });
const GRANT_PRIVATE = GRANT_KEY_PAIR.privateKey.export({
  type: "pkcs8",
  format: "pem",
}) as string;
const GRANT_PUBLIC = GRANT_KEY_PAIR.publicKey.export({
  type: "spki",
  format: "pem",
}) as string;
const OTHER_KEY_PAIR = generateKeyPairSync("rsa", { modulusLength: 2048 });
const OTHER_PRIVATE = OTHER_KEY_PAIR.privateKey.export({
  type: "pkcs8",
  format: "pem",
}) as string;

let ctx: TestContext;
let logLines: string[];
let courseId: string;
const questionId = randomUUID();

interface IssuerFixture {
  issuerId: string;
  issuerKey: string;
  privateKey: string;
  publicKey: string;
}

function useFederatedCeiling(): void {
  process.env.PRODUCT_CAPABILITIES_APPEND =
    "admission.roster,attempt.single_device,admission.provisional,admission.federated";
  process.env.FEDERATION_AUDIENCE = AUDIENCE;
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
  };
}

function adminCookies() {
  return { cookies: { "auth-token": ctx.adminToken } };
}

async function seedExam(
  overrides: {
    organizationId?: string;
    courseId?: string;
    status?: string;
    requireRosterAdmission?: boolean;
    requireSingleActiveDevice?: boolean;
  } = {},
): Promise<string> {
  const now = FIXED_NOW;
  const id = randomUUID();
  await ctx.db.insert(schema.exams).values({
    id,
    organizationId: overrides.organizationId ?? ctx.org.id,
    title: `Federated Launch ${id.slice(0, 4)}`,
    description: "",
    courseId: overrides.courseId ?? courseId,
    status: overrides.status ?? "published",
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
      requireRosterAdmission: overrides.requireRosterAdmission ?? false,
      requireSingleActiveDevice: overrides.requireSingleActiveDevice ?? false,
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

/** One RSA issuer row per test — issuer_key is deployment-unique (D3.1). */
async function seedIssuer(
  overrides: { allowJit?: boolean; disabled?: boolean } = {},
): Promise<IssuerFixture> {
  const issuerKey = `upstream-${randomUUID().slice(0, 12)}`;
  const issuer = await createExternalIssuerRepo(ctx.db).create(tenantCtx(), {
    issuerKey,
    displayName: `Upstream ${issuerKey.slice(-4)}`,
    algorithm: "RS256",
    publicKey: GRANT_PUBLIC,
    keyFingerprint: hashToken(GRANT_PUBLIC),
  });
  if (overrides.allowJit !== undefined || overrides.disabled !== undefined) {
    // Fixture-level ceiling flips: the issuer management commands (allow_jit,
    // disable) are the C4.5/C4.6 admin surface; the launch tests only need
    // the row state the launch transaction reads.
    await ctx.db
      .update(schema.externalIssuers)
      .set({
        ...(overrides.allowJit !== undefined
          ? { allowJit: overrides.allowJit }
          : {}),
        ...(overrides.disabled
          ? {
              status: "disabled" as const,
              disabledAt: FIXED_NOW,
              disabledBy: ctx.admin.id,
              disabledKeyFingerprint: hashToken(GRANT_PUBLIC),
            }
          : {}),
      })
      .where(eq(schema.externalIssuers.id, issuer.id));
  }
  return {
    issuerId: issuer.id,
    issuerKey,
    privateKey: GRANT_PRIVATE,
    publicKey: GRANT_PUBLIC,
  };
}

async function seedExamBinding(input: {
  issuerId: string;
  examId: string;
  externalExamKey?: string;
  allowJitEnrollment?: boolean;
}): Promise<{ bindingId: string; externalExamKey: string }> {
  const externalExamKey =
    input.externalExamKey ?? `key-${randomUUID().slice(0, 8)}`;
  const binding = await createExternalExamBindingRepo(ctx.db).create(
    tenantCtx(),
    {
      issuerId: input.issuerId,
      externalExamKey,
      examId: input.examId,
      allowJitEnrollment: input.allowJitEnrollment ?? false,
      createdBy: ctx.admin.id,
    },
  );
  return { bindingId: binding.id, externalExamKey };
}

/** E0 candidate: positive federated profile + staff binding + enrollment. */
async function seedFederatedCandidate(input: {
  issuerId: string;
  subject?: string;
  examId: string;
}): Promise<{ profileId: string; bindingId: string; subject: string }> {
  const subject = input.subject ?? `subject-${randomUUID().slice(0, 10)}`;
  const profile = await createCandidateRepo(ctx.db).createUnboundProfile(
    tenantCtx(),
    { source: "federated", now: FIXED_NOW },
  );
  const binding = await createExternalIdentityBindingRepo(ctx.db).create(
    tenantCtx(),
    {
      issuerId: input.issuerId,
      externalSubject: subject,
      candidateProfileId: profile.id,
      origin: "staff",
      createdBy: ctx.admin.id,
    },
  );
  await createEnrollmentRepo(ctx.db).ensureAssigned(tenantCtx(), {
    examId: input.examId,
    candidateId: profile.id,
    now: FIXED_NOW,
  });
  return { profileId: profile.id, bindingId: binding.id, subject };
}

function b64u(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function rsSign(signingInput: string, privateKeyPem: string): string {
  const signer = createSign("RSA-SHA256");
  signer.update(signingInput);
  return Buffer.from(signer.sign(privateKeyPem)).toString("base64url");
}

interface SignedGrant {
  token: string;
  jti: string;
  iatSec: number;
  expSec: number;
}

/** Hand-rolled RS256 LaunchGrant (the upstream issuer's job, not a product path). */
function signGrant(
  overrides: {
    issuerKey?: string;
    subject?: string;
    audience?: string;
    jti?: string;
    examKey?: string;
    ttlSec?: number;
    iatOffsetSec?: number;
    privateKey?: string;
    typ?: string;
    extraClaims?: Record<string, unknown>;
  } = {},
): SignedGrant {
  const nowSec = Math.floor(ctx.app.now().getTime() / 1000);
  const iatSec = nowSec + (overrides.iatOffsetSec ?? 0);
  const expSec = iatSec + (overrides.ttlSec ?? 120);
  const jti = overrides.jti ?? `jti-${randomUUID().replace(/-/g, "")}`;
  const payload: Record<string, unknown> = {
    iss: overrides.issuerKey ?? "missing-issuer",
    sub: overrides.subject ?? "subject-unbound",
    aud: overrides.audience ?? AUDIENCE,
    iat: iatSec,
    exp: expSec,
    jti,
    exam_key: overrides.examKey ?? "missing-key",
    ...(overrides.extraClaims ?? {}),
  };
  const header = { alg: "RS256", typ: overrides.typ ?? "exam-launch+jwt" };
  const signingInput = `${b64u(header)}.${b64u(payload)}`;
  return {
    token: `${signingInput}.${rsSign(signingInput, overrides.privateKey ?? GRANT_PRIVATE)}`,
    jti,
    iatSec,
    expSec,
  };
}

/** HS256 token shaped like an account session — the cross-protocol interjection probe. */
function hs256Grant(payload: Record<string, unknown>): string {
  const input = `${b64u({ alg: "HS256", typ: "JWT" })}.${b64u(payload)}`;
  const sig = createHmac("sha256", "interjected-account-secret")
    .update(input)
    .digest("base64url");
  return `${input}.${sig}`;
}

function launch(grant: string, cookies: Record<string, string> = {}) {
  return ctx.app.inject({
    method: "POST",
    url: "/api/federation/launch",
    payload: { grant },
    cookies,
  });
}

function invalidGrant(res: {
  statusCode: number;
  json: () => {
    error?: { code?: string; message?: string; requestId?: string };
  };
}): { code: string; message: string } {
  expect(res.statusCode, JSON.stringify(res.json())).toBe(401);
  expect(res.json().error?.code).toBe("LAUNCH_GRANT_INVALID");
  return { code: res.json().error!.code!, message: res.json().error!.message! };
}

function sessionCookieOf(res: {
  cookies: { name: string; value: string }[];
}): string {
  const cookie = res.cookies.find((entry) => entry.name === FEDERATION_COOKIE);
  expect(
    cookie?.value,
    "launch must deliver the admission-session cookie",
  ).toBeTruthy();
  return cookie!.value;
}

async function grantRow(jti: string) {
  const rows = await ctx.db
    .select()
    .from(schema.launchGrants)
    .where(eq(schema.launchGrants.jti, jti));
  return rows[0] ?? null;
}

async function grantRows() {
  return ctx.db.select().from(schema.launchGrants);
}

async function auditRowsByAction(action: string) {
  return ctx.db
    .select()
    .from(schema.auditLogs)
    .where(eq(schema.auditLogs.action, action));
}

async function sessionRows(examId: string) {
  return ctx.db
    .select()
    .from(schema.admissionSessions)
    .where(eq(schema.admissionSessions.examId, examId));
}

function sameShape(shapes: { code: string; message: string }[]): void {
  const unique = new Set(
    shapes.map((s) => JSON.stringify([s.code, s.message])),
  );
  expect(
    unique.size,
    `launch rejections must share ONE opaque shape (D4.2 same-shape rule); got ${[...unique].join(" | ")}`,
  ).toBe(1);
}

/** Issues + redeems a provisional ticket: an admission session for another candidate. */
async function otherCandidateSession(): Promise<{
  examId: string;
  cookie: string;
}> {
  const examId = await seedExam();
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
  const redeem = await ctx.app.inject({
    method: "POST",
    url: "/api/admission-sessions/redeem",
    payload: { token: issue.json().token as string },
  });
  expect(redeem.statusCode, redeem.body).toBe(200);
  return { examId, cookie: sessionCookieOf(redeem) };
}

beforeAll(async () => {
  useFederatedCeiling();
  logLines = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      logLines.push(chunk.toString());
      callback();
    },
  });
  ctx = await buildTestApp(registerApiRouteModules, {
    logger: { level: "info", stream },
  });
  ctx.setNow(FIXED_NOW);
  courseId = randomUUID();
  await ctx.db.insert(schema.courses).values({
    id: courseId,
    organizationId: ctx.org.id,
    name: "Federated Launch Course",
    code: `FLC-${courseId.slice(0, 4)}`,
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
}, 120_000);

afterAll(async () => {
  ctx.setNow(null);
  await ctx.cleanup();
  restoreEnv();
}, 60_000);

describe("POST /federation/launch — happy path and grant evidence (D7)", () => {
  it("launches an E0 candidate and mints a federated admission session", async () => {
    const issuer = await seedIssuer();
    const examId = await seedExam();
    const candidate = await seedFederatedCandidate({
      issuerId: issuer.issuerId,
      subject: "e0-candidate-1",
      examId,
    });
    const grant = signGrant({
      issuerKey: issuer.issuerKey,
      subject: candidate.subject,
      examKey: (await seedExamBinding({ issuerId: issuer.issuerId, examId }))
        .externalExamKey,
      jti: `jti-${randomUUID().replace(/-/g, "")}`,
    });

    const res = await launch(grant.token);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ launched: true, examId });
    const cookie = sessionCookieOf(res);

    // The evidence row mirrors the token's own claims verbatim (P5) and is
    // pinned to the E0 candidate in the same transaction (D7 :1282).
    const row = await grantRow(grant.jti);
    expect(row).not.toBeNull();
    expect(row!.issuerId).toBe(issuer.issuerId);
    expect(row!.examId).toBe(examId);
    expect(row!.candidateProfileId).toBe(candidate.profileId);
    expect(row!.iat.getTime()).toBe(grant.iatSec * 1000);
    expect(row!.expiresAt.getTime()).toBe(grant.expSec * 1000);
    expect(row!.consumedAt.getTime()).toBe(FIXED_NOW.getTime());

    // The session is federated-origin (D1): launch_grant_id set, credential
    // and roster locators NULL — and its TTL comes from the exam window
    // (SI3), not from the grant's 120 s exp.
    const sessions = await sessionRows(examId);
    expect(sessions).toHaveLength(1);
    const session = sessions[0]!;
    expect(session.rosterEntryId).toBeNull();
    expect(session.createdByCredentialId).toBeNull();
    expect(session.launchGrantId).toBe(row!.id);
    expect(session.candidateProfileId).toBe(candidate.profileId);
    expect(session.revokedAt).toBeNull();
    expect(session.expiresAt.getTime()).toBe(
      admissionSessionExpiry(
        {
          closeAt: new Date(FIXED_NOW.getTime() + 24 * HOUR_MS),
        } as never,
        FIXED_NOW,
      ).getTime(),
    );
    expect(session.expiresAt.getTime()).toBeGreaterThan(
      FIXED_NOW.getTime() + (grant.expSec - grant.iatSec) * 1000,
    );
    void cookie;
  });

  it("records the launch audit as candidate: with no token material (D7/D12)", async () => {
    const issuer = await seedIssuer();
    const examId = await seedExam();
    const candidate = await seedFederatedCandidate({
      issuerId: issuer.issuerId,
      subject: "audit-candidate",
      examId,
    });
    const { externalExamKey } = await seedExamBinding({
      issuerId: issuer.issuerId,
      examId,
    });
    const grant = signGrant({
      issuerKey: issuer.issuerKey,
      subject: candidate.subject,
      examKey: externalExamKey,
    });
    const res = await launch(grant.token);
    expect(res.statusCode, res.body).toBe(200);

    const grantRecord = await grantRow(grant.jti);
    expect(grantRecord).not.toBeNull();
    const audits = await auditRowsByAction("integration.launch.redeem");
    // The audit TARGETS the launch_grants evidence row (D12 :1933); the
    // payload carries issuer/exam/session anchors, not the jti.
    const mine = audits.filter((entry) => entry.targetId === grantRecord!.id);
    expect(mine).toHaveLength(1);
    expect(mine[0]!.actorId).toBe(`candidate:${candidate.profileId}`);
    const metadata = mine[0]!.metadata as Record<string, unknown>;
    expect(metadata).toMatchObject({ issuerId: issuer.issuerId, examId });
    // D12 red lines: no grant token, no fragments, no display claims.
    const serialized = JSON.stringify(metadata);
    expect(serialized).not.toContain(grant.token);
    expect(serialized).not.toContain("eyJ");
  });
});

describe("POST /federation/launch — same-shape rejection matrix (D4.2)", () => {
  it("rejects every verification failure with ONE opaque 401 shape", async () => {
    const issuer = await seedIssuer();
    const examId = await seedExam();
    const candidate = await seedFederatedCandidate({
      issuerId: issuer.issuerId,
      subject: "matrix-candidate",
      examId,
    });
    const { externalExamKey } = await seedExamBinding({
      issuerId: issuer.issuerId,
      examId,
    });
    const disabledIssuer = await seedIssuer({ disabled: true });

    const shapes: { code: string; message: string }[] = [];
    const record = async (res: Parameters<typeof invalidGrant>[0]) => {
      shapes.push(invalidGrant(res));
    };

    await record(await launch("not-a-jwt"));
    await record(await launch("aaa.bbb"));
    await record(
      await launch(
        signGrant({
          issuerKey: "unknown-issuer",
          subject: candidate.subject,
          examKey: externalExamKey,
        }).token,
      ),
    );
    await record(
      await launch(
        signGrant({
          issuerKey: disabledIssuer.issuerKey,
          subject: candidate.subject,
          examKey: externalExamKey,
        }).token,
      ),
    );
    await record(
      await launch(
        signGrant({
          issuerKey: issuer.issuerKey,
          subject: candidate.subject,
          examKey: externalExamKey,
          typ: "JWT",
        }).token,
      ),
    );
    await record(
      await launch(
        signGrant({
          issuerKey: issuer.issuerKey,
          subject: candidate.subject,
          examKey: externalExamKey,
          privateKey: OTHER_PRIVATE,
        }).token,
      ),
    );
    // Cross-protocol interjection: an HS256 account-style token must fail the
    // same opaque way (D4.1 :997-1001).
    await record(
      await launch(
        hs256Grant({
          iss: issuer.issuerKey,
          sub: candidate.subject,
          aud: AUDIENCE,
          iat: Math.floor(ctx.app.now().getTime() / 1000),
          exp: Math.floor(ctx.app.now().getTime() / 1000) + 120,
          jti: `jti-${randomUUID().replace(/-/g, "")}`,
          exam_key: externalExamKey,
        }),
      ),
    );
    await record(
      await launch(
        signGrant({
          issuerKey: issuer.issuerKey,
          subject: candidate.subject,
          examKey: externalExamKey,
          audience: "https://other.deploy/federation",
        }).token,
      ),
    );
    await record(
      await launch(
        signGrant({
          issuerKey: issuer.issuerKey,
          subject: candidate.subject,
          examKey: externalExamKey,
          ttlSec: -1,
        }).token,
      ),
    );
    await record(
      await launch(
        signGrant({
          issuerKey: issuer.issuerKey,
          subject: candidate.subject,
          examKey: externalExamKey,
          iatOffsetSec: 61,
        }).token,
      ),
    );
    await record(
      await launch(
        signGrant({
          issuerKey: issuer.issuerKey,
          subject: candidate.subject,
          examKey: externalExamKey,
          ttlSec: 400,
        }).token,
      ),
    );
    await record(
      await launch(
        signGrant({
          issuerKey: issuer.issuerKey,
          subject: candidate.subject,
          examKey: externalExamKey,
          jti: "short",
        }).token,
      ),
    );
    // No active binding for this exam_key under THIS issuer.
    await record(
      await launch(
        signGrant({
          issuerKey: issuer.issuerKey,
          subject: candidate.subject,
          examKey: `unbound-${randomUUID().slice(0, 8)}`,
        }).token,
      ),
    );
    // requireRosterAdmission exams never admit through the public entry.
    const rosterExam = await seedExam({ requireRosterAdmission: true });
    const { externalExamKey: rosterKey } = await seedExamBinding({
      issuerId: issuer.issuerId,
      examId: rosterExam,
    });
    await record(
      await launch(
        signGrant({
          issuerKey: issuer.issuerKey,
          subject: candidate.subject,
          examKey: rosterKey,
        }).token,
      ),
    );

    expect(shapes.length).toBeGreaterThanOrEqual(13);
    sameShape(shapes);
    void examId;
  });

  it("rejects canceled and archived exams with the same shape (lock-in re-check contract)", async () => {
    const issuer = await seedIssuer();
    const canceled = await seedExam({ status: "canceled" });
    const candidate = await seedFederatedCandidate({
      issuerId: issuer.issuerId,
      subject: "canceled-candidate",
      examId: canceled,
    });
    const shapes: { code: string; message: string }[] = [];
    const { externalExamKey: canceledKey } = await seedExamBinding({
      issuerId: issuer.issuerId,
      examId: canceled,
      externalExamKey: `dead-${randomUUID().slice(0, 6)}`,
    });
    shapes.push(
      invalidGrant(
        await launch(
          signGrant({
            issuerKey: issuer.issuerKey,
            subject: candidate.subject,
            examKey: canceledKey,
          }).token,
        ),
      ),
    );
    const archived = await seedExam({ status: "archived" });
    const { externalExamKey: archivedKey } = await seedExamBinding({
      issuerId: issuer.issuerId,
      examId: archived,
      externalExamKey: `dead-${randomUUID().slice(0, 6)}`,
    });
    shapes.push(
      invalidGrant(
        await launch(
          signGrant({
            issuerKey: issuer.issuerKey,
            subject: candidate.subject,
            examKey: archivedKey,
          }).token,
        ),
      ),
    );
    sameShape(shapes);
  });

  it("rejects a grant whose exam binding was revoked, even with JIT enabled", async () => {
    const issuer = await seedIssuer({ allowJit: true });
    const examId = await seedExam();
    const { externalExamKey } = await seedExamBinding({
      issuerId: issuer.issuerId,
      examId,
      allowJitEnrollment: true,
    });
    const binding = await createExternalExamBindingRepo(
      ctx.db,
    ).findActiveByIssuerAndExamKey(
      tenantCtx(),
      issuer.issuerId,
      externalExamKey,
    );
    await ctx.db
      .update(schema.externalExamBindings)
      .set({ status: "revoked", revokedAt: FIXED_NOW, revokedBy: ctx.admin.id })
      .where(eq(schema.externalExamBindings.id, binding!.id));
    const grant = signGrant({
      issuerKey: issuer.issuerKey,
      subject: `revoked-binding-${randomUUID().slice(0, 6)}`,
      examKey: externalExamKey,
    });
    invalidGrant(await launch(grant.token));
  });

  it("answers 400 VALIDATION_ERROR for a missing or oversized grant body (D4.1 :1002)", async () => {
    const missing = await ctx.app.inject({
      method: "POST",
      url: "/api/federation/launch",
      payload: {},
    });
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error?.code).toBe("VALIDATION_ERROR");
    const oversized = await ctx.app.inject({
      method: "POST",
      url: "/api/federation/launch",
      payload: { grant: "g".repeat(8193) },
    });
    expect(oversized.statusCode).toBe(400);
    expect(oversized.json().error?.code).toBe("VALIDATION_ERROR");
  });

  it("logs each failure as a structured warn with category+issuerKey+requestId and NO token material (D4.2 :1033-1034)", async () => {
    const issuer = await seedIssuer();
    const examId = await seedExam();
    const candidate = await seedFederatedCandidate({
      issuerId: issuer.issuerId,
      subject: "failure-log-candidate",
      examId,
    });
    const { externalExamKey } = await seedExamBinding({
      issuerId: issuer.issuerId,
      examId,
    });
    const grant = signGrant({
      issuerKey: issuer.issuerKey,
      subject: candidate.subject,
      examKey: externalExamKey,
      audience: "https://wrong.deploy/federation",
    });

    const res = await launch(grant.token);
    invalidGrant(res);

    const warnLines = logLines.filter(
      (line) =>
        line.includes('"level":40') &&
        line.includes("federated_launch_rejected"),
    );
    expect(
      warnLines.length,
      `expected a structured launch-failure warn among ${JSON.stringify(logLines.filter((l) => l.includes('"level":40')))}`,
    ).toBeGreaterThan(0);
    const warnLine = warnLines.find((line) => line.includes(issuer.issuerKey));
    expect(warnLine).toBeDefined();
    expect(warnLine).toContain(issuer.issuerKey);
    expect(warnLine).not.toContain(grant.token);
    expect(warnLine).not.toContain(grant.token.slice(0, 16));
    expect(warnLine).not.toContain("eyJ");
  });
});

describe("POST /federation/launch — replay and cookie gates (D7 :1297-1316)", () => {
  it("answers 409 ACCOUNT_SESSION_ACTIVE for a valid account cookie WITHOUT verifying the grant", async () => {
    await seedIssuer();
    await seedExam();
    const grantsBefore = (await grantRows()).length;
    const res = await launch("totally-invalid-grant", {
      "auth-token": ctx.candidateToken,
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error?.code).toBe("ACCOUNT_SESSION_ACTIVE");
    expect((await grantRows()).length).toBe(grantsBefore);
  });

  it("arbitrates replay BEFORE the admission-session gate: consumed jti is 401, never 409", async () => {
    const issuer = await seedIssuer();
    const examId = await seedExam();
    const candidate = await seedFederatedCandidate({
      issuerId: issuer.issuerId,
      subject: "replay-candidate",
      examId,
    });
    const { externalExamKey } = await seedExamBinding({
      issuerId: issuer.issuerId,
      examId,
    });
    const first = signGrant({
      issuerKey: issuer.issuerKey,
      subject: candidate.subject,
      examKey: externalExamKey,
    });
    const firstRes = await launch(first.token);
    expect(firstRes.statusCode, firstRes.body).toBe(200);
    const cookie = sessionCookieOf(firstRes);

    // A second grant for the same candidate: idempotent reuse of the live
    // session (gate row 3).
    const second = signGrant({
      issuerKey: issuer.issuerKey,
      subject: candidate.subject,
      examKey: externalExamKey,
    });
    const secondRes = await launch(second.token, {
      [FEDERATION_COOKIE]: cookie,
    });
    expect(secondRes.statusCode, secondRes.body).toBe(200);

    // Replay of the FIRST grant — even while holding the candidate's own
    // valid session cookie — must end in the same-shape 401, never a 409
    // that would separate "real but consumed" from "invalid" (D7 :1300-1303).
    invalidGrant(await launch(first.token, { [FEDERATION_COOKIE]: cookie }));
  });

  it("gate row 2: no cookie + in-progress attempt → same-shape 401, grant NOT consumed", async () => {
    const issuer = await seedIssuer();
    const examId = await seedExam();
    const candidate = await seedFederatedCandidate({
      issuerId: issuer.issuerId,
      subject: "inprogress-candidate",
      examId,
    });
    const { externalExamKey } = await seedExamBinding({
      issuerId: issuer.issuerId,
      examId,
    });
    const first = signGrant({
      issuerKey: issuer.issuerKey,
      subject: candidate.subject,
      examKey: externalExamKey,
    });
    const firstRes = await launch(first.token);
    expect(firstRes.statusCode, firstRes.body).toBe(200);
    const start = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/start`,
      cookies: { [FEDERATION_COOKIE]: sessionCookieOf(firstRes) },
    });
    expect(start.statusCode, start.body).toBe(201);

    // Lose the cookie (browser restart) while the attempt stays in progress.
    await ctx.db
      .update(schema.admissionSessions)
      .set({ revokedAt: ctx.app.now() })
      .where(eq(schema.admissionSessions.examId, examId));

    const retry = signGrant({
      issuerKey: issuer.issuerKey,
      subject: candidate.subject,
      examKey: externalExamKey,
    });
    const res = await launch(retry.token);
    invalidGrant(res);
    expect(
      await grantRow(retry.jti),
      "the in-progress gate must not consume the grant (D7 :1410-1411)",
    ).toBeNull();
  });

  it("gate row 4: another candidate's session → 409 ADMISSION_SESSION_ACTIVE, grant NOT consumed", async () => {
    const issuer = await seedIssuer();
    const examId = await seedExam();
    const candidate = await seedFederatedCandidate({
      issuerId: issuer.issuerId,
      subject: "other-cookie-candidate",
      examId,
    });
    const { externalExamKey } = await seedExamBinding({
      issuerId: issuer.issuerId,
      examId,
    });
    const other = await otherCandidateSession();
    const grant = signGrant({
      issuerKey: issuer.issuerKey,
      subject: candidate.subject,
      examKey: externalExamKey,
    });
    const res = await launch(grant.token, {
      [FEDERATION_COOKIE]: other.cookie,
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error?.code).toBe("ADMISSION_SESSION_ACTIVE");
    expect(await grantRow(grant.jti)).toBeNull();
  });

  it("gate row 3: same (candidate, exam) cookie reuses the session and never revokes", async () => {
    const issuer = await seedIssuer();
    const examId = await seedExam();
    const candidate = await seedFederatedCandidate({
      issuerId: issuer.issuerId,
      subject: "reuse-candidate",
      examId,
    });
    const { externalExamKey } = await seedExamBinding({
      issuerId: issuer.issuerId,
      examId,
    });
    const first = signGrant({
      issuerKey: issuer.issuerKey,
      subject: candidate.subject,
      examKey: externalExamKey,
    });
    const firstRes = await launch(first.token);
    expect(firstRes.statusCode, firstRes.body).toBe(200);
    const cookie = sessionCookieOf(firstRes);
    const before = await sessionRows(examId);
    expect(before).toHaveLength(1);

    const second = signGrant({
      issuerKey: issuer.issuerKey,
      subject: candidate.subject,
      examKey: externalExamKey,
    });
    const secondRes = await launch(second.token, {
      [FEDERATION_COOKIE]: cookie,
    });
    expect(secondRes.statusCode, secondRes.body).toBe(200);
    expect(secondRes.json()).toEqual({ launched: true, examId });
    const after = await sessionRows(examId);
    expect(after).toHaveLength(1);
    expect(after[0]!.id).toBe(before[0]!.id);
    expect(after[0]!.revokedAt).toBeNull();
    // The reused grant is still consumed and pinned (evidence row exists).
    expect((await grantRow(second.jti))?.candidateProfileId).toBe(
      candidate.profileId,
    );
  });
});

describe("POST /federation/launch — gate dependency outage (SI5 :438-440)", () => {
  it("auth-token gate: an account-session resolution outage fails closed 503 AUTHZ_UNAVAILABLE without reading the grant", async () => {
    await seedIssuer();
    await seedExam();
    const grantsBefore = (await grantRows()).length;
    userRepoHarness.failure = new Error(
      "storage outage during account-session resolution",
    );
    let res: Awaited<ReturnType<typeof launch>>;
    try {
      // The grant is deliberately garbage: hitting 503 instead of a
      // verification 401 proves the gate judged BEFORE any verification
      // work (D7 :1297-1298).
      res = await launch("outage-probe-grant", {
        "auth-token": ctx.candidateToken,
      });
    } finally {
      userRepoHarness.failure = null;
    }
    expect(res.statusCode, res.body).toBe(503);
    expect(res.json().error?.code).toBe("AUTHZ_UNAVAILABLE");
    expect((await grantRows()).length).toBe(grantsBefore);
  });

  it("admission-session gate: a cookie-read outage fails closed 503 AUTHZ_UNAVAILABLE, grant NOT consumed", async () => {
    const issuer = await seedIssuer();
    const examId = await seedExam();
    const candidate = await seedFederatedCandidate({
      issuerId: issuer.issuerId,
      subject: "cookie-outage-candidate",
      examId,
    });
    const { externalExamKey } = await seedExamBinding({
      issuerId: issuer.issuerId,
      examId,
    });
    const grant = signGrant({
      issuerKey: issuer.issuerKey,
      subject: candidate.subject,
      examKey: externalExamKey,
    });

    admissionSessionRepoHarness.failure = new Error(
      "storage outage while resolving the admission-session cookie",
    );
    let res: Awaited<ReturnType<typeof launch>>;
    try {
      res = await launch(grant.token, {
        [FEDERATION_COOKIE]: "cookie-present-but-unresolvable",
      });
    } finally {
      admissionSessionRepoHarness.failure = null;
    }
    // SI5 :438-440: an unavailable decision dependency is NOT a grant
    // rejection — it fails closed as the discriminable operational 503, and
    // the rollback leaves the grant row unconsumed and no session minted.
    expect(res.statusCode, res.body).toBe(503);
    expect(res.json().error?.code).toBe("AUTHZ_UNAVAILABLE");
    expect(await grantRow(grant.jti)).toBeNull();
    expect(
      await sessionRows(examId),
      "no session may be minted while the gate cannot judge",
    ).toHaveLength(0);
  });

  it("auth-token gate: a REAL PostgreSQL outage fails closed 503 AUTHZ_UNAVAILABLE without reading the grant (#1110)", async () => {
    // Real-PG owner for the two stub cases above — no harness arming, no
    // repo shadow: the gate rides the FULL production account chain (user
    // lookup → assignment authority loader) against a schema THIS test owns
    // (shared dbFaultTestHelpers composition). user_role_assignments is
    // dropped inside the owned schema while users stays reachable, so T1
    // passes and the loader query is the first statement to hit the missing
    // relation — the gate cannot judge, and the launch fails closed BEFORE
    // any grant verification work (the garbage grant proves the ordering:
    // verification would answer 401 LAUNCH_GRANT_INVALID, not 503).
    const faultLogs = new LogCapture();
    const faultApp = await buildFaultSchemaApp(faultLogs, "apifaultfederated");
    try {
      await faultApp.control.db.execute(
        drizzleSql`DROP TABLE ${schema.userRoleAssignments}`,
      );
      const grantsBefore = await faultApp.control.db
        .select()
        .from(schema.launchGrants);
      expect(grantsBefore).toHaveLength(0);

      const res = await faultApp.app.inject({
        method: "POST",
        url: "/api/federation/launch",
        payload: { grant: "outage-probe-grant" },
        cookies: { "auth-token": faultApp.adminToken },
      });
      expect(res.statusCode, res.body).toBe(503);
      expect(res.json().error?.code).toBe("AUTHZ_UNAVAILABLE");
      // The 503 came from the real account-resolution outage: the loader's
      // operational-failure line (reason db_error) carries the envelope
      // requestId — the gate judged the real chain, not the grant.
      const lines = faultLogs.find(
        "authenticate: assignment authority resolution failed — fail closed",
      );
      expect(lines.length).toBe(1);
      expect(lines[0]!.reason).toBe("db_error");
      expect(lines[0]!.requestId).toBe(envelopeRequestIdOf(res));
      // Nothing consumed or minted while the gate could not judge.
      const grantsAfter = await faultApp.control.db
        .select()
        .from(schema.launchGrants);
      expect(grantsAfter).toHaveLength(0);
    } finally {
      await faultApp.cleanup();
    }
  }, 120_000);
});

describe("POST /federation/launch — E0/E1 admission decisions (D6)", () => {
  it("E0 fail-closed: binding without enrollment and without JIT → 401, nothing written", async () => {
    const issuer = await seedIssuer({ allowJit: false });
    const examId = await seedExam();
    const { externalExamKey } = await seedExamBinding({
      issuerId: issuer.issuerId,
      examId,
      allowJitEnrollment: false,
    });
    const profile = await createCandidateRepo(ctx.db).createUnboundProfile(
      tenantCtx(),
      {
        source: "federated",
        now: FIXED_NOW,
      },
    );
    await createExternalIdentityBindingRepo(ctx.db).create(tenantCtx(), {
      issuerId: issuer.issuerId,
      externalSubject: "e0-missing-enrollment",
      candidateProfileId: profile.id,
      origin: "staff",
      createdBy: ctx.admin.id,
    });
    const enrollmentsBefore = await ctx.db
      .select()
      .from(schema.examEnrollments)
      .where(eq(schema.examEnrollments.candidateId, profile.id));
    expect(enrollmentsBefore).toHaveLength(0);

    const grant = signGrant({
      issuerKey: issuer.issuerKey,
      subject: "e0-missing-enrollment",
      examKey: externalExamKey,
    });
    invalidGrant(await launch(grant.token));
    expect(await grantRow(grant.jti)).toBeNull();
    expect(
      await ctx.db
        .select()
        .from(schema.examEnrollments)
        .where(eq(schema.examEnrollments.candidateId, profile.id)),
    ).toHaveLength(0);
  });

  it("E1: double authorization JIT-provisions profile, binding and enrollment with TWO audits", async () => {
    const issuer = await seedIssuer({ allowJit: true });
    const examId = await seedExam();
    const { externalExamKey } = await seedExamBinding({
      issuerId: issuer.issuerId,
      examId,
      allowJitEnrollment: true,
    });
    const subject = `jit-${randomUUID().slice(0, 10)}`;
    const grant = signGrant({
      issuerKey: issuer.issuerKey,
      subject,
      examKey: externalExamKey,
    });

    const res = await launch(grant.token);
    expect(res.statusCode, res.body).toBe(200);
    const examIdFromGrant = res.json().examId as string;
    expect(examIdFromGrant).toBe(examId);

    // The JIT profile is a REAL institutional profile (D6): user NULL,
    // source 'federated', empty fields.
    const profiles = await ctx.db
      .select()
      .from(schema.candidateProfiles)
      .where(
        and(
          eq(schema.candidateProfiles.organizationId, ctx.org.id),
          eq(schema.candidateProfiles.source, "federated"),
        ),
      );
    const grantRecord = await grantRow(grant.jti);
    const mine = profiles.find((p) => p.id === grantRecord?.candidateProfileId);
    expect(mine).toBeDefined();
    expect(mine!.userId).toBeNull();
    expect(mine!.fields).toEqual({});

    const binding = await createExternalIdentityBindingRepo(
      ctx.db,
    ).findActiveByIssuerAndSubject(tenantCtx(), issuer.issuerId, subject);
    expect(binding?.origin).toBe("jit");
    expect(binding?.candidateProfileId).toBe(mine!.id);

    const enrollment = await ctx.db
      .select()
      .from(schema.examEnrollments)
      .where(eq(schema.examEnrollments.candidateId, mine!.id));
    expect(enrollment).toHaveLength(1);
    expect(enrollment[0]!.status).toBe("assigned");

    // Two audit rows in the launch transaction: the redemption (candidate:)
    // and the JIT provisioning (issuer:).
    const grantRecordForAudit = await grantRow(grant.jti);
    const redeems = await auditRowsByAction("integration.launch.redeem");
    expect(
      redeems.some((entry) => entry.targetId === grantRecordForAudit!.id),
    ).toBe(true);
    const jits = await auditRowsByAction("integration.jit.provision");
    const jitMine = jits.find(
      (entry) =>
        (entry.metadata as Record<string, unknown>).launchGrantId ===
        grantRecordForAudit?.id,
    );
    expect(
      jitMine,
      "JIT provisioning must be audited (D6 :1233-1236)",
    ).toBeDefined();
    expect(jitMine!.actorId).toBe(`issuer:${issuer.issuerId}`);
  });

  it("E1 denied when only ONE of the two JIT grants is open", async () => {
    const issuerHalf = await seedIssuer({ allowJit: true });
    const examHalf = await seedExam();
    const { externalExamKey: halfKey } = await seedExamBinding({
      issuerId: issuerHalf.issuerId,
      examId: examHalf,
      allowJitEnrollment: false,
    });
    const grantHalf = signGrant({
      issuerKey: issuerHalf.issuerKey,
      subject: `half-jit-${randomUUID().slice(0, 6)}`,
      examKey: halfKey,
    });
    invalidGrant(await launch(grantHalf.token));
    expect(await grantRow(grantHalf.jti)).toBeNull();

    const issuerOtherHalf = await seedIssuer({ allowJit: false });
    const examOtherHalf = await seedExam();
    const { externalExamKey: otherHalfKey } = await seedExamBinding({
      issuerId: issuerOtherHalf.issuerId,
      examId: examOtherHalf,
      allowJitEnrollment: true,
    });
    const grantOtherHalf = signGrant({
      issuerKey: issuerOtherHalf.issuerKey,
      subject: `other-half-${randomUUID().slice(0, 6)}`,
      examKey: otherHalfKey,
    });
    invalidGrant(await launch(grantOtherHalf.token));
    expect(await grantRow(grantOtherHalf.jti)).toBeNull();
  });

  it("a revoked identity binding never relaunches, even with double JIT authorization (D6 :1218)", async () => {
    const issuer = await seedIssuer({ allowJit: true });
    const examId = await seedExam();
    const { externalExamKey } = await seedExamBinding({
      issuerId: issuer.issuerId,
      examId,
      allowJitEnrollment: true,
    });
    const candidate = await seedFederatedCandidate({
      issuerId: issuer.issuerId,
      subject: "revoked-identity",
      examId,
    });
    await createExternalIdentityBindingRepo(ctx.db).revokeById(tenantCtx(), {
      identityBindingId: candidate.bindingId,
      revokedBy: ctx.admin.id,
      now: FIXED_NOW,
    });
    const grant = signGrant({
      issuerKey: issuer.issuerKey,
      subject: candidate.subject,
      examKey: externalExamKey,
    });
    invalidGrant(await launch(grant.token));
    expect(await grantRow(grant.jti)).toBeNull();
  });
});

describe("POST /federation/launch — concurrency (D6 :1216, D7 :1425-1426)", () => {
  it("concurrent JIT first entries converge on ONE candidate with no 409", async () => {
    const issuer = await seedIssuer({ allowJit: true });
    const examId = await seedExam();
    const { externalExamKey } = await seedExamBinding({
      issuerId: issuer.issuerId,
      examId,
      allowJitEnrollment: true,
    });
    const subject = `jit-race-${randomUUID().slice(0, 8)}`;
    const grants = [
      signGrant({
        issuerKey: issuer.issuerKey,
        subject,
        examKey: externalExamKey,
      }),
      signGrant({
        issuerKey: issuer.issuerKey,
        subject,
        examKey: externalExamKey,
      }),
    ];
    const [a, b] = await Promise.all([
      launch(grants[0]!.token),
      launch(grants[1]!.token),
    ]);
    expect(a.statusCode, a.body).toBeLessThan(500);
    expect(b.statusCode, b.body).toBeLessThan(500);
    expect([a.statusCode, b.statusCode]).not.toContain(409);
    expect(a.statusCode).toBe(200);
    expect(b.statusCode).toBe(200);

    const rows = await grantRows();
    const pinned = rows
      .filter((row) => row.jti === grants[0]!.jti || row.jti === grants[1]!.jti)
      .map((row) => row.candidateProfileId);
    expect(pinned).toHaveLength(2);
    expect(new Set(pinned).size).toBe(1);

    const bindings = await ctx.db
      .select()
      .from(schema.externalIdentityBindings)
      .where(
        and(
          eq(schema.externalIdentityBindings.issuerId, issuer.issuerId),
          eq(schema.externalIdentityBindings.externalSubject, subject),
        ),
      );
    expect(bindings).toHaveLength(1);
  });

  it("concurrent double-click reissue: latest launch wins, exactly one live federated session", async () => {
    const issuer = await seedIssuer();
    const examId = await seedExam();
    const candidate = await seedFederatedCandidate({
      issuerId: issuer.issuerId,
      subject: "double-click",
      examId,
    });
    const { externalExamKey } = await seedExamBinding({
      issuerId: issuer.issuerId,
      examId,
    });
    const grants = [
      signGrant({
        issuerKey: issuer.issuerKey,
        subject: candidate.subject,
        examKey: externalExamKey,
      }),
      signGrant({
        issuerKey: issuer.issuerKey,
        subject: candidate.subject,
        examKey: externalExamKey,
      }),
    ];
    const [a, b] = await Promise.all([
      launch(grants[0]!.token),
      launch(grants[1]!.token),
    ]);
    expect(a.statusCode, a.body).toBeLessThan(500);
    expect(b.statusCode, b.body).toBeLessThan(500);
    expect([a.statusCode, b.statusCode]).not.toContain(409);
    expect(a.statusCode).toBe(200);
    expect(b.statusCode).toBe(200);

    const sessions = await sessionRows(examId);
    const live = sessions.filter((row) => row.revokedAt === null);
    expect(live).toHaveLength(1);
    const superseded = sessions.filter((row) => row.revokedAt !== null);
    expect(superseded.length).toBe(sessions.length - 1);
  });
});

describe("POST /federation/launch — continuity (D9/D10, Acceptance 7)", () => {
  it("an expired grant never disturbs the minted session: queue, start, save, heartbeat, restore, submit", async () => {
    const issuer = await seedIssuer();
    const examId = await seedExam();
    const candidate = await seedFederatedCandidate({
      issuerId: issuer.issuerId,
      subject: "continuity-candidate",
      examId,
    });
    const { externalExamKey } = await seedExamBinding({
      issuerId: issuer.issuerId,
      examId,
    });
    const grant = signGrant({
      issuerKey: issuer.issuerKey,
      subject: candidate.subject,
      examKey: externalExamKey,
      ttlSec: 120,
    });
    const res = await launch(grant.token);
    expect(res.statusCode, res.body).toBe(200);
    const session = sessionCookieOf(res);

    // The grant is long dead; the session must not care (SI3).
    ctx.setNow(new Date(FIXED_NOW.getTime() + 130 * 1000));

    const queue = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/queue`,
      cookies: { [FEDERATION_COOKIE]: session },
    });
    expect(queue.statusCode, queue.body).toBeLessThan(500);

    const start = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/start`,
      cookies: { [FEDERATION_COOKIE]: session },
    });
    expect(start.statusCode, start.body).toBe(201);
    const attemptId = start.json().id as string;
    // This exam is not single-device: the attempt-execution gate stays
    // inactive and start delivers NO lease cookie — answering rides the
    // admission session alone (D10 heartbeat/restore are the same gate).
    const continuityCookies = { [FEDERATION_COOKIE]: session };

    const save = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${attemptId}/answers/${questionId}`,
      payload: {
        attemptId,
        questionId,
        answer: true,
        clientSeq: 1,
        clientSavedAt: new Date(ctx.app.now().getTime()).toISOString(),
        baseVersion: 0,
      },
      cookies: continuityCookies,
    });
    expect(save.statusCode, save.body).toBe(200);
    expect(save.json().accepted).toBe(true);

    const heartbeat = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${attemptId}/heartbeat`,
      cookies: continuityCookies,
    });
    expect(heartbeat.statusCode, heartbeat.body).toBe(200);

    const restore = await ctx.app.inject({
      method: "GET",
      url: `/api/attempts/${attemptId}`,
      cookies: continuityCookies,
    });
    expect(restore.statusCode, restore.body).toBe(200);

    // Replay of the now-dead grant stays a same-shape 401 (D7 :1431-1434).
    invalidGrant(await launch(grant.token, { [FEDERATION_COOKIE]: session }));

    const submit = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${attemptId}/submit`,
      payload: { attemptId },
      cookies: continuityCookies,
    });
    expect(submit.statusCode, submit.body).toBe(200);
    expect(submit.json().status).toBe("graded");
  });

  it("a single-device exam: an in-progress attempt cannot be taken over by a new launch (Acceptance 7)", async () => {
    const issuer = await seedIssuer();
    const examId = await seedExam({ requireSingleActiveDevice: true });
    const candidate = await seedFederatedCandidate({
      issuerId: issuer.issuerId,
      subject: "single-device-candidate",
      examId,
    });
    const { externalExamKey } = await seedExamBinding({
      issuerId: issuer.issuerId,
      examId,
    });
    const first = signGrant({
      issuerKey: issuer.issuerKey,
      subject: candidate.subject,
      examKey: externalExamKey,
    });
    const firstRes = await launch(first.token);
    expect(firstRes.statusCode, firstRes.body).toBe(200);
    const cookie = sessionCookieOf(firstRes);
    const start = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/start`,
      cookies: { [FEDERATION_COOKIE]: cookie },
    });
    expect(start.statusCode, start.body).toBe(201);

    // Second device, no cookie, attempt in progress: no silent takeover —
    // the same-shape 401 keeps the in-progress attempt unclaimable (D9
    // second-device row; answering again requires the ADR-030 D8 channel).
    const second = signGrant({
      issuerKey: issuer.issuerKey,
      subject: candidate.subject,
      examKey: externalExamKey,
    });
    invalidGrant(await launch(second.token));
    expect(await grantRow(second.jti)).toBeNull();
  });
});

describe("POST /federation/launch — hygiene (D4.1 :992, D12, Acceptance 8/18)", () => {
  it("display claims stay out of launch_grants, the audit row and the logs", async () => {
    const issuer = await seedIssuer();
    const examId = await seedExam();
    const candidate = await seedFederatedCandidate({
      issuerId: issuer.issuerId,
      subject: "display-claims-candidate",
      examId,
    });
    const { externalExamKey } = await seedExamBinding({
      issuerId: issuer.issuerId,
      examId,
    });
    const grant = signGrant({
      issuerKey: issuer.issuerKey,
      subject: candidate.subject,
      examKey: externalExamKey,
      extraClaims: { name: "外部考生甲", seat: "A-12", room: "东三 201" },
    });
    const res = await launch(grant.token);
    expect(res.statusCode, res.body).toBe(200);

    const row = await grantRow(grant.jti);
    expect(Object.keys(row!)).not.toContain("name");
    expect(Object.keys(row!)).not.toContain("seat");
    expect(Object.keys(row!)).not.toContain("room");

    const grantRecord = await grantRow(grant.jti);
    const audits = await auditRowsByAction("integration.launch.redeem");
    const mine = audits.find((entry) => entry.targetId === grantRecord!.id);
    const serializedAudit = JSON.stringify(mine?.metadata ?? {});
    for (const display of ["外部考生甲", "A-12", "东三 201", grant.token]) {
      expect(serializedAudit).not.toContain(display);
    }
    const logs = logLines.join("\n");
    for (const display of ["外部考生甲", "A-12", "东三 201", grant.token]) {
      expect(logs).not.toContain(display);
    }
  });

  it("logout of a federated session writes admission.session.revoke with credentialKind 'federated' (Acceptance 8/SI4)", async () => {
    const issuer = await seedIssuer();
    const examId = await seedExam();
    const candidate = await seedFederatedCandidate({
      issuerId: issuer.issuerId,
      subject: "logout-candidate",
      examId,
    });
    const { externalExamKey } = await seedExamBinding({
      issuerId: issuer.issuerId,
      examId,
    });
    const grant = signGrant({
      issuerKey: issuer.issuerKey,
      subject: candidate.subject,
      examKey: externalExamKey,
    });
    const res = await launch(grant.token);
    expect(res.statusCode, res.body).toBe(200);
    const cookie = sessionCookieOf(res);

    const logout = await ctx.app.inject({
      method: "POST",
      url: "/api/auth/logout",
      cookies: { [FEDERATION_COOKIE]: cookie },
    });
    expect(logout.statusCode, logout.body).toBe(204);

    const revokes = await auditRowsByAction("admission.session.revoke");
    const sessionId = (await sessionRows(examId))[0]!.id;
    const mine = revokes.find(
      (entry) =>
        ((entry.metadata as Record<string, unknown>).sessionId as string) ===
        sessionId,
    );
    expect(
      mine,
      "logout must revoke the federated session durably",
    ).toBeDefined();
    expect((mine!.metadata as Record<string, unknown>).credentialKind).toBe(
      "federated",
    );
    expect((await sessionRows(examId))[0]!.revokedAt).not.toBeNull();
  });

  it("the proctoring console lists the federated session with source 'federated' and revokes it (Acceptance 18)", async () => {
    const issuer = await seedIssuer();
    const examId = await seedExam();
    const candidate = await seedFederatedCandidate({
      issuerId: issuer.issuerId,
      subject: "console-candidate",
      examId,
    });
    const { externalExamKey } = await seedExamBinding({
      issuerId: issuer.issuerId,
      examId,
    });
    const grant = signGrant({
      issuerKey: issuer.issuerKey,
      subject: candidate.subject,
      examKey: externalExamKey,
    });
    const res = await launch(grant.token);
    expect(res.statusCode, res.body).toBe(200);
    const sessionId = (await sessionRows(examId))[0]!.id;

    const list = await ctx.app.inject({
      method: "GET",
      url: `/api/exams/${examId}/admission-sessions`,
      ...adminCookies(),
    });
    expect(list.statusCode, list.body).toBe(200);
    const mine = (list.json() as Array<Record<string, unknown>>).find(
      (entry) => entry.sessionId === sessionId,
    );
    expect(mine?.source).toBe("federated");
    expect(mine?.credentialId).toBeNull();

    const revoke = await ctx.app.inject({
      method: "DELETE",
      url: `/api/exams/${examId}/admission-sessions/${sessionId}`,
      ...adminCookies(),
    });
    expect(revoke.statusCode, revoke.body).toBeLessThan(500);
    expect((await sessionRows(examId))[0]!.revokedAt).not.toBeNull();
  });
});

describe("POST /federation/launch — isolation and abuse bounds", () => {
  it("keeps exam keys and subjects issuer-namespaced (no cross-issuer reading)", async () => {
    const issuerA = await seedIssuer();
    const issuerB = await seedIssuer();
    const examB = await seedExam();
    const { externalExamKey: keyOnlyB } = await seedExamBinding({
      issuerId: issuerB.issuerId,
      examId: examB,
    });
    const subjectOnlyB = `b-subject-${randomUUID().slice(0, 8)}`;
    await seedFederatedCandidate({
      issuerId: issuerB.issuerId,
      subject: subjectOnlyB,
      examId: examB,
    });

    const shapes: { code: string; message: string }[] = [];
    // issuer A's grant cannot read issuer B's exam key…
    shapes.push(
      invalidGrant(
        await launch(
          signGrant({
            issuerKey: issuerA.issuerKey,
            subject: "anyone",
            examKey: keyOnlyB,
          }).token,
        ),
      ),
    );
    // …nor issuer B's subject (JIT closed for issuer A).
    shapes.push(
      invalidGrant(
        await launch(
          signGrant({
            issuerKey: issuerA.issuerKey,
            subject: subjectOnlyB,
            examKey: `a-key-${randomUUID().slice(0, 6)}`,
          }).token,
        ),
      ),
    );
    sameShape(shapes);
  });

  it("anchors the organization through the ISSUER row, never through org A data", async () => {
    const orgBInsert = await ctx.db
      .insert(schema.organizations)
      .values({
        id: randomUUID(),
        name: "Launch Org B",
        displayName: "Launch Org B",
        slug: `launch-org-b-${randomUUID().slice(0, 8)}`,
        createdAt: FIXED_NOW,
        updatedAt: FIXED_NOW,
      })
      .returning({ id: schema.organizations.id });
    const orgB = orgBInsert[0]!.id;
    const courseB = randomUUID();
    await ctx.db.insert(schema.courses).values({
      id: courseB,
      organizationId: orgB,
      name: "Launch Org B Course",
      code: `LOB-${courseB.slice(0, 4)}`,
      description: "",
      createdAt: FIXED_NOW,
      updatedAt: FIXED_NOW,
    });

    const issuerBRepo = createExternalIssuerRepo(ctx.db);
    const issuerKey = `orgb-${randomUUID().slice(0, 10)}`;
    const issuerB = await issuerBRepo.create(tenantCtx(orgB), {
      issuerKey,
      displayName: "Org B Upstream",
      algorithm: "RS256",
      publicKey: GRANT_PUBLIC,
      keyFingerprint: hashToken(GRANT_PUBLIC),
    });
    const examB = await seedExam({ organizationId: orgB, courseId: courseB });
    await createExternalExamBindingRepo(ctx.db).create(tenantCtx(orgB), {
      issuerId: issuerB.id,
      externalExamKey: "orgb-key",
      examId: examB,
      allowJitEnrollment: false,
      createdBy: ctx.admin.id,
    });

    // E0 in org B: the subject must be pre-bound and enrolled there — the
    // launch resolves EVERYTHING through the issuer row's org anchor.
    const orgBProfile = await createCandidateRepo(ctx.db).createUnboundProfile(
      tenantCtx(orgB),
      { source: "federated", now: FIXED_NOW },
    );
    await createExternalIdentityBindingRepo(ctx.db).create(tenantCtx(orgB), {
      issuerId: issuerB.id,
      externalSubject: "orgb-candidate",
      candidateProfileId: orgBProfile.id,
      origin: "staff",
      createdBy: ctx.admin.id,
    });
    await createEnrollmentRepo(ctx.db).ensureAssigned(tenantCtx(orgB), {
      examId: examB,
      candidateId: orgBProfile.id,
      now: FIXED_NOW,
    });

    // The grant resolves through org B's issuer into org B's exam.
    const res = await launch(
      signGrant({ issuerKey, subject: "orgb-candidate", examKey: "orgb-key" })
        .token,
    );
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().examId).toBe(examB);

    // Org A's exam keys stay unreachable through org B's issuer.
    const examA = await seedExam();
    const issuerA = await seedIssuer();
    const { externalExamKey: keyA } = await seedExamBinding({
      issuerId: issuerA.issuerId,
      examId: examA,
    });
    invalidGrant(
      await launch(
        signGrant({ issuerKey, subject: "orgb-candidate", examKey: keyA })
          .token,
      ),
    );
  });

  it("is rate-limited at 30 requests per client IP per minute (D4.2 :1035-1037)", async () => {
    delete process.env.RATE_LIMIT_DISABLED;
    resetRuntimeConfigForTest();
    const rlCtx = await buildTestApp(registerApiRouteModules, {
      rateLimit: true,
    });
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 31; i += 1) {
        const res = await rlCtx.app.inject({
          method: "POST",
          url: "/api/federation/launch",
          payload: { grant: `probe-${i}` },
        });
        statuses.push(res.statusCode);
      }
      const limited = statuses.filter((code) => code === 429);
      expect(limited.length, `statuses: ${statuses.join(",")}`).toBe(1);
      expect(statuses.slice(0, 30).every((code) => code !== 429)).toBe(true);
    } finally {
      await rlCtx.cleanup();
      process.env.RATE_LIMIT_DISABLED = "true";
      resetRuntimeConfigForTest();
    }
  });
});
