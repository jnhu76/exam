import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import type { LightMyRequestResponse } from "fastify";
import { and, eq } from "drizzle-orm";
import { signJWT } from "@exam/auth/session";
import { generateToken, hashToken } from "@exam/auth/tokens";
import type { RequestContext } from "@exam/domain";
import { schema } from "@exam/db/schema/pg";
import { createAdmissionCredentialRepo } from "@exam/db/repository/admissionCredentialRepo";
import { createAdmissionSessionRepo } from "@exam/db/repository/admissionSessionRepo";
import { resetRuntimeConfigForTest } from "../../config/runtimeConfig.js";
import { getRuntimeConfig } from "../../config/runtimeConfig.js";
import { resetResolvedProductConfigurationForTest } from "../../product/compositionRoot.js";
import type { TestContext } from "../testHelpers.js";
import { buildTestApp } from "../testHelpers.js";
import authRoutes from "../auth.js";
import admissionRosterRoutes from "../admissionRoster.js";
import admissionRedemptionRoutes from "../admissionRedemption.js";

/**
 * Logout of a credential session (ADR-030 D3, #645).
 *
 * A roster candidate has no account: the HttpOnly `admission-session` cookie
 * is their ONLY credential. `POST /auth/logout` must therefore end it
 * durably — the same revoke-first / fail-closed contract as the account
 * epoch (#1079 WP-01) — and never claim success while the session still
 * authenticates. A logout that merely navigated away would leave the next
 * person on a shared device inside the previous candidate's exam.
 */

const ORIGINAL_PRESET = process.env.PRODUCT_PRESET;
const ORIGINAL_APPEND = process.env.PRODUCT_CAPABILITIES_APPEND;

const SESSION_COOKIE = "admission-session";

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
    name: "Session Logout Course",
    code: `SL-${courseId.slice(0, 4)}`,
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
    title: `Session Logout Exam ${id.slice(0, 4)}`,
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
      requireSingleActiveDevice: false,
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

/** Registers one roster entry and redeems a fresh credential for it. */
async function redeemFreshSession(): Promise<{
  examId: string;
  candidateProfileId: string;
  sessionCookie: string;
}> {
  const examId = await seedRosterExam();
  const registered = await ctx.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/roster`,
    payload: {
      registrationKey: `logout-${randomUUID()}`,
      snapshot: { name: "退出测试考生" },
    },
    cookies: { "auth-token": ctx.adminToken },
  });
  expect(registered.statusCode, registered.body).toBe(201);

  const issued = await ctx.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/admission-credentials`,
    payload: {
      rosterEntryId: registered.json().id as string,
      operationId: `op-${randomUUID()}`,
      ttlSeconds: 3_600,
    },
    cookies: { "auth-token": ctx.adminToken },
  });
  expect(issued.statusCode, issued.body).toBe(201);

  // The inject overload for a JSON payload widens to `unknown`; the
  // annotation keeps `cookies` typed.
  const redeemed: LightMyRequestResponse = await ctx.app.inject({
    method: "POST",
    url: "/api/admission-sessions/redeem",
    payload: { token: issued.json().token as string },
  });
  expect(redeemed.statusCode, redeemed.body).toBe(200);
  const cookie = redeemed.cookies.find(
    (entry) => entry.name === SESSION_COOKIE,
  );
  expect(cookie?.value).toBeTruthy();
  return {
    examId,
    candidateProfileId: registered.json().candidateProfileId as string,
    sessionCookie: cookie!.value as string,
  };
}

function me(sessionCookie: string) {
  return ctx.app.inject({
    method: "GET",
    url: "/api/auth/me",
    cookies: { [SESSION_COOKIE]: sessionCookie },
  });
}

function logout(cookies: Record<string, string>) {
  return ctx.app.inject({
    method: "POST",
    url: "/api/auth/logout",
    cookies,
  });
}

function clearedCookie(
  response: { cookies: Array<{ name: string; value: string; expires?: Date }> },
  name: string,
): { value: string; expired: boolean } | undefined {
  const entry = response.cookies.find((cookie) => cookie.name === name);
  if (!entry) return undefined;
  return {
    value: entry.value,
    // The semantic property of a cleared cookie: an empty value carrying an
    // expiry in the past (Set-Cookie serializes dates to whole seconds, so
    // the exact millisecond is not observable here).
    expired:
      entry.expires instanceof Date && entry.expires.getTime() < Date.now(),
  };
}

beforeAll(async () => {
  usePairAppended();
  ctx = await buildTestApp(async (fastify) => {
    await fastify.register(authRoutes, { prefix: "/auth" });
    await fastify.register(admissionRosterRoutes);
    await fastify.register(admissionRedemptionRoutes);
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

describe("logout of a credential session", () => {
  it("ends the presented admission session durably and records the revocation", async () => {
    const { candidateProfileId, sessionCookie } = await redeemFreshSession();
    expect((await me(sessionCookie)).statusCode).toBe(200);

    const out = await logout({ [SESSION_COOKIE]: sessionCookie });
    expect(out.statusCode).toBe(204);

    // The browser-held credential is cleared alongside the revocation.
    expect(clearedCookie(out, SESSION_COOKIE)).toEqual({
      value: "",
      expired: true,
    });
    expect(clearedCookie(out, "attempt-lease")).toEqual({
      value: "",
      expired: true,
    });

    // The replayed cookie is refused: the session was revoked server-side.
    // ADR-030 D3 zero-oracle split: a presented admission cookie without an
    // auth-token yields ADMISSION_SESSION_ENDED, never the existence-shaped
    // generic code.
    const replay = await me(sessionCookie);
    expect(replay.statusCode).toBe(401);
    expect(replay.json()).toMatchObject({
      error: { code: "ADMISSION_SESSION_ENDED" },
    });

    // One revocation, one atomic audit row; the actor is the candidate.
    const revocations = await ctx.db
      .select({
        actorId: schema.auditLogs.actorId,
        targetId: schema.auditLogs.targetId,
        metadata: schema.auditLogs.metadata,
      })
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.action, "admission.session.revoke"));
    expect(revocations).toHaveLength(1);
    expect(revocations[0]?.actorId).toBe(`candidate:${candidateProfileId}`);
    expect(revocations[0]?.metadata).toMatchObject({
      sessionId: revocations[0]?.targetId,
      terminatedAdmissionId: null,
      credentialKind: "roster",
    });
  });

  it("audits a provisional session's derived credential kind on logout", async () => {
    const examId = await seedRosterExam();
    const now = new Date();
    const tenant: RequestContext = {
      actorId: ctx.admin.id,
      organizationId: ctx.org.id,
      role: "Admin",
      permissions: [],
      sessionId: "logout-provisional",
      targetOrganizationId: ctx.org.id,
    };
    const profileId = randomUUID();
    await ctx.db.insert(schema.candidateProfiles).values({
      id: profileId,
      organizationId: ctx.org.id,
      userId: null,
      fields: {},
      source: "provisional",
      createdAt: now,
      updatedAt: now,
    });
    const { row: credential } = await createAdmissionCredentialRepo(
      ctx.db,
    ).issue(tenant, {
      examId,
      rosterEntryId: null,
      tokenDigest: hashToken(generateToken()),
      issuedAt: now,
      expiresAt: new Date(now.getTime() + 3_600_000),
      issuedBy: ctx.admin.id,
      operationId: `op-${randomUUID()}`,
    });
    const rawSessionToken = generateToken();
    const session = await createAdmissionSessionRepo(ctx.db).create(tenant, {
      examId,
      rosterEntryId: null,
      candidateProfileId: profileId,
      tokenDigest: hashToken(rawSessionToken),
      issuedAt: now,
      expiresAt: new Date(now.getTime() + 86_400_000),
      createdByCredentialId: credential.id,
    });

    const out = await logout({ [SESSION_COOKIE]: rawSessionToken });
    expect(out.statusCode, out.body).toBe(204);

    const revocations = await ctx.db
      .select({ metadata: schema.auditLogs.metadata })
      .from(schema.auditLogs)
      .where(
        and(
          eq(schema.auditLogs.action, "admission.session.revoke"),
          eq(schema.auditLogs.targetId, session.id),
        ),
      );
    expect(revocations).toHaveLength(1);
    expect(revocations[0]!.metadata).toMatchObject({
      sessionId: session.id,
      terminatedAdmissionId: null,
      credentialKind: "provisional",
    });
  });

  it("clears every attempt-scoped lease cookie on logout (clear-only)", async () => {
    const attemptA = randomUUID();
    const attemptB = randomUUID();
    const out = await logout({
      [`attempt-lease.${attemptA}`]: "lease-token-a",
      [`attempt-lease.${attemptB}`]: "lease-token-b",
    });
    expect(out.statusCode).toBe(204);

    // Per-attempt delivery names are all presented in the Cookie header, so
    // logout can clear each one without touching the lease table.
    for (const name of [
      `attempt-lease.${attemptA}`,
      `attempt-lease.${attemptB}`,
    ]) {
      expect(clearedCookie(out, name), name).toEqual({
        value: "",
        expired: true,
      });
    }
  });

  it("is idempotent for an unknown session cookie", async () => {
    const out = await logout({
      [SESSION_COOKIE]: "not-a-issued-session-token",
    });
    expect(out.statusCode).toBe(204);
    expect(clearedCookie(out, SESSION_COOKIE)).toEqual({
      value: "",
      expired: true,
    });
  });

  it("revokes BOTH presented principals and clears the roster cookie (2026-12-10 contract)", async () => {
    // The abolished #1091 asymmetric behavior kept the roster session alive
    // when an account cookie was also present. Sign-out is now dual-principal:
    // both durably end, so the browser cannot fall back to the previous
    // roster candidate after the account leaves.
    const { sessionCookie } = await redeemFreshSession();
    // The seeded CANDIDATE account is spent here on purpose: logout advances
    // its epoch, and the admin token must stay valid for the later fixtures.
    const [account] = await ctx.db
      .select({ authEpoch: schema.users.authEpoch })
      .from(schema.users)
      .where(eq(schema.users.id, ctx.candidate.id));
    const accountCookie = signJWT(
      {
        actorId: ctx.candidate.id,
        role: "Candidate",
        organizationId: ctx.org.id,
        authEpoch: account?.authEpoch ?? 0,
      },
      getRuntimeConfig().authSecret.jwtSecret,
    );

    const out = await logout({
      "auth-token": accountCookie,
      [SESSION_COOKIE]: sessionCookie,
    });
    expect(out.statusCode).toBe(204);
    expect(clearedCookie(out, SESSION_COOKIE)).toEqual({
      value: "",
      expired: true,
    });
    expect(clearedCookie(out, "attempt-lease")).toEqual({
      value: "",
      expired: true,
    });
    expect(clearedCookie(out, "auth-token")).toEqual({
      value: "",
      expired: true,
    });
    // Both are dead server-side.
    expect((await me(sessionCookie)).statusCode).toBe(401);
  });

  it("fails closed when the revocation cannot be written: 503, cookie kept, session honestly still valid", async () => {
    const { sessionCookie } = await redeemFreshSession();

    // The route's only durable write for a credential session is the revoke
    // CAS inside its transaction. Shadowing db.transaction makes exactly
    // that write fail without touching the digest lookup that precedes it.
    type DbTransactionHandle = {
      transaction: (...args: never[]) => unknown;
    };
    const dbHandle = ctx.db as unknown as DbTransactionHandle;
    const originalTransaction = dbHandle.transaction.bind(ctx.db);
    let failing = false;
    dbHandle.transaction = (...args: never[]) => {
      if (failing) {
        // Simulated PG outage: carries the driver connection code the
        // #1109 classifier keys on (structured codes, never message text).
        throw Object.assign(
          new Error("simulated postgres outage during session revoke"),
          { code: "CONNECTION_CLOSED" },
        );
      }
      return originalTransaction(...args);
    };
    try {
      failing = true;
      const out = await logout({ [SESSION_COOKIE]: sessionCookie });
      expect(out.statusCode).toBe(503);
      expect(out.json()).toMatchObject({
        error: { code: "AUTHZ_UNAVAILABLE" },
      });
      expect(out.headers["set-cookie"]).toBeUndefined();
    } finally {
      failing = false;
      dbHandle.transaction = originalTransaction;
    }

    // The server did NOT revoke: the same cookie still authenticates.
    expect((await me(sessionCookie)).statusCode).toBe(200);
  });
});
