import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { schema } from "@exam/db/schema/pg";
import { getRuntimeConfig } from "../config/runtimeConfig.js";
import {
  buildTestApp,
  createCandidateViaApi,
  createExamViaApi,
  publishExamViaApi,
  uniquePrefix,
} from "./testHelpers.js";
import authRoutes from "./auth.js";
import candidateRoutes from "./candidate.js";
import attemptRoutes from "./attempts.js";
import examRoutes from "./exam.js";
import courseRoutes from "./course.js";
import questionRoutes from "./question.js";
import { createUserRepo } from "@exam/db/repository/userRepo";
import { createCandidateRepo } from "@exam/db/repository/candidateRepo";

describe("candidate profile invariant", () => {
  let ctx: Awaited<ReturnType<typeof buildTestApp>>;

  beforeAll(async () => {
    ctx = await buildTestApp(async (fastify) => {
      await fastify.register(authRoutes, { prefix: "/auth" });
      await fastify.register(candidateRoutes);
      await fastify.register(attemptRoutes);
      await fastify.register(courseRoutes);
      await fastify.register(questionRoutes);
      await fastify.register(examRoutes);
    });
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  it("POST /api/candidates creates both user and candidateProfile", async () => {
    const candidate = await createCandidateViaApi(
      ctx.app,
      ctx.adminToken,
      `invariant-test-1-${uniquePrefix()}`,
      ctx.org.id,
    );

    expect(candidate.candidateProfileId).toBeDefined();
    expect(candidate.userId).toBeDefined();

    const userRepo = createUserRepo(ctx.db);
    const user = await userRepo.findById(
      {
        kind: "user" as const,
        actorId: ctx.admin.id,
        organizationId: ctx.org.id,
        targetOrganizationId: ctx.org.id,
        role: "Admin",
        permissions: [],
        sessionId: "test",
      },
      candidate.userId,
    );
    expect(user).toBeDefined();
    expect(user!.role).toBe("Candidate");

    const candidateRepo = createCandidateRepo(ctx.db);
    const profile = await candidateRepo.findById(
      {
        kind: "user" as const,
        actorId: ctx.admin.id,
        organizationId: ctx.org.id,
        targetOrganizationId: ctx.org.id,
        role: "Admin",
        permissions: [],
        sessionId: "test",
      },
      candidate.candidateProfileId,
    );
    expect(profile).toBeDefined();
    expect(profile!.userId).toBe(candidate.userId);
  });

  it("Candidate with profile can get candidate exams", async () => {
    const candidate = await createCandidateViaApi(
      ctx.app,
      ctx.adminToken,
      `invariant-test-2-${uniquePrefix()}`,
      ctx.org.id,
    );

    const res = await ctx.app.inject({
      method: "GET",
      url: "/api/candidate/exams",
      cookies: { "auth-token": candidate.token },
    });
    expect(res.statusCode).toBe(200);
    expect(Array.isArray(res.json())).toBe(true);
  });

  it("candidate without profile is rejected at the candidate-runtime boundary", async () => {
    const bareUserId = randomUUID();
    await ctx.db.insert(schema.users).values({
      id: bareUserId,
      organizationId: ctx.org.id,
      username: `bare-cand-${uniquePrefix()}`,
      passwordHash: await (
        await import("@exam/auth/password")
      ).hashPassword("test123"),
      name: "Bare Candidate",
      role: "Candidate",
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    // This user must authenticate (positive test) — seed an active
    // primary Candidate assignment so capability resolution produces Candidate's
    // preset rather than 401 AUTH_REQUIRED.
    const now = new Date();
    await ctx.db.insert(schema.userRoleAssignments).values({
      id: randomUUID(),
      organizationId: ctx.org.id,
      userId: bareUserId,
      role: "Candidate" as never,
      isPrimary: true,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    });
    const { signJWT } = await import("@exam/auth/session");
    const bareToken = signJWT(
      {
        actorId: bareUserId,
        role: "Candidate",
        organizationId: ctx.org.id,
        authEpoch: 0,
      },
      getRuntimeConfig().authSecret.jwtSecret,
    );

    const res = await ctx.app.inject({
      method: "GET",
      url: "/api/candidate/exams",
      cookies: { "auth-token": bareToken },
    });
    // ADR-030 D9.3: the candidate-runtime boundary requires a non-empty
    // candidateId. An account without a candidate profile is authenticated
    // but has no candidate runtime to enter — 403, never a fabricated empty
    // principal.
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe("PERMISSION_DENIED");
  });

  it("candidate without profile cannot start exam attempt", async () => {
    const bareUserId = randomUUID();
    await ctx.db.insert(schema.users).values({
      id: bareUserId,
      organizationId: ctx.org.id,
      username: `bare-start-cand-${uniquePrefix()}`,
      passwordHash: await (
        await import("@exam/auth/password")
      ).hashPassword("test123"),
      name: "Bare Start Candidate",
      role: "Candidate",
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    // This user must authenticate (positive control for the
    // negative 401/403 assertions below) — seed an active primary Candidate
    // assignment so capability resolution produces Candidate's preset rather
    // than 401 AUTH_REQUIRED.
    const now = new Date();
    await ctx.db.insert(schema.userRoleAssignments).values({
      id: randomUUID(),
      organizationId: ctx.org.id,
      userId: bareUserId,
      role: "Candidate" as never,
      isPrimary: true,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    });
    const { signJWT } = await import("@exam/auth/session");
    const bareToken = signJWT(
      {
        actorId: bareUserId,
        role: "Candidate",
        organizationId: ctx.org.id,
        authEpoch: 0,
      },
      getRuntimeConfig().authSecret.jwtSecret,
    );

    const examId = await createExamViaApi(ctx.app, ctx.adminToken, {
      examTitle: "Profile Invariant Start Exam",
      courseCode: "PI-START-101",
      courseName: "Profile Invariant Start Course",
      questionContent: "Is this a test?",
      questionAnswer: true,
      questionScore: 10,
      durationMinutes: 60,
      passingScore: 5,
      totalScore: 10,
    });
    await publishExamViaApi(ctx.app, ctx.adminToken, examId);

    const res = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${examId}/start`,
      cookies: { "auth-token": bareToken },
    });
    // The start route declares eligibilityDenialMode "permission_denied":
    // a profile-less candidate fails closed at the authz preHandler with
    // 403 PERMISSION_DENIED, never 201.
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe("PERMISSION_DENIED");
  });

  it("answer save against a nonexistent attempt is rejected with the not-found mapping", async () => {
    // ADR-030 D9.3: the candidate-runtime boundary needs a candidate profile,
    // so this ownership probe uses a real profile-bearing candidate rather
    // than the profile-less seed user.
    const candidate = await createCandidateViaApi(
      ctx.app,
      ctx.adminToken,
      `invariant-test-save-${uniquePrefix()}`,
      ctx.org.id,
    );
    const { signJWT } = await import("@exam/auth/session");
    const token = signJWT(
      {
        actorId: candidate.userId,
        role: "Candidate",
        organizationId: ctx.org.id,
        authEpoch: 0,
      },
      getRuntimeConfig().authSecret.jwtSecret,
    );
    const fakeAttemptId = "00000000-0000-0000-0000-000000000000";
    const fakeQuestionId = "00000000-0000-0000-0000-000000000001";
    const res = await ctx.app.inject({
      method: "POST",
      url: `/api/attempts/${fakeAttemptId}/answers/${fakeQuestionId}`,
      payload: {
        attemptId: fakeAttemptId,
        questionId: fakeQuestionId,
        answer: true,
        clientSeq: 1,
        clientSavedAt: new Date().toISOString(),
        baseVersion: 0,
      },
      cookies: { "auth-token": token },
    });
    expect(res.statusCode).toBe(404);
  });
});
