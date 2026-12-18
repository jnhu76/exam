import { describe, expect, it, beforeAll, afterAll, afterEach } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { schema, type AssignableRole } from "@exam/db/schema/pg";
import { hashPassword } from "@exam/auth/password";
import { signJWT, verifyJWT, type JwtPayload } from "@exam/auth/session";
import {
  getRuntimeConfig,
  resetRuntimeConfigForTest,
} from "../../config/runtimeConfig.js";
import { resetResolvedProductConfigurationForTest } from "../../product/compositionRoot.js";
import { buildTestApp } from "../testHelpers.js";
import authRoutes from "../auth.js";
import examRoutes from "../exam.js";
import attemptRoutes from "../attempts.js";
import {
  DEFAULT_CONTROL_FLAGS,
  buildExamPayload,
} from "./__tests__/attempts.testHelpers.js";

/**
 * Mode A continuity (#1097; #645 AC12/AC14 Mode A, design output #9).
 *
 * Continuity behavior pins: the fixed 24h account JWT is not renewed, but its
 * natural expiry is non-destructive — the in-progress attempt and its saved
 * draft answers survive, protected entries answer 401 AUTH_REQUIRED, and a
 * fresh login restores the same unsubmitted attempt so the candidate can keep
 * answering and submit, subject to the exam deadline. Single-device lease
 * preservation across an account re-login is the production fix under test
 * (`POST /api/auth/login` clear-only purge, including its pure-Candidate
 * role-set narrowing); the expiry/deadline and clear-only negative cases pin
 * already-satisfied behavior.
 *
 * Deterministic fixtures: real PostgreSQL in the default organization (the
 * login route resolves the default tenant); the expired token uses the same
 * claims with a negative expiry, so 401 is attributable to expiry alone (the
 * valid token control still reads the same draft). Deadline scenarios use the
 * app's now override rather than sleeps.
 */

type DecodedToken = JwtPayload & { iat: number; exp: number };

interface CandidateFixture {
  userId: string;
  username: string;
  profileId: string;
}

const ORIGINAL_APPEND = process.env.PRODUCT_CAPABILITIES_APPEND;

let ctx: Awaited<ReturnType<typeof buildTestApp>>;
let courseId: string;
let questionId: string;

beforeAll(async () => {
  // Enable the single-device capability pair so the lease-preserving re-login
  // test can publish a requireSingleActiveDevice exam (same setup as the
  // lease suites). The account exams in the other tests leave the flag off.
  process.env.PRODUCT_CAPABILITIES_APPEND =
    "admission.roster,attempt.single_device";
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
  ctx = await buildTestApp(async (fastify) => {
    await fastify.register(authRoutes, { prefix: "/auth" });
    await fastify.register(examRoutes);
    await fastify.register(attemptRoutes);
  });

  courseId = randomUUID();
  questionId = randomUUID();
  const now = new Date();
  await ctx.db.insert(schema.courses).values({
    id: courseId,
    organizationId: ctx.org.id,
    name: "Mode A Continuity Course",
    code: `MAC-${courseId.slice(0, 8)}`,
    description: "Mode A continuity fixture",
    createdAt: now,
    updatedAt: now,
  });
  await ctx.db.insert(schema.questions).values({
    id: questionId,
    organizationId: ctx.org.id,
    courseId,
    type: "single_choice",
    content: "What is 1+1?",
    options: [
      { id: "a", content: "1" },
      { id: "b", content: "2" },
      { id: "c", content: "3" },
    ],
    standardAnswer: "b",
    attachments: [],
    score: 100,
    difficulty: 1,
    tags: [],
    gradingRule: {
      multiSelectScoring: "all_correct_full",
      fillBlankMatchMode: "exact",
    },
    createdAt: now,
    updatedAt: now,
  });
});

afterAll(async () => {
  await ctx.cleanup();
  if (ORIGINAL_APPEND === undefined) {
    delete process.env.PRODUCT_CAPABILITIES_APPEND;
  } else {
    process.env.PRODUCT_CAPABILITIES_APPEND = ORIGINAL_APPEND;
  }
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
});

afterEach(() => {
  ctx.setNow(null);
});

async function createDefaultOrgUser(
  label: string,
  primaryRole: AssignableRole,
  extraRoles: readonly AssignableRole[] = [],
): Promise<{ userId: string; username: string }> {
  const now = new Date();
  const userId = randomUUID();
  const username = `modea-${label}-${randomUUID().slice(0, 8)}`;
  await ctx.db.insert(schema.users).values({
    id: userId,
    organizationId: ctx.org.id,
    username,
    passwordHash: await hashPassword("password123"),
    name: `Mode A ${label}`,
    role: primaryRole,
    isActive: true,
    createdAt: now,
    updatedAt: now,
  });
  await ctx.db.insert(schema.userRoleAssignments).values({
    id: randomUUID(),
    organizationId: ctx.org.id,
    userId,
    role: primaryRole,
    isPrimary: true,
    isActive: true,
    createdAt: now,
    updatedAt: now,
  });
  for (const role of extraRoles) {
    await ctx.db.insert(schema.userRoleAssignments).values({
      id: randomUUID(),
      organizationId: ctx.org.id,
      userId,
      role,
      isPrimary: false,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    });
  }
  return { userId, username };
}

async function createDefaultOrgCandidate(
  label: string,
): Promise<CandidateFixture> {
  const user = await createDefaultOrgUser(label, "Candidate");
  const profileId = randomUUID();
  await ctx.db.insert(schema.candidateProfiles).values({
    id: profileId,
    organizationId: ctx.org.id,
    userId: user.userId,
    fields: {},
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  return { ...user, profileId };
}

async function accountLogin(
  username: string,
  cookies?: Record<string, string>,
): Promise<{
  token: string;
  setCookie: string;
  responseCookies: Array<{ name: string; value: string; expired: boolean }>;
}> {
  const res = await ctx.app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { username, password: "password123" },
    ...(cookies ? { cookies } : {}),
  });
  expect(res.statusCode, res.body).toBe(200);
  const cookie = res.cookies.find(
    (entry: { name: string; value: string }) => entry.name === "auth-token",
  );
  expect(cookie?.value, "login must issue auth-token").toBeTruthy();
  return {
    token: cookie!.value as string,
    setCookie: String(res.headers["set-cookie"]),
    responseCookies: res.cookies.map(
      (entry: { name: string; value: string; expires?: Date }) => ({
        name: entry.name,
        value: entry.value,
        expired:
          entry.expires instanceof Date && entry.expires.getTime() < Date.now(),
      }),
    ),
  };
}

async function expiredTokenFor(candidate: CandidateFixture): Promise<string> {
  const [user] = await ctx.db
    .select({ authEpoch: schema.users.authEpoch })
    .from(schema.users)
    .where(eq(schema.users.id, candidate.userId));
  expect(user, "candidate user row").toBeDefined();
  return signJWT(
    {
      actorId: candidate.userId,
      role: "Candidate",
      organizationId: ctx.org.id,
      authEpoch: user!.authEpoch,
    },
    getRuntimeConfig().authSecret.jwtSecret,
    { expiresIn: "-1s" },
  );
}

async function createExamAndStart(
  candidate: CandidateFixture,
  token: string,
  title: string,
  durationMinutes = 60,
  requireSingleActiveDevice = false,
): Promise<{
  examId: string;
  attemptId: string;
  questionId: string;
  leaseCookieName: string | undefined;
  leaseToken: string | undefined;
}> {
  const examRes = await ctx.app.inject({
    method: "POST",
    url: "/api/exams",
    payload: buildExamPayload({
      title,
      courseId,
      questionIds: [questionId],
      durationMinutes,
      ...(requireSingleActiveDevice
        ? {
            controlFlags: {
              ...DEFAULT_CONTROL_FLAGS,
              requireSingleActiveDevice: true,
            },
          }
        : {}),
    }),
    cookies: { "auth-token": ctx.adminToken },
  });
  expect(examRes.statusCode, examRes.body).toBe(201);
  const examId = examRes.json().id as string;

  const publishRes = await ctx.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/publish`,
    cookies: { "auth-token": ctx.adminToken },
  });
  expect(publishRes.statusCode, publishRes.body).toBe(200);

  const enrollRes = await ctx.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/enrollments`,
    payload: { candidateIds: [candidate.profileId] },
    cookies: { "auth-token": ctx.adminToken },
  });
  expect(enrollRes.statusCode, enrollRes.body).toBeLessThan(300);

  const startRes = await ctx.app.inject({
    method: "POST",
    url: `/api/attempts/${examId}/start`,
    cookies: { "auth-token": token },
  });
  expect(startRes.statusCode, startRes.body).toBe(201);
  const leaseCookie = startRes.cookies.find((entry: { name: string }) =>
    entry.name.startsWith("attempt-lease."),
  );
  return {
    examId,
    attemptId: startRes.json().id as string,
    questionId: startRes.json().questionSnapshot[0]
      .originalQuestionId as string,
    leaseCookieName: leaseCookie?.name,
    leaseToken: leaseCookie?.value,
  };
}

async function saveDraft(
  attemptId: string,
  questionId: string,
  token: string,
  input: { answer: string; clientSeq: number; baseVersion: number },
  extraCookies: Record<string, string> = {},
) {
  return ctx.app.inject({
    method: "POST",
    url: `/api/attempts/${attemptId}/answers/${questionId}`,
    payload: {
      attemptId,
      questionId,
      answer: input.answer,
      clientSeq: input.clientSeq,
      clientSavedAt: new Date().toISOString(),
      baseVersion: input.baseVersion,
    },
    cookies: { "auth-token": token, ...extraCookies },
  });
}

async function attemptRow(attemptId: string) {
  const rows = await ctx.db
    .select({
      status: schema.examAttempts.status,
      answers: schema.examAttempts.answers,
      deadlineAt: schema.examAttempts.deadlineAt,
      submittedAt: schema.examAttempts.submittedAt,
      submissionReason: schema.examAttempts.submissionReason,
    })
    .from(schema.examAttempts)
    .where(eq(schema.examAttempts.id, attemptId));
  return rows[0]!;
}

async function attemptsOfExam(examId: string, candidateId: string) {
  return ctx.db
    .select({ id: schema.examAttempts.id })
    .from(schema.examAttempts)
    .where(
      and(
        eq(schema.examAttempts.examId, examId),
        eq(schema.examAttempts.candidateId, candidateId),
      ),
    );
}

describe("Mode A natural expiry and re-login recovery (#1097)", () => {
  it("keeps the in-progress attempt and saved answers across expiry, then resumes and submits after re-login", async () => {
    const candidate = await createDefaultOrgCandidate("expiry");
    const initialLogin = await accountLogin(candidate.username);
    const { examId, attemptId, questionId } = await createExamAndStart(
      candidate,
      initialLogin.token,
      "Mode A Expiry Exam",
    );

    const initialSave = await saveDraft(
      attemptId,
      questionId,
      initialLogin.token,
      { answer: "b", clientSeq: 1, baseVersion: 0 },
    );
    expect(initialSave.statusCode, initialSave.body).toBe(200);
    expect(initialSave.json()).toMatchObject({
      accepted: true,
      serverVersion: 1,
    });

    const before = await attemptRow(attemptId);
    expect(before.status).toBe("in_progress");

    // Control: the still-valid token can read the saved draft answer.
    const controlTake = await ctx.app.inject({
      method: "GET",
      url: `/api/candidate/attempts/${attemptId}/take`,
      cookies: { "auth-token": initialLogin.token },
    });
    expect(controlTake.statusCode, controlTake.body).toBe(200);
    expect(controlTake.json().questions[0]).toMatchObject({
      answerSource: "draft",
      answerValue: "b",
      currentVersion: 1,
    });

    const expiredToken = await expiredTokenFor(candidate);
    const expiredCalls: Array<{
      method: "GET" | "POST";
      url: string;
      payload?: unknown;
    }> = [
      { method: "GET", url: `/api/candidate/exams/${examId}` },
      { method: "GET", url: `/api/candidate/attempts/${attemptId}/take` },
      { method: "POST", url: `/api/attempts/${examId}/start` },
      {
        method: "POST",
        url: `/api/attempts/${attemptId}/answers/${questionId}`,
        payload: {
          attemptId,
          questionId,
          answer: "a",
          clientSeq: 2,
          clientSavedAt: new Date().toISOString(),
          baseVersion: 1,
        },
      },
      { method: "POST", url: `/api/attempts/${attemptId}/submit` },
    ];
    for (const call of expiredCalls) {
      const res = await ctx.app.inject({
        ...call,
        cookies: { "auth-token": expiredToken },
      } as never);
      expect(res.statusCode, `${call.method} ${call.url}: ${res.body}`).toBe(
        401,
      );
      expect(res.json()).toMatchObject({
        error: { code: "AUTH_REQUIRED", requestId: expect.any(String) },
      });
    }

    // Natural expiry is non-destructive: no attempt/answer mutation occurred.
    expect(await attemptRow(attemptId)).toEqual(before);
    expect(await attemptsOfExam(examId, candidate.profileId)).toHaveLength(1);

    // Re-login issues a fresh fixed-24h token; the old expired token stays dead.
    const login = await accountLogin(candidate.username);
    expect(login.setCookie).toMatch(/Max-Age=86400/i);
    const decoded = verifyJWT(
      login.token,
      getRuntimeConfig().authSecret.jwtSecret,
    ) as DecodedToken;
    expect(decoded.exp - decoded.iat).toBe(86400);

    const detail = await ctx.app.inject({
      method: "GET",
      url: `/api/candidate/exams/${examId}`,
      cookies: { "auth-token": login.token },
    });
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json()).toMatchObject({
      id: examId,
      activeAttemptId: attemptId,
      primaryAction: "resume",
      availabilityStatus: "in_progress",
    });

    const resume = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/start`,
      cookies: { "auth-token": login.token },
    });
    expect(resume.statusCode, resume.body).toBe(200);
    expect(resume.json().id).toBe(attemptId);

    const resumedTake = await ctx.app.inject({
      method: "GET",
      url: `/api/candidate/attempts/${attemptId}/take`,
      cookies: { "auth-token": login.token },
    });
    expect(resumedTake.statusCode, resumedTake.body).toBe(200);
    expect(resumedTake.json()).toMatchObject({
      attemptId,
      attemptStatus: "in_progress",
      isEditable: true,
      canSave: true,
    });
    expect(resumedTake.json().questions[0]).toMatchObject({
      id: questionId,
      answerSource: "draft",
      answerValue: "b",
      currentVersion: 1,
    });

    const oldTokenStillRejected = await ctx.app.inject({
      method: "GET",
      url: `/api/candidate/attempts/${attemptId}/take`,
      cookies: { "auth-token": expiredToken },
    });
    expect(oldTokenStillRejected.statusCode).toBe(401);
    expect(oldTokenStillRejected.json()).toMatchObject({
      error: { code: "AUTH_REQUIRED" },
    });

    const continuedSave = await saveDraft(attemptId, questionId, login.token, {
      answer: "c",
      clientSeq: 2,
      baseVersion: 1,
    });
    expect(continuedSave.statusCode, continuedSave.body).toBe(200);
    expect(continuedSave.json()).toMatchObject({
      accepted: true,
      serverVersion: 2,
    });

    const takeAfterSave = await ctx.app.inject({
      method: "GET",
      url: `/api/candidate/attempts/${attemptId}/take`,
      cookies: { "auth-token": login.token },
    });
    expect(takeAfterSave.statusCode, takeAfterSave.body).toBe(200);
    expect(takeAfterSave.json().questions[0]).toMatchObject({
      answerSource: "draft",
      answerValue: "c",
      currentVersion: 2,
    });

    const submit = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${attemptId}/submit`,
      cookies: { "auth-token": login.token },
    });
    expect(submit.statusCode, submit.body).toBe(200);
    expect(submit.json()).toMatchObject({ id: attemptId, status: "graded" });
    expect(await attemptsOfExam(examId, candidate.profileId)).toHaveLength(1);
  });

  it("keeps the exam deadline authoritative after expiry and re-login", async () => {
    const candidate = await createDefaultOrgCandidate("deadline");
    const initialLogin = await accountLogin(candidate.username);
    const { attemptId, questionId } = await createExamAndStart(
      candidate,
      initialLogin.token,
      "Mode A Deadline Exam",
      1,
    );
    const deadlineAt = (await attemptRow(attemptId)).deadlineAt;
    expect(deadlineAt).toBeInstanceOf(Date);

    const save = await saveDraft(attemptId, questionId, initialLogin.token, {
      answer: "b",
      clientSeq: 1,
      baseVersion: 0,
    });
    expect(save.statusCode, save.body).toBe(200);

    const expiredToken = await expiredTokenFor(candidate);
    ctx.setNow(new Date(deadlineAt!.getTime() + 5 * 60 * 1000));

    // Expired token still fails authentication before any deadline write.
    const expiredTake = await ctx.app.inject({
      method: "GET",
      url: `/api/candidate/attempts/${attemptId}/take`,
      cookies: { "auth-token": expiredToken },
    });
    expect(expiredTake.statusCode).toBe(401);
    expect((await attemptRow(attemptId)).status).toBe("in_progress");

    const login = await accountLogin(candidate.username);
    const frozenTake = await ctx.app.inject({
      method: "GET",
      url: `/api/candidate/attempts/${attemptId}/take`,
      cookies: { "auth-token": login.token },
    });
    expect(frozenTake.statusCode, frozenTake.body).toBe(200);
    expect(frozenTake.json()).toMatchObject({
      attemptId,
      attemptStatus: "graded",
      isEditable: false,
      canSave: false,
    });

    const frozen = await attemptRow(attemptId);
    expect(frozen.status).toBe("graded");
    expect(frozen.submissionReason).toBe("deadline");
    expect(frozen.submittedAt).toEqual(deadlineAt);
  });

  it("retains a single-device lease proof across an expired-token Candidate re-login", async () => {
    const candidate = await createDefaultOrgCandidate("lease");
    const initialLogin = await accountLogin(candidate.username);
    const { examId, attemptId, questionId, leaseCookieName, leaseToken } =
      await createExamAndStart(
        candidate,
        initialLogin.token,
        "Mode A Lease Re-login Exam",
        60,
        true,
      );
    expect(leaseCookieName).toBe(`attempt-lease.${attemptId}`);
    expect(
      leaseToken,
      "start must deliver the attempt lease cookie",
    ).toBeTruthy();

    const leaseCookies = { [leaseCookieName!]: leaseToken! };
    const initialSave = await saveDraft(
      attemptId,
      questionId,
      initialLogin.token,
      { answer: "b", clientSeq: 1, baseVersion: 0 },
      leaseCookies,
    );
    expect(initialSave.statusCode, initialSave.body).toBe(200);
    expect(initialSave.json()).toMatchObject({ accepted: true });
    const before = await attemptRow(attemptId);

    const expiredToken = await expiredTokenFor(candidate);
    const expiredTake = await ctx.app.inject({
      method: "GET",
      url: `/api/candidate/attempts/${attemptId}/take`,
      cookies: { "auth-token": expiredToken, ...leaseCookies },
    });
    expect(expiredTake.statusCode).toBe(401);
    expect(expiredTake.json()).toMatchObject({
      error: { code: "AUTH_REQUIRED" },
    });
    expect(await attemptRow(attemptId)).toEqual(before);

    // The browser carries the expired auth cookie (or none) and its attempt
    // lease cookie into the login request; the account re-login must not clear
    // the same-device lease proof.
    const login = await accountLogin(candidate.username, {
      "auth-token": expiredToken,
      ...leaseCookies,
    });
    expect(
      login.responseCookies.some(
        (cookie) =>
          cookie.name === leaseCookieName &&
          cookie.value === "" &&
          cookie.expired,
      ),
      "same-account Candidate re-login must preserve the attempt lease cookie",
    ).toBe(false);

    const detail = await ctx.app.inject({
      method: "GET",
      url: `/api/candidate/exams/${examId}`,
      cookies: { "auth-token": login.token, ...leaseCookies },
    });
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json()).toMatchObject({
      activeAttemptId: attemptId,
      primaryAction: "resume",
    });

    const take = await ctx.app.inject({
      method: "GET",
      url: `/api/candidate/attempts/${attemptId}/take`,
      cookies: { "auth-token": login.token, ...leaseCookies },
    });
    expect(take.statusCode, take.body).toBe(200);
    expect(take.json()).toMatchObject({
      attemptId,
      attemptStatus: "in_progress",
      isEditable: true,
    });
    expect(take.json().questions[0]).toMatchObject({
      answerSource: "draft",
      answerValue: "b",
      currentVersion: 1,
    });

    const continued = await saveDraft(
      attemptId,
      questionId,
      login.token,
      { answer: "c", clientSeq: 2, baseVersion: 1 },
      leaseCookies,
    );
    expect(continued.statusCode, continued.body).toBe(200);
    expect(continued.json()).toMatchObject({
      accepted: true,
      serverVersion: 2,
    });

    const submit = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${attemptId}/submit`,
      cookies: { "auth-token": login.token, ...leaseCookies },
    });
    expect(submit.statusCode, submit.body).toBe(200);
    expect(submit.json()).toMatchObject({ id: attemptId, status: "graded" });
  });

  it("clears presented attempt leases for a non-Candidate login", async () => {
    const teacher = await createDefaultOrgUser("teacher", "Teacher");
    const leaseCookieName = `attempt-lease.${randomUUID()}`;
    const login = await accountLogin(teacher.username, {
      [leaseCookieName]: "residual-lease",
    });
    expect(
      login.responseCookies.some(
        (cookie) =>
          cookie.name === leaseCookieName &&
          cookie.value === "" &&
          cookie.expired,
      ),
      "non-Candidate login must clear the presented attempt lease cookie",
    ).toBe(true);
  });

  it("clears presented attempt leases when a Candidate login carries admission-session", async () => {
    const candidate = await createDefaultOrgCandidate("residual-session");
    const leaseCookieName = `attempt-lease.${randomUUID()}`;
    const login = await accountLogin(candidate.username, {
      [leaseCookieName]: "residual-lease",
      "admission-session": "residual-admission-session",
    });
    expect(
      login.responseCookies.some(
        (cookie) =>
          cookie.name === leaseCookieName &&
          cookie.value === "" &&
          cookie.expired,
      ),
      "a login carrying admission-session must clear the attempt lease cookie",
    ).toBe(true);
  });

  it("clears presented attempt leases for a multi-role account whose primary role is Candidate", async () => {
    const user = await createDefaultOrgUser("multi-role", "Candidate", [
      "Teacher",
    ]);
    const leaseCookieName = `attempt-lease.${randomUUID()}`;
    const login = await accountLogin(user.username, {
      [leaseCookieName]: "residual-lease",
    });
    expect(
      login.responseCookies.some(
        (cookie) =>
          cookie.name === leaseCookieName &&
          cookie.value === "" &&
          cookie.expired,
      ),
      "only a pure Candidate role set may preserve the attempt lease cookie",
    ).toBe(true);
  });
});
