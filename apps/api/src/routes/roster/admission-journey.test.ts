import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { schema } from "@exam/db/schema/pg";
import type { RequestContext } from "@exam/domain";
import { resetRuntimeConfigForTest } from "../../config/runtimeConfig.js";
import { resetResolvedProductConfigurationForTest } from "../../product/compositionRoot.js";
import { hashPassword } from "@exam/auth/password";
import { signJWT } from "@exam/auth/session";
import { getRuntimeConfig } from "../../config/runtimeConfig.js";
import type { TestContext } from "../testHelpers.js";
import { buildTestApp, uniquePrefix } from "../testHelpers.js";
import admissionRosterRoutes from "../admissionRoster.js";
import admissionRedemptionRoutes from "../admissionRedemption.js";
import attemptRoutes from "../attempts.js";
import courseRoutes from "../course.js";
import questionRoutes from "../question.js";
import examRoutes from "../exam.js";
import authRoutes from "../auth.js";

/**
 * S4-c end-to-end API journey (ADR-030 D3 + Q4-d, #645, Owner ruling 3):
 * enable roster on a PUBLISHED queue exam → register a roster entry
 * (materializing the source='roster' profile) → issue a credential →
 * redeem it (CAS, HttpOnly cookie, session created) → the roster candidate
 * joins the DURABLE queue (converging into exam_admissions + an enrollment
 * row — no second admission authority) → batch release ADMITS them →
 * START takes the paper. Negative arms: attachment-bearing enablement
 * rejection (reverse order), same-shape redemption rejections, two-device
 * CAS convergence (repo-level pin exists; API re-rejection here), and the
 * ordinary-account exam keeping its current behavior.
 *
 * Queue timing uses the REAL batch schedule: batchSize=1 / batchInterval=1
 * releases the first joiner immediately (batch 1 at the anchor instant), so
 * wait→release is observable without clock control.
 */

const ORIGINAL_PRESET = process.env.PRODUCT_PRESET;
const ORIGINAL_APPEND = process.env.PRODUCT_CAPABILITIES_APPEND;

function usePairAppended(): void {
  process.env.PRODUCT_CAPABILITIES_APPEND =
    "admission.roster,attempt.single_device";
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
}

let ctx: TestContext;
let courseId: string;
let questionId: string;
let journeyExamIdForR2: string;
let r2AdmittedEntryId: string;
let rosterProfileCountBeforeR2 = 0;
let cookieExamId: string;

function adminCookies() {
  return { cookies: { "auth-token": ctx.adminToken } };
}

async function seedCourseAndQuestion(): Promise<void> {
  const now = new Date();
  courseId = randomUUID();
  await ctx.db.insert(schema.courses).values({
    id: courseId,
    organizationId: ctx.org.id,
    name: "S4c Course",
    code: `S4C-${courseId.slice(0, 4)}`,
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
}

function frozenSnapshot(questionKey: string, withAttachment: boolean) {
  return [
    {
      originalQuestionId: questionKey,
      type: "single_choice",
      content: "1+1=?",
      contentDocument: null,
      answerMode: null,
      attachments: withAttachment
        ? [{ url: "https://example.com/a.pdf", type: "file", name: "a.pdf" }]
        : [],
      options: [
        { id: "a", content: "1" },
        { id: "b", content: "2" },
      ],
      standardAnswer: "b",
      score: 50,
      gradingRule: {
        multiSelectScoring: "all_correct_full",
        fillBlankMatchMode: "exact",
      },
      order: 0,
      rubric: null,
    },
  ];
}

/** Creates a PUBLISHED exam row (frozen snapshot from the fixture question). */
async function seedPublishedExam(
  controlFlags: Record<string, unknown>,
  withAttachment = false,
): Promise<string> {
  const now = new Date();
  const id = randomUUID();
  await ctx.db.insert(schema.exams).values({
    id,
    organizationId: ctx.org.id,
    title: `S4c Exam ${id.slice(0, 4)}`,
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
    questionSnapshot: frozenSnapshot(questionId, withAttachment),
    controlFlags,
    retakePolicy: "unlimited",
    scoreStrategy: "highest",
    maxAttempts: 3,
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

beforeAll(async () => {
  usePairAppended();
  ctx = await buildTestApp(async (fastify) => {
    await fastify.register(authRoutes, { prefix: "/auth" });
    await fastify.register(courseRoutes);
    await fastify.register(questionRoutes);
    await fastify.register(examRoutes, { prefix: "" });
    await fastify.register(admissionRosterRoutes);
    await fastify.register(admissionRedemptionRoutes);
    await fastify.register(attemptRoutes);
  });
  await seedCourseAndQuestion();
  journeyExamIdForR2 = await seedPublishedExam({
    shuffleQuestions: false,
    shuffleOptions: false,
    detectTabSwitch: false,
    disableCopyPaste: false,
    requireQueue: true,
    requireRosterAdmission: true,
    requireSingleActiveDevice: false,
    batchSize: 1,
    batchInterval: 1,
    restrictIp: false,
    requireLockdown: false,
    showResultImmediately: true,
  });
  cookieExamId = await seedPublishedExam({
    shuffleQuestions: false,
    shuffleOptions: false,
    detectTabSwitch: false,
    disableCopyPaste: false,
    requireQueue: false,
    requireRosterAdmission: true,
    requireSingleActiveDevice: false,
    batchSize: 10,
    batchInterval: 3,
    restrictIp: false,
    requireLockdown: false,
    showResultImmediately: true,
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

describe("S4-c roster journey (published queue exam)", () => {
  let examId: string;
  let rosterEntryId: string;
  let sessionToken: string;
  let candidateProfileId: string;
  let journeyAttemptId: string;

  it("enables roster admission on the PUBLISHED paper (reverse order, snapshot clean)", async () => {
    examId = await seedPublishedExam({
      shuffleQuestions: false,
      shuffleOptions: false,
      detectTabSwitch: false,
      disableCopyPaste: false,
      requireQueue: true,
      requireRosterAdmission: false,
      requireSingleActiveDevice: false,
      batchSize: 1,
      batchInterval: 1,
      restrictIp: false,
      requireLockdown: false,
      showResultImmediately: true,
    });
    const res = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/roster-admission/enable`,
      ...adminCookies(),
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ examId, requireRosterAdmission: true });
    const exam = await ctx.db
      .select()
      .from(schema.exams)
      .where(eq(schema.exams.id, examId));
    expect(exam[0]!.controlFlags.requireRosterAdmission).toBe(true);
  });

  it("rejects enabling roster on an attachment-bearing frozen snapshot (Q4-d reverse)", async () => {
    const badExamId = await seedPublishedExam(
      {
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
      true,
    );
    const res = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${badExamId}/roster-admission/enable`,
      ...adminCookies(),
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.details).toEqual({ questions: [questionId] });
    const exam = await ctx.db
      .select()
      .from(schema.exams)
      .where(eq(schema.exams.id, badExamId));
    expect(exam[0]!.controlFlags.requireRosterAdmission).toBe(false);
  });

  it("registers a roster entry — the single materialization path (source='roster', N-01)", async () => {
    const res = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/roster`,
      payload: {
        registrationKey: "  S-100  ",
        snapshot: { name: "王五", externalId: "S-100" },
      },
      ...adminCookies(),
    });
    expect(res.statusCode, res.body).toBe(201);
    const body = res.json();
    rosterEntryId = body.id;
    expect(body.registrationKey).toBe("s-100");
    // Materialized in the same transaction: claimed + profile set.
    expect(body.status).toBe("claimed");
    expect(body.candidateProfileId).not.toBeNull();
    candidateProfileId = body.candidateProfileId;

    const profile = await ctx.db
      .select()
      .from(schema.candidateProfiles)
      .where(eq(schema.candidateProfiles.id, candidateProfileId));
    expect(profile[0]!.userId).toBeNull();
    expect(profile[0]!.source).toBe("roster");

    // No second profile row exists for this org beyond the account seeds.
    const rosterProfiles = await ctx.db
      .select()
      .from(schema.candidateProfiles)
      .where(
        and(
          eq(schema.candidateProfiles.organizationId, ctx.org.id),
          eq(schema.candidateProfiles.source, "roster"),
        ),
      );
    expect(rosterProfiles).toHaveLength(1);
  });

  it("issues + redeems a credential: HttpOnly session cookie, digest-only session row, same-shape re-reject", async () => {
    const issue = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/admission-credentials`,
      payload: {
        rosterEntryId,
        operationId: `op-${randomUUID()}`,
        ttlSeconds: 3_600,
      },
      ...adminCookies(),
    });
    expect(issue.statusCode, issue.body).toBe(201);
    const token = issue.json().token as string;
    const credentialId = issue.json().credentialId as string;
    expect(typeof token).toBe("string");

    const redeem = await ctx.app.inject({
      method: "POST",
      url: "/api/admission-sessions/redeem",
      payload: { token },
    });
    expect(redeem.statusCode, redeem.body).toBe(200);
    expect(redeem.json()).toEqual({ redeemed: true, examId });

    const setCookie = redeem.headers["set-cookie"] as unknown;
    const cookieLine = (
      Array.isArray(setCookie) ? setCookie[0] : (setCookie as string)
    ) as string;
    expect(cookieLine).toContain("admission-session=");
    expect(cookieLine.toLowerCase()).toContain("httponly");
    expect(cookieLine.toLowerCase()).toContain("samesite=strict");
    // The session token is COOKIE-ONLY: never body, never URL.
    expect(redeem.body).not.toContain(token);
    sessionToken = cookieLine.split(";")[0]!.split("=").slice(1).join("=");

    // ADR-030 D3: /auth/me projects the credential-session identity (the
    // SPA's session-restore probe) — no users row, Candidate role, the
    // ADR-fixed capability subset, and the roster snapshot's display name.
    const me = await ctx.app.inject({
      method: "GET",
      url: "/api/auth/me",
      cookies: { "admission-session": sessionToken },
    });
    expect(me.statusCode, me.body).toBe(200);
    const meBody = me.json();
    expect(meBody.id).toBe(candidateProfileId);
    expect(meBody.role).toBe("Candidate");
    expect(meBody.name).toBe("王五");
    expect(meBody.capabilities).toContain("exam.take");
    expect(meBody.capabilities).not.toContain("score.own.view");

    const sessions = await ctx.db
      .select()
      .from(schema.admissionSessions)
      .where(
        and(
          eq(schema.admissionSessions.organizationId, ctx.org.id),
          eq(schema.admissionSessions.examId, examId),
        ),
      );
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.candidateProfileId).toBe(candidateProfileId);
    expect(sessions[0]!.boundAttemptId).toBeNull();
    expect(sessions[0]!.tokenDigest).toHaveLength(64);
    expect(sessions[0]!.tokenDigest).not.toBe(token);

    // ADR-030 D4/D5: redemption is an authority event — the audit row commits
    // in the SAME transaction as the credential consumption and the session
    // creation, attributed to the roster candidate (never the anonymous HTTP
    // caller). Token material is unrepresentable in the payload.
    const redemptionAudits = await ctx.db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.action, "admission.credential.redeem"));
    expect(redemptionAudits).toHaveLength(1);
    const redemptionAudit = redemptionAudits[0]!;
    expect(redemptionAudit.actorId).toBe(`candidate:${candidateProfileId}`);
    expect(redemptionAudit.targetType).toBe("admission_credential");
    expect(redemptionAudit.targetId).toBe(credentialId);
    expect(redemptionAudit.metadata).toMatchObject({
      credentialId,
      rosterEntryId,
      examId,
      sessionId: sessions[0]!.id,
    });
    expect(redemptionAudit.metadata).not.toHaveProperty("token");
    expect(redemptionAudit.metadata).not.toHaveProperty("tokenDigest");

    // Consumed credential and unknown token: IDENTICAL rejection shape.
    const reRedeem = await ctx.app.inject({
      method: "POST",
      url: "/api/admission-sessions/redeem",
      payload: { token },
    });
    const unknown = await ctx.app.inject({
      method: "POST",
      url: "/api/admission-sessions/redeem",
      payload: { token: "totally-unknown-token-1234567890" },
    });
    expect(reRedeem.statusCode).toBe(409);
    expect(unknown.statusCode).toBe(409);
    // Same shape: identical code + message; only the per-request id differs.
    const strip = (body: string) => {
      const parsed = JSON.parse(body) as { error: Record<string, unknown> };
      delete (parsed.error as Record<string, unknown>).requestId;
      return parsed.error;
    };
    expect(strip(reRedeem.body)).toEqual(strip(unknown.body));
  });

  it("roster candidate joins the durable queue, converges an enrollment row, and starts the paper", async () => {
    const queueRes = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/queue`,
      cookies: { "admission-session": sessionToken },
    });
    expect(queueRes.statusCode, queueRes.body).toBe(200);
    const queueBody = queueRes.json();
    // batchSize=1 / interval=1s: batch 1 releases at the anchor instant —
    // the first joiner is admitted immediately (wire: status=ready).
    expect(queueBody.status).toBe("ready");

    // Convergence: an enrollment row exists (assigned) for the roster
    // candidate — the same eligibility/attempt authorities, no second system.
    const enrollments = await ctx.db
      .select()
      .from(schema.examEnrollments)
      .where(
        and(
          eq(schema.examEnrollments.examId, examId),
          eq(schema.examEnrollments.candidateId, candidateProfileId),
        ),
      );
    expect(enrollments).toHaveLength(1);
    expect(enrollments[0]!.status).toBe("assigned");

    // START takes the paper (201, full frozen snapshot).
    const startRes = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/start`,
      cookies: { "admission-session": sessionToken },
    });
    expect(startRes.statusCode, startRes.body).toBe(201);
    const attempt = startRes.json();
    expect(attempt.questionSnapshot).toHaveLength(1);
    expect(attempt.questionSnapshot[0].originalQuestionId).toBe(questionId);

    // The durable admission was consumed WITH the attempt (paired CAS).
    const admissions = await ctx.db
      .select()
      .from(schema.examAdmissions)
      .where(eq(schema.examAdmissions.examId, examId));
    expect(admissions).toHaveLength(1);
    expect(admissions[0]!.consumedAt).not.toBeNull();
    expect(admissions[0]!.consumedAttemptId).toBe(attempt.id);
    journeyAttemptId = attempt.id as string;
  });

  it("the session reads its own exam only (GET /candidate/exams lists just this exam)", async () => {
    // Enroll the SAME roster profile into a second, non-roster exam — the
    // session must never see it (ADR-030 D3:449-455).
    const otherExamId = await seedPublishedExam({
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
    });
    const enroll = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${otherExamId}/enrollments`,
      payload: { candidateIds: [candidateProfileId] },
      ...adminCookies(),
    });
    expect(enroll.statusCode, enroll.body).toBe(200);

    const list = await ctx.app.inject({
      method: "GET",
      url: "/api/candidate/exams",
      cookies: { "admission-session": sessionToken },
    });
    expect(list.statusCode, list.body).toBe(200);
    const listed = list.json() as Array<{ examId: string }>;
    expect(listed.map((e) => e.examId)).toEqual([examId]);

    // The other exam's detail is invisible to the session (exam-scope pin →
    // anti-enumeration 404), even though the profile holds an enrollment.
    const foreign = await ctx.app.inject({
      method: "GET",
      url: `/api/candidate/exams/${otherExamId}`,
      cookies: { "admission-session": sessionToken },
    });
    expect(foreign.statusCode).toBe(404);
  });

  it("the session takes the paper, saves an answer and submits (own-attempt by candidateId+examId)", async () => {
    const take = await ctx.app.inject({
      method: "GET",
      url: `/api/candidate/attempts/${journeyAttemptId}/take`,
      cookies: { "admission-session": sessionToken },
    });
    expect(take.statusCode, take.body).toBe(200);
    expect(take.json().questions).toHaveLength(1);
    expect(take.json().questions[0].id).toBe(questionId);

    const save = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${journeyAttemptId}/answers/${questionId}`,
      payload: {
        attemptId: journeyAttemptId,
        questionId,
        answer: "b",
        clientSeq: 1,
        clientSavedAt: new Date().toISOString(),
        baseVersion: 0,
      },
      cookies: { "admission-session": sessionToken },
    });
    expect(save.statusCode, save.body).toBe(200);
    expect(save.json().accepted).toBe(true);

    const submit = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${journeyAttemptId}/submit`,
      payload: { attemptId: journeyAttemptId },
      cookies: { "admission-session": sessionToken },
    });
    expect(submit.statusCode, submit.body).toBe(200);
    expect(submit.json().status).toMatch(/submitted|graded/);

    // Anti-enumeration across principals: an unknown attempt id is 404.
    const unknown = await ctx.app.inject({
      method: "GET",
      url: `/api/candidate/attempts/${randomUUID()}/take`,
      cookies: { "admission-session": sessionToken },
    });
    expect(unknown.statusCode).toBe(404);

    // A DIFFERENT roster candidate on the SAME exam gets the same 404 for
    // this attempt (the own-attempt gate's candidateId predicate) — the
    // session scope is the candidate × exam pair, not the exam alone.
    const second = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/roster`,
      payload: { registrationKey: "s-101", snapshot: { name: "赵六" } },
      ...adminCookies(),
    });
    expect(second.statusCode, second.body).toBe(201);
    const secondCredential = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/admission-credentials`,
      payload: {
        rosterEntryId: second.json().id,
        operationId: `op-${randomUUID()}`,
        ttlSeconds: 3_600,
      },
      ...adminCookies(),
    });
    const secondRedeem = await ctx.app.inject({
      method: "POST",
      url: "/api/admission-sessions/redeem",
      payload: { token: secondCredential.json().token },
    });
    expect(secondRedeem.statusCode).toBe(200);
    const secondSetCookie = secondRedeem.headers["set-cookie"] as unknown;
    const secondCookieLine = (
      Array.isArray(secondSetCookie) ? secondSetCookie[0] : secondSetCookie
    ) as string;
    const secondSession = secondCookieLine
      .split(";")[0]!
      .split("=")
      .slice(1)
      .join("=");
    const crossCandidate = await ctx.app.inject({
      method: "GET",
      url: `/api/candidate/attempts/${journeyAttemptId}/take`,
      cookies: { "admission-session": secondSession },
    });
    expect(crossCandidate.statusCode).toBe(404);
  });
});

describe("S4-c ordinary account exams keep current behavior", () => {
  it("a non-roster exam stays non-roster and its account candidate path is unchanged", async () => {
    const examId = await seedPublishedExam({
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
    });
    const exam = await ctx.db
      .select()
      .from(schema.exams)
      .where(eq(schema.exams.id, examId));
    expect(exam[0]!.controlFlags.requireRosterAdmission).toBe(false);

    // A FRESH account candidate (the seed creates no candidate profiles)
    // enrolls + starts through the ordinary path — regression: the journey
    // above did not touch the non-roster surface.
    const now = new Date();
    const accountUserId = randomUUID();
    const accountProfileId = randomUUID();
    await ctx.db.insert(schema.users).values({
      id: accountUserId,
      organizationId: ctx.org.id,
      username: `s4c-account-${uniquePrefix()}`,
      passwordHash: await hashPassword("password123"),
      name: "S4c Account Candidate",
      role: "Candidate",
      isActive: true,
      createdAt: now,
      updatedAt: now,
    });
    await ctx.db.insert(schema.userRoleAssignments).values({
      id: randomUUID(),
      organizationId: ctx.org.id,
      userId: accountUserId,
      role: "Candidate",
      isPrimary: true,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    });
    await ctx.db.insert(schema.candidateProfiles).values({
      id: accountProfileId,
      organizationId: ctx.org.id,
      userId: accountUserId,
      fields: {},
      source: "account",
      createdAt: now,
      updatedAt: now,
    });
    const accountToken = signJWT(
      {
        actorId: accountUserId,
        role: "Candidate",
        organizationId: ctx.org.id,
        authEpoch: 0,
      },
      getRuntimeConfig().authSecret.jwtSecret,
    );

    const enroll = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/enrollments`,
      payload: { candidateIds: [accountProfileId] },
      ...adminCookies(),
    });
    expect(enroll.statusCode, enroll.body).toBe(200);
    const start = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/start`,
      cookies: { "auth-token": accountToken },
    });
    expect(start.statusCode, start.body).toBe(201);
    expect(start.json().questionSnapshot).toHaveLength(1);
  });
});

describe("S4-c R2 — withdrawing the ceiling stops NEW entry, keeps admitted sessions", () => {
  beforeAll(async () => {
    // R2 fixture: one entry that gets admitted before the withdrawal.
    const registered = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${journeyExamIdForR2}/roster`,
      payload: {
        registrationKey: "r2-admitted",
        snapshot: { name: "R2 已换" },
      },
      ...adminCookies(),
    });
    expect(registered.statusCode, registered.body).toBe(201);
    r2AdmittedEntryId = registered.json().id;
  });

  it("rejects a valid un-redeemed credential with the SAME shape once admission.roster is withdrawn (no session, no materialization)", async () => {
    // A roster row that was never materialized (a registered-but-unclaimed
    // row can exist from a pre-withdrawal deployment / direct provisioning).
    const now = new Date();
    const entryId = randomUUID();
    await ctx.db.insert(schema.examRosterEntries).values({
      id: entryId,
      organizationId: ctx.org.id,
      examId: journeyExamIdForR2,
      registrationKey: "r2-entry",
      snapshot: { name: "R2 考生" },
      status: "registered",
      createdAt: now,
      updatedAt: now,
    });

    // Issue while the trial ceiling is still admitted.
    const issue = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${journeyExamIdForR2}/admission-credentials`,
      payload: {
        rosterEntryId: entryId,
        operationId: `op-${randomUUID()}`,
        ttlSeconds: 3_600,
      },
      ...adminCookies(),
    });
    expect(issue.statusCode, issue.body).toBe(201);
    const token = issue.json().token as string;

    const before = await ctx.db
      .select()
      .from(schema.admissionSessions)
      .where(eq(schema.admissionSessions.examId, journeyExamIdForR2));
    expect(before).toHaveLength(0);
    // Roster-profile count authority for the "no materialization" assertion.
    rosterProfileCountBeforeR2 = (
      await ctx.db
        .select()
        .from(schema.candidateProfiles)
        .where(
          and(
            eq(schema.candidateProfiles.organizationId, ctx.org.id),
            eq(schema.candidateProfiles.source, "roster"),
          ),
        )
    ).length;

    // R2: withdraw the bootstrap append configuration (restart-equivalent).
    delete process.env.PRODUCT_CAPABILITIES_APPEND;
    resetRuntimeConfigForTest();
    resetResolvedProductConfigurationForTest();
    try {
      const redeem = await ctx.app.inject({
        method: "POST",
        url: "/api/admission-sessions/redeem",
        payload: { token },
      });
      const unknown = await ctx.app.inject({
        method: "POST",
        url: "/api/admission-sessions/redeem",
        payload: { token: "r2-unknown-token-000000000000" },
      });
      expect(redeem.statusCode).toBe(409);
      expect(unknown.statusCode).toBe(409);
      // Same shape: the withdrawal is indistinguishable from an invalid
      // credential (no configuration/existence oracle).
      const strip = (body: string) => {
        const parsed = JSON.parse(body) as { error: Record<string, unknown> };
        delete (parsed.error as Record<string, unknown>).requestId;
        return parsed.error;
      };
      expect(strip(redeem.body)).toEqual(strip(unknown.body));

      // No new admission session and NO materialization happened.
      const after = await ctx.db
        .select()
        .from(schema.admissionSessions)
        .where(eq(schema.admissionSessions.examId, journeyExamIdForR2));
      expect(after).toHaveLength(0);
      const entry = await ctx.db
        .select()
        .from(schema.examRosterEntries)
        .where(eq(schema.examRosterEntries.id, entryId));
      expect(entry[0]!.candidateProfileId).toBeNull();
      expect(entry[0]!.status).toBe("registered");
      const rosterProfiles = await ctx.db
        .select()
        .from(schema.candidateProfiles)
        .where(
          and(
            eq(schema.candidateProfiles.organizationId, ctx.org.id),
            eq(schema.candidateProfiles.source, "roster"),
          ),
        );
      // The journey's own materialized profile is the only roster profile —
      // the rejected redemption created none.
      expect(rosterProfiles.length).toBe(rosterProfileCountBeforeR2);
    } finally {
      usePairAppended();
    }
  });

  it("an already-redeemed session keeps working after the ceiling is withdrawn (admitted = admitted)", async () => {
    // Fresh entry + credential + redemption under the trial ceiling.
    const issue = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${journeyExamIdForR2}/admission-credentials`,
      payload: {
        rosterEntryId: r2AdmittedEntryId,
        operationId: `op-${randomUUID()}`,
        ttlSeconds: 3_600,
      },
      ...adminCookies(),
    });
    expect(issue.statusCode, issue.body).toBe(201);
    const redeem = await ctx.app.inject({
      method: "POST",
      url: "/api/admission-sessions/redeem",
      payload: { token: issue.json().token },
    });
    expect(redeem.statusCode).toBe(200);
    const setCookie = redeem.headers["set-cookie"] as unknown;
    const cookieLine = (
      Array.isArray(setCookie) ? setCookie[0] : setCookie
    ) as string;
    const admittedSession = cookieLine
      .split(";")[0]!
      .split("=")
      .slice(1)
      .join("=");

    delete process.env.PRODUCT_CAPABILITIES_APPEND;
    resetRuntimeConfigForTest();
    resetResolvedProductConfigurationForTest();
    try {
      // The admitted candidate's session still authorizes the protected
      // entry: queue join succeeds and the admission row is created.
      const queue = await ctx.app.inject({
        method: "POST",
        url: `/api/attempts/${journeyExamIdForR2}/queue`,
        cookies: { "admission-session": admittedSession },
      });
      expect(queue.statusCode, queue.body).toBe(200);
    } finally {
      usePairAppended();
    }
  });
});

describe("S4-c admission-session cookie transport policy", () => {
  it("sets Secure only when the canonical origin is https (F-03)", async () => {
    const original = process.env.PUBLIC_WEB_ORIGIN;
    const redeemFresh = async (): Promise<string> => {
      const register = await ctx.app.inject({
        method: "POST",
        url: `/api/exams/${cookieExamId}/roster`,
        payload: {
          registrationKey: `cookie-${randomUUID().slice(0, 8)}`,
          snapshot: { name: "Cookie 考生" },
        },
        ...adminCookies(),
      });
      expect(register.statusCode, register.body).toBe(201);
      const issue = await ctx.app.inject({
        method: "POST",
        url: `/api/exams/${cookieExamId}/admission-credentials`,
        payload: {
          rosterEntryId: register.json().id,
          operationId: `op-${randomUUID()}`,
          ttlSeconds: 3_600,
        },
        ...adminCookies(),
      });
      expect(issue.statusCode, issue.body).toBe(201);
      const redeem = await ctx.app.inject({
        method: "POST",
        url: "/api/admission-sessions/redeem",
        payload: { token: issue.json().token },
      });
      expect(redeem.statusCode, redeem.body).toBe(200);
      const setCookie = redeem.headers["set-cookie"] as unknown;
      return (Array.isArray(setCookie) ? setCookie[0] : setCookie) as string;
    };

    try {
      process.env.PUBLIC_WEB_ORIGIN = "https://exam.example.test";
      resetRuntimeConfigForTest();
      resetResolvedProductConfigurationForTest();
      const httpsCookie = await redeemFresh();
      expect(httpsCookie.toLowerCase()).toContain("secure");

      process.env.PUBLIC_WEB_ORIGIN = "http://localhost:5173";
      resetRuntimeConfigForTest();
      resetResolvedProductConfigurationForTest();
      const httpCookie = await redeemFresh();
      expect(httpCookie.toLowerCase()).not.toContain("secure");
    } finally {
      if (original === undefined) {
        delete process.env.PUBLIC_WEB_ORIGIN;
      } else {
        process.env.PUBLIC_WEB_ORIGIN = original;
      }
      resetRuntimeConfigForTest();
      resetResolvedProductConfigurationForTest();
    }
  });
});
