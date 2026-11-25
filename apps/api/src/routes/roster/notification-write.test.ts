import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { schema } from "@exam/db/schema/pg";
import type { QuestionSnapshot } from "@exam/domain";
import type { TestContext } from "../testHelpers.js";
import {
  buildTestApp,
  createCandidateViaApi,
  uniquePrefix,
} from "../testHelpers.js";
import examRoutes from "../exam.js";
import attemptRoutes from "../attempts.js";
import scoreRoutes from "../scores.js";
import candidateRoutes from "../candidate.js";

/**
 * Real-PostgreSQL characterization of the two notification write paths that
 * depend on `candidate_profiles.user_id` (ADR-030 D6 / D-02 / Q8-C4):
 *
 *   A. publishing results of an exam that includes an account-less candidate;
 *   B. enrolling an account-less candidate in a published exam.
 *
 * The approved behavior is: the business transaction commits, account-backed
 * candidates receive their Inbox/outbox rows, and an account-less candidate is
 * skipped as a recipient with an explicit audit fact (the Inbox is
 * account-addressed; these candidates are delivered offline after the publish
 * gate). The negative probe pins the remaining invariant: no recipientless
 * `notifications` row is invented.
 *
 * Evidence discipline: every assertion includes the DB terminal state, not
 * just the HTTP status.
 */

interface BoundCandidate {
  profileId: string;
  userId: string;
  token: string;
}

function findSqlState(error: unknown): string | undefined {
  let current: unknown = error;
  const seen = new Set<unknown>();
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const candidate = current as { code?: unknown; cause?: unknown };
    if (typeof candidate.code === "string") return candidate.code;
    current = candidate.cause;
  }
  return undefined;
}

function errorText(error: unknown): string {
  let current: unknown = error;
  const seen = new Set<unknown>();
  const parts: string[] = [];
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const candidate = current as { message?: unknown; cause?: unknown };
    if (typeof candidate.message === "string") parts.push(candidate.message);
    current = candidate.cause;
  }
  return parts.join(" | ");
}

describe("notification writes with unbound candidates (ADR-030 D6)", () => {
  let ctx: TestContext;
  let courseId: string;
  let questionId: string;

  beforeAll(async () => {
    ctx = await buildTestApp(async (fastify) => {
      await fastify.register(examRoutes, { prefix: "" });
      await fastify.register(attemptRoutes, { prefix: "" });
      await fastify.register(scoreRoutes, { prefix: "" });
      await fastify.register(candidateRoutes, { prefix: "" });
    });
    courseId = randomUUID();
    questionId = randomUUID();
    await ctx.db.insert(schema.courses).values({
      id: courseId,
      organizationId: ctx.org.id,
      name: "Roster Notification Course",
      code: `ROSTER-NOTIF-${uniquePrefix()}`,
      description: "",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await ctx.db.insert(schema.questions).values({
      id: questionId,
      organizationId: ctx.org.id,
      courseId,
      type: "single_choice",
      content: "Choose A",
      options: [
        { id: "a", content: "A" },
        { id: "b", content: "B" },
      ],
      standardAnswer: "a",
      attachments: [],
      score: 10,
      difficulty: 1,
      tags: [],
      gradingRule: {
        multiSelectScoring: "all_correct_full",
        fillBlankMatchMode: "exact",
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  async function createPublishedExam(title: string): Promise<string> {
    const createResponse = await ctx.app.inject({
      method: "POST",
      url: "/api/exams",
      payload: {
        title,
        description: "",
        courseId,
        timingMode: "timed_window",
        durationMinutes: 60,
        openAt: new Date(Date.now() - 3_600_000).toISOString(),
        closeAt: new Date(Date.now() + 86_400_000).toISOString(),
        passingScore: 6,
        totalScore: 10,
        questionSelectionMode: "manual",
        questionIds: [questionId],
        controlFlags: {
          shuffleQuestions: false,
          shuffleOptions: false,
          detectTabSwitch: false,
          disableCopyPaste: false,
          requireQueue: false,
          batchSize: 10,
          batchInterval: 3,
          restrictIp: false,
          requireLockdown: false,
          showResultImmediately: true,
        },
        retakePolicy: "unlimited",
        scoreStrategy: "highest",
        maxAttempts: 3,
        resultPublicationMode: "manual",
      },
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(createResponse.statusCode).toBe(201);
    const examId = createResponse.json().id as string;
    const publishResponse = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/publish`,
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(publishResponse.statusCode).toBe(200);
    return examId;
  }

  async function createBoundCandidate(label: string): Promise<BoundCandidate> {
    const candidate = await createCandidateViaApi(
      ctx.app,
      ctx.adminToken,
      `${label}-${uniquePrefix()}`,
      ctx.org.id,
    );
    const email = `${label}-${uniquePrefix()}@test.local`;
    await ctx.db
      .update(schema.users)
      .set({ email })
      .where(eq(schema.users.id, candidate.userId));
    return {
      profileId: candidate.candidateProfileId,
      userId: candidate.userId,
      token: candidate.token,
    };
  }

  /** Direct fixture: an account-less profile is the only viable roster seed. */
  async function createUnboundProfile(): Promise<string> {
    const profileId = randomUUID();
    await ctx.db.insert(schema.candidateProfiles).values({
      id: profileId,
      organizationId: ctx.org.id,
      userId: null,
      fields: {},
      source: "roster",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    return profileId;
  }

  async function enrollAndGradeViaApi(
    examId: string,
    candidate: BoundCandidate,
  ): Promise<{ attemptId: string; enrollmentId: string }> {
    const enroll = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/enrollments`,
      payload: { candidateIds: [candidate.profileId] },
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(enroll.statusCode, enroll.body).toBe(200);
    const enrollmentId = enroll.json().enrollments[0].id as string;
    const start = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/start`,
      cookies: { "auth-token": candidate.token },
    });
    expect(start.statusCode).toBe(201);
    const attemptId = start.json().id as string;
    await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${attemptId}/answers/${questionId}`,
      payload: {
        attemptId,
        questionId,
        answer: "a",
        clientSeq: 1,
        clientSavedAt: new Date().toISOString(),
        baseVersion: 0,
      },
      cookies: { "auth-token": candidate.token },
    });
    const submit = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${attemptId}/submit`,
      cookies: { "auth-token": candidate.token },
    });
    expect(submit.statusCode).toBe(200);
    return { attemptId, enrollmentId };
  }

  /**
   * Direct fixture for a graded, result-visible enrollment without an account.
   * Mirrors the durable facts the submit hook writes: terminal graded attempt,
   * score fields present, auto-graded status, enrollment final pointers.
   */
  async function enrollUnboundWithGradedAttempt(
    examId: string,
    profileId: string,
  ): Promise<{ enrollmentId: string; attemptId: string }> {
    const now = new Date();
    const enrollmentId = randomUUID();
    const attemptId = randomUUID();
    await ctx.db.insert(schema.examEnrollments).values({
      id: enrollmentId,
      organizationId: ctx.org.id,
      examId,
      candidateId: profileId,
      status: "completed",
      attemptCount: 1,
      finalScore: 10,
      finalPassed: true,
      finalAttemptId: attemptId,
      createdAt: now,
      updatedAt: now,
    });
    await ctx.db.insert(schema.examAttempts).values({
      id: attemptId,
      organizationId: ctx.org.id,
      examId,
      enrollmentId,
      candidateId: profileId,
      attemptNo: 1,
      status: "graded",
      questionSnapshot: [] as QuestionSnapshot[],
      answers: [],
      gradingResult: [],
      score: 10,
      passed: true,
      startedAt: now,
      deadlineAt: now,
      submittedAt: now,
      gradedAt: now,
      lastActivityAt: now,
      gradingStatus: "auto_graded",
      submittedAnswers: null,
      submissionReason: "submitted_by_candidate",
      misconduct: null,
      createdAt: now,
      updatedAt: now,
    });
    return { enrollmentId, attemptId };
  }

  async function resultPublishedInbox(examId: string) {
    return ctx.db
      .select()
      .from(schema.notifications)
      .where(eq(schema.notifications.dedupeKey, `result_published:${examId}`));
  }

  async function outboxFor(userId: string, examId: string) {
    return ctx.db
      .select()
      .from(schema.emailOutbox)
      .where(
        eq(
          schema.emailOutbox.dedupeKey,
          `result_published:${examId}:${userId}`,
        ),
      );
  }

  async function publishResultsAudits(examId: string) {
    return ctx.db
      .select()
      .from(schema.auditLogs)
      .where(
        and(
          eq(schema.auditLogs.action, "exam.publish_results"),
          eq(schema.auditLogs.targetId, examId),
        ),
      );
  }

  async function enrollmentAudits(enrollmentIds: string[]) {
    if (enrollmentIds.length === 0) return [];
    return ctx.db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.action, "enrollment.add"))
      .then((rows) =>
        rows.filter((row) => enrollmentIds.includes(row.targetId)),
      );
  }

  async function enrollmentsFor(examId: string) {
    return ctx.db
      .select()
      .from(schema.examEnrollments)
      .where(eq(schema.examEnrollments.examId, examId));
  }

  // ── Inference A: publishing results with an account-less candidate ──────
  it("A(mixed): publish-results commits, notifies the account candidate and audits the unbound skip", async () => {
    const examId = await createPublishedExam("通知混合发布考试");
    const bound = await createBoundCandidate("publish-bound");
    await enrollAndGradeViaApi(examId, bound);
    const unboundProfileId = await createUnboundProfile();
    await enrollUnboundWithGradedAttempt(examId, unboundProfileId);

    const response = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/publish-results`,
      cookies: { "auth-token": ctx.adminToken },
    });
    await ctx.drainAuditWrites();
    const responseBody = response.json();

    const examRow = (
      await ctx.db
        .select()
        .from(schema.exams)
        .where(eq(schema.exams.id, examId))
    )[0];
    const inbox = await resultPublishedInbox(examId);
    const outbox = await outboxFor(bound.userId, examId);
    const audits = await publishResultsAudits(examId);

    // EV-DB: the whole terminal state is captured in one assertion so a red
    // run shows the rollback facts, not just the HTTP status.
    expect({
      status: response.statusCode,
      body: responseBody,
      resultsPublishedAt: examRow?.resultsPublishedAt ?? null,
      inboxRecipients: inbox.map((row) => row.recipientUserId),
      outboxCount: outbox.length,
      auditCount: audits.length,
      auditSkipCount: audits[0]?.metadata.skippedUnboundCandidateCount ?? null,
    }).toEqual({
      status: 200,
      body: {
        ok: true,
        resultsPublishedAt: expect.any(String),
        alreadyPublished: false,
      },
      resultsPublishedAt: expect.any(Date),
      inboxRecipients: [bound.userId],
      outboxCount: 1,
      auditCount: 1,
      auditSkipCount: 1,
    });

    // Shared-copy shape for the one account recipient is unchanged.
    expect(inbox[0]).toMatchObject({
      type: "result_published",
      title: "考试结果已发布",
      actionPath: expect.stringMatching(/^\/exam\/.+\/result$/),
    });

    // Idempotent replay leaves the timestamp and the fan-out untouched.
    const second = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/publish-results`,
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(second.statusCode).toBe(200);
    expect(second.json().alreadyPublished).toBe(true);
    expect(second.json().resultsPublishedAt).toBe(
      responseBody.resultsPublishedAt,
    );
    expect(await resultPublishedInbox(examId)).toHaveLength(1);
  });

  it("A(all-account): publish-results keeps the existing account-only behavior", async () => {
    const examId = await createPublishedExam("通知全账号发布考试");
    const bound = await createBoundCandidate("publish-only");
    await enrollAndGradeViaApi(examId, bound);

    const response = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/publish-results`,
      cookies: { "auth-token": ctx.adminToken },
    });
    await ctx.drainAuditWrites();

    const inbox = await resultPublishedInbox(examId);
    const outbox = await outboxFor(bound.userId, examId);
    const audits = await publishResultsAudits(examId);

    expect(response.statusCode).toBe(200);
    expect(inbox.map((row) => row.recipientUserId)).toEqual([bound.userId]);
    expect(outbox).toHaveLength(1);
    expect(audits).toHaveLength(1);
    // No skip fact when every visible result has an account recipient.
    expect(audits[0]?.metadata).not.toHaveProperty(
      "skippedUnboundCandidateCount",
    );
  });

  // ── Inference B: enrolling an account-less candidate ────────────────────
  it("B(mixed): enrollment commits, notifies the account candidate and audits the unbound skip", async () => {
    const examId = await createPublishedExam("通知混合报名考试");
    const bound = await createBoundCandidate("enroll-bound");
    const unboundProfileId = await createUnboundProfile();

    const response = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/enrollments`,
      payload: { candidateIds: [bound.profileId, unboundProfileId] },
      cookies: { "auth-token": ctx.adminToken },
    });
    await ctx.drainAuditWrites();
    const responseBody = response.json();

    const enrollments = await enrollmentsFor(examId);
    const boundEnrollment = enrollments.find(
      (row) => row.candidateId === bound.profileId,
    );
    const unboundEnrollment = enrollments.find(
      (row) => row.candidateId === unboundProfileId,
    );

    const boundInbox = boundEnrollment
      ? await ctx.db
          .select()
          .from(schema.notifications)
          .where(
            eq(
              schema.notifications.dedupeKey,
              `exam_assigned:${boundEnrollment.id}`,
            ),
          )
      : [];
    const unboundInbox = unboundEnrollment
      ? await ctx.db
          .select()
          .from(schema.notifications)
          .where(
            eq(
              schema.notifications.dedupeKey,
              `exam_assigned:${unboundEnrollment.id}`,
            ),
          )
      : [];
    const audits = await enrollmentAudits(
      [boundEnrollment?.id, unboundEnrollment?.id].filter(
        (id): id is string => id !== undefined,
      ),
    );
    const boundAudit = boundEnrollment
      ? audits.find((row) => row.targetId === boundEnrollment.id)
      : undefined;
    const unboundAudit = unboundEnrollment
      ? audits.find((row) => row.targetId === unboundEnrollment.id)
      : undefined;

    expect({
      status: response.statusCode,
      body: {
        added: responseBody.added,
        skipped: responseBody.skipped,
      },
      enrollmentCandidateIds: enrollments.map((row) => row.candidateId).sort(),
      boundInboxCount: boundInbox.length,
      unboundInboxCount: unboundInbox.length,
      boundAuditSkip: boundAudit?.metadata.notificationSkipped ?? null,
      unboundAuditSkip: unboundAudit?.metadata.notificationSkipped ?? null,
    }).toEqual({
      status: 200,
      body: { added: 2, skipped: 0 },
      enrollmentCandidateIds: [bound.profileId, unboundProfileId].sort(),
      boundInboxCount: 1,
      unboundInboxCount: 0,
      boundAuditSkip: null,
      unboundAuditSkip: "unbound_candidate",
    });

    // The account notification keeps its existing payload shape.
    expect(boundInbox[0]).toMatchObject({
      type: "exam_assigned",
      title: "考试已安排",
      actionPath: "/exam/list",
    });
  });

  it("B(all-account): enrollment keeps the existing account-only behavior", async () => {
    const examId = await createPublishedExam("通知全账号报名考试");
    const bound = await createBoundCandidate("enroll-only");

    const response = await ctx.app.inject({
      method: "POST",
      url: `/api/exams/${examId}/enrollments`,
      payload: { candidateIds: [bound.profileId] },
      cookies: { "auth-token": ctx.adminToken },
    });
    await ctx.drainAuditWrites();

    const enrollments = await enrollmentsFor(examId);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ added: 1, skipped: 0 });
    expect(enrollments).toHaveLength(1);
    const inbox = await ctx.db
      .select()
      .from(schema.notifications)
      .where(
        eq(
          schema.notifications.dedupeKey,
          `exam_assigned:${enrollments[0]!.id}`,
        ),
      );
    expect(inbox.map((row) => row.recipientUserId)).toEqual([bound.userId]);
    const outbox = await ctx.db
      .select()
      .from(schema.emailOutbox)
      .where(
        eq(schema.emailOutbox.dedupeKey, `exam_assigned:${enrollments[0]!.id}`),
      );
    expect(outbox).toHaveLength(1);
    const audits = await enrollmentAudits([enrollments[0]!.id]);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.metadata).not.toHaveProperty("notificationSkipped");
  });

  // ── Negative probe: no recipientless notification row is invented ───────
  it("rejects a NULL recipient at the notifications table (23502)", async () => {
    let error: unknown;
    try {
      await ctx.db.execute(sql`
        INSERT INTO notifications (
          id, organization_id, recipient_user_id, type, title, body,
          action_path, created_at
        ) VALUES (
          ${randomUUID()}, ${ctx.org.id}, NULL, 'exam_assigned',
          'probe', 'probe', '/exam/list', now()
        )
      `);
    } catch (err) {
      error = err;
    }
    expect(error).toBeDefined();
    expect(findSqlState(error)).toBe("23502");
    expect(errorText(error)).toContain("recipient_user_id");
  });
});
