/**
 * Admin Recovery Center incident queue (contract §5.4).
 *
 * Conformance-focused HTTP tests for `GET /admin/recovery/incidents`:
 *  - Admin-only authorization (`IncidentRecoveryView` granted ONLY to Admin);
 *    Teacher / Grader / Proctor-with-active-assignment / Candidate / anonymous
 *    are all denied.
 *  - Cross-organization data is never returned: a REAL foreign
 *    org→course→exam→incident chain is seeded and proven absent.
 *  - Strict query validation: UUID filters, enum filters, strict boolean
 *    parsing (`unresolvedOnly=false` stays false), createdFrom<=createdTo,
 *    cursor shape — invalid input is 400 at the API boundary.
 *  - Broken parent chain (incident whose exam is not resolvable in-org) fails
 *    closed as 503 AUTHZ_UNAVAILABLE.
 *  - Each server-side filter narrows the page.
 *  - Cursor pagination: no-dup/no-gap, malformed cursor → 400, limit bounds.
 *  - The frozen queue-item projection (incident/examSummary/primaryAttempt/
 *    primaryCandidate/linkedAttemptCount/linkedCandidateCount/activeProctors)
 *    is returned with no per-row frontend refetch required.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyPluginAsync } from "fastify";
import { and, eq, inArray } from "drizzle-orm";
import { schema } from "@exam/db/schema/pg";
import { cleanupOrganizationTestData } from "@exam/db/testCleanup";
import {
  buildTestApp,
  createAssignedUserForTest,
  uniquePrefix,
} from "./testHelpers.js";
import { registerAdminIncidentRoutes } from "./incidents.admin.js";

const plugin: FastifyPluginAsync = async (fastify) => {
  await registerAdminIncidentRoutes(fastify);
};

interface SeedResult {
  examId: string;
  attemptId: string;
  incidentId: string;
  candidateProfileId: string;
}

type RecoveryTestDb = Awaited<ReturnType<typeof buildTestApp>>["db"];

type RecoveryExamInsert = typeof schema.exams.$inferInsert;
type RecoveryAttemptInsert = typeof schema.examAttempts.$inferInsert;

// The four Recovery suites seed the same course→exam→enrollment→attempt chain
// at ~10 sites, differing only in identity fields and the deadline / status /
// score values a given test asserts on. These builders keep one authoritative
// copy of each row shape; per-test overrides stay explicit call arguments.
function recoveryControlFlags(): RecoveryExamInsert["controlFlags"] {
  return {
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
  };
}

async function insertRecoveryCourse(
  db: RecoveryTestDb,
  organizationId: string,
  name: string,
  codePrefix: string,
  now: Date,
  id: string = randomUUID(),
): Promise<void> {
  await db.insert(schema.courses).values({
    id,
    organizationId,
    name,
    code: `${codePrefix}-${uniquePrefix()}`,
    description: "",
    createdAt: now,
    updatedAt: now,
  });
}

async function insertRecoveryExam(
  db: RecoveryTestDb,
  organizationId: string,
  courseId: string,
  title: string,
  now: Date,
  overrides: { id?: string; closeAt?: Date } = {},
): Promise<void> {
  await db.insert(schema.exams).values({
    id: overrides.id ?? randomUUID(),
    organizationId,
    title,
    description: "",
    courseId,
    status: "open",
    timingMode: "timed_window",
    durationMinutes: 60,
    openAt: now,
    closeAt: overrides.closeAt ?? new Date(now.getTime() + 86_400_000),
    passingScore: 60,
    totalScore: 100,
    questionSelectionMode: "manual",
    questionIds: [],
    questionSnapshot: [],
    controlFlags: recoveryControlFlags(),
    retakePolicy: "unlimited",
    scoreStrategy: "highest",
    maxAttempts: 1,
    createdAt: now,
    updatedAt: now,
  });
}

async function insertRecoveryCandidateProfile(
  db: RecoveryTestDb,
  organizationId: string,
  id: string,
  userId: string,
  now: Date,
): Promise<void> {
  await db.insert(schema.candidateProfiles).values({
    id,
    organizationId,
    userId,
    fields: {},
    createdAt: now,
    updatedAt: now,
  });
}

async function insertRecoveryEnrollment(
  db: RecoveryTestDb,
  organizationId: string,
  id: string,
  examId: string,
  candidateId: string,
  now: Date,
): Promise<void> {
  await db.insert(schema.examEnrollments).values({
    id,
    organizationId,
    examId,
    candidateId,
    status: "started",
    attemptCount: 1,
    createdAt: now,
    updatedAt: now,
  });
}

async function insertRecoveryAttempt(
  db: RecoveryTestDb,
  organizationId: string,
  examId: string,
  enrollmentId: string,
  candidateId: string,
  now: Date,
  overrides: {
    id?: string;
    status?: RecoveryAttemptInsert["status"];
    deadlineAt?: Date;
    score?: number;
  } = {},
): Promise<void> {
  await db.insert(schema.examAttempts).values({
    id: overrides.id ?? randomUUID(),
    organizationId,
    examId,
    enrollmentId,
    candidateId,
    attemptNo: 1,
    status: overrides.status ?? "in_progress",
    questionSnapshot: [],
    answers: [],
    startedAt: now,
    deadlineAt: overrides.deadlineAt ?? new Date(now.getTime() + 3_600_000),
    score: overrides.score,
    lastActivityAt: now,
    createdAt: now,
    updatedAt: now,
  });
}

describe("Admin Recovery Center queue — GET /admin/recovery/incidents", () => {
  let ctx: Awaited<ReturnType<typeof buildTestApp>>;
  let adminToken: string;
  let candidateToken: string;
  let cleanupOrgId: string | null = null;
  let seed: SeedResult;
  let proctorToken: string;
  let proctorUserId: string;
  let teacherToken: string;
  let graderToken: string;

  async function seedExamAndIncident(
    orgId: string,
    actorId: string,
    title: string,
  ): Promise<SeedResult> {
    const now = new Date();
    const courseId = randomUUID();
    const examId = randomUUID();
    const attemptId = randomUUID();
    const incidentId = randomUUID();
    const enrollmentId = randomUUID();
    const candidateProfileId = randomUUID();

    await insertRecoveryCourse(
      ctx.db,
      orgId,
      `${title} course`,
      "RC",
      now,
      courseId,
    );
    await insertRecoveryExam(ctx.db, orgId, courseId, title, now, {
      id: examId,
    });
    await insertRecoveryCandidateProfile(
      ctx.db,
      orgId,
      candidateProfileId,
      ctx.candidate.id,
      now,
    );
    await insertRecoveryEnrollment(
      ctx.db,
      orgId,
      enrollmentId,
      examId,
      candidateProfileId,
      now,
    );
    await insertRecoveryAttempt(
      ctx.db,
      orgId,
      examId,
      enrollmentId,
      candidateProfileId,
      now,
      { id: attemptId },
    );
    await ctx.db.insert(schema.examIncidents).values({
      id: incidentId,
      organizationId: orgId,
      examId,
      attemptId,
      candidateId: candidateProfileId,
      type: "network_interruption",
      severity: "major",
      status: "open",
      occurredAt: null,
      description: `${title} queue incident`,
      resolutionSummary: null,
      resolvedAt: null,
      resolvedBy: null,
      reportedBy: actorId,
      version: 1,
      createdAt: now,
      updatedAt: now,
    });
    return { examId, attemptId, incidentId, candidateProfileId };
  }

  /** Seeds a COMPLETE foreign chain: Org → Course → Exam → Incident. */
  async function seedForeignOrgIncident(): Promise<{
    incidentId: string;
    examId: string;
  }> {
    const now = new Date();
    const otherOrgId = randomUUID();
    const otherCourseId = randomUUID();
    const otherExamId = randomUUID();
    const otherIncidentId = randomUUID();

    await ctx.db.insert(schema.organizations).values({
      id: otherOrgId,
      name: "Other Org",
      displayName: "Other Org",
      slug: `other-${otherOrgId}`,
      createdAt: now,
      updatedAt: now,
    });
    await insertRecoveryCourse(
      ctx.db,
      otherOrgId,
      "Other Course",
      "OC",
      now,
      otherCourseId,
    );
    await insertRecoveryExam(
      ctx.db,
      otherOrgId,
      otherCourseId,
      "Foreign Org Exam",
      now,
      { id: otherExamId },
    );
    await ctx.db.insert(schema.examIncidents).values({
      id: otherIncidentId,
      organizationId: otherOrgId,
      examId: otherExamId,
      attemptId: null,
      candidateId: null,
      type: "system_outage",
      severity: "critical",
      status: "open",
      occurredAt: null,
      description: "foreign org incident",
      resolutionSummary: null,
      resolvedAt: null,
      resolvedBy: null,
      reportedBy: ctx.admin.id,
      version: 1,
      createdAt: now,
      updatedAt: now,
    });
    return { incidentId: otherIncidentId, examId: otherExamId };
  }

  beforeAll(async () => {
    ctx = await buildTestApp(plugin);
    cleanupOrgId = ctx.org.id;
    adminToken = ctx.adminToken;
    candidateToken = ctx.candidateToken;
    seed = await seedExamAndIncident(
      ctx.org.id,
      ctx.admin.id,
      "Recovery Queue Exam",
    );

    // Proctor with an ACTIVE Exam assignment + active Proctor role. Holds
    // `incident.view` via the Proctor preset, but MUST still be denied the
    // Recovery queue (proctorAccess: admin_only — this is the contract §15
    // adjudication that `incident.recovery.view` is Admin-only).
    const proctor = await createAssignedUserForTest(
      ctx.db,
      ctx.org.id,
      "Proctor",
      `rcqproctor-${uniquePrefix()}`,
      { isPrimary: true, isActive: true },
    );
    proctorUserId = proctor.user.id;
    proctorToken = proctor.token;
    await ctx.db.insert(schema.examProctorAssignments).values({
      id: randomUUID(),
      organizationId: ctx.org.id,
      examId: seed.examId,
      proctorUserId: proctorUserId,
      status: "active",
      assignedBy: ctx.admin.id,
      assignedAt: new Date(),
      revokedBy: null,
      revokedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    // Teacher / Grader hold none of the Recovery capabilities — their presets
    // do not include `incident.recovery.view`, so the flat gate denies them.
    teacherToken = (
      await createAssignedUserForTest(
        ctx.db,
        ctx.org.id,
        "Teacher",
        `rcqteacher-${uniquePrefix()}`,
      )
    ).token;
    graderToken = (
      await createAssignedUserForTest(
        ctx.db,
        ctx.org.id,
        "Grader",
        `rcqgrader-${uniquePrefix()}`,
      )
    ).token;
  });

  afterAll(async () => {
    if (cleanupOrgId) {
      await cleanupOrganizationTestData(ctx.db, cleanupOrgId);
    }
    await ctx.cleanup();
  });

  it("Admin reads the queue — returns frozen queue-item projection", async () => {
    const res = await ctx.app.inject({
      method: "GET",
      url: "/api/admin/recovery/incidents",
      cookies: { "auth-token": adminToken },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(Array.isArray(body.items)).toBe(true);
    expect(body.nextCursor).toBeNull();
    const item = body.items.find(
      (i: { incident: { id: string } }) => i.incident.id === seed.incidentId,
    );
    expect(item).toBeDefined();
    expect(item.incident.type).toBe("network_interruption");
    expect(item.incident.severity).toBe("major");
    expect(item.incident.version).toBe(1);
    expect(item.examSummary).toEqual({
      id: seed.examId,
      title: "Recovery Queue Exam",
      status: "open",
    });
    expect(item.primaryAttempt).toEqual({
      id: seed.attemptId,
      candidateId: seed.candidateProfileId,
      status: "in_progress",
      deadlineAt: expect.any(String),
    });
    expect(item.primaryCandidate).toEqual({
      id: seed.candidateProfileId,
      displayName: expect.any(String),
    });
    expect(item.linkedAttemptCount).toBe(1);
    expect(item.linkedCandidateCount).toBe(1);
    expect(item.activeProctors).toEqual([
      { userId: proctorUserId, displayName: expect.any(String) },
    ]);
  });

  it("Proctor with incident.view + active assignment is STILL denied", async () => {
    const res = await ctx.app.inject({
      method: "GET",
      url: "/api/admin/recovery/incidents",
      cookies: { "auth-token": proctorToken },
    });
    // 403 — Proctor preset does not include IncidentRecoveryView.
    expect(res.statusCode).toBe(403);
  });

  it("Candidate is denied", async () => {
    const res = await ctx.app.inject({
      method: "GET",
      url: "/api/admin/recovery/incidents",
      cookies: { "auth-token": candidateToken },
    });
    expect(res.statusCode).toBe(403);
  });

  it("Teacher is denied", async () => {
    const res = await ctx.app.inject({
      method: "GET",
      url: "/api/admin/recovery/incidents",
      cookies: { "auth-token": teacherToken },
    });
    expect(res.statusCode).toBe(403);
  });

  it("Grader is denied", async () => {
    const res = await ctx.app.inject({
      method: "GET",
      url: "/api/admin/recovery/incidents",
      cookies: { "auth-token": graderToken },
    });
    expect(res.statusCode).toBe(403);
  });

  it("Anonymous (no cookie) is denied", async () => {
    const res = await ctx.app.inject({
      method: "GET",
      url: "/api/admin/recovery/incidents",
    });
    expect(res.statusCode).toBe(401);
  });

  it("cross-organization incidents never appear (tenant isolation)", async () => {
    // Build a REAL foreign chain (Org B → Course B → Exam B → Incident B)
    // and prove the Admin (Org A) page never contains it — the enrichment
    // path would fail if the foreign row ever leaked into the org-scoped
    // page query.
    const { incidentId: foreignIncidentId, examId: foreignExamId } =
      await seedForeignOrgIncident();
    const res = await ctx.app.inject({
      method: "GET",
      url: "/api/admin/recovery/incidents",
      cookies: { "auth-token": adminToken },
    });
    expect(res.statusCode).toBe(200);
    const items = res.json().items as Array<{
      incident: { id: string; examId: string };
    }>;
    // The Admin's own incident is present…
    expect(items.some((i) => i.incident.id === seed.incidentId)).toBe(true);
    // …and the foreign incident/exam never is.
    expect(items.some((i) => i.incident.id === foreignIncidentId)).toBe(false);
    expect(items.every((i) => i.incident.examId !== foreignExamId)).toBe(true);
  });

  it("unresolvedOnly=false keeps resolved incidents (strict boolean parsing)", async () => {
    const now = new Date();
    const resolvedId = randomUUID();
    await ctx.db.insert(schema.examIncidents).values({
      id: resolvedId,
      organizationId: ctx.org.id,
      examId: seed.examId,
      attemptId: null,
      candidateId: null,
      type: "operator_error",
      severity: "minor",
      status: "resolved",
      occurredAt: null,
      description: "resolved-incident",
      resolutionSummary: "resolved",
      resolvedAt: now,
      resolvedBy: ctx.admin.id,
      reportedBy: ctx.admin.id,
      version: 2,
      createdAt: now,
      updatedAt: now,
    });
    // "false" must NOT enable the unresolved filter (z.coerce.boolean bug).
    const res = await ctx.app.inject({
      method: "GET",
      url: "/api/admin/recovery/incidents?unresolvedOnly=false",
      cookies: { "auth-token": adminToken },
    });
    expect(res.statusCode).toBe(200);
    expect(
      (res.json().items as Array<{ incident: { id: string } }>).some(
        (i) => i.incident.id === resolvedId,
      ),
      "resolved incident must appear when unresolvedOnly=false",
    ).toBe(true);
    // And true still excludes it.
    const resTrue = await ctx.app.inject({
      method: "GET",
      url: "/api/admin/recovery/incidents?unresolvedOnly=true",
      cookies: { "auth-token": adminToken },
    });
    expect(resTrue.statusCode).toBe(200);
    expect(
      (resTrue.json().items as Array<{ incident: { id: string } }>).some(
        (i) => i.incident.id === resolvedId,
      ),
    ).toBe(false);
  });

  it("invalid text-ID filters are rejected with 400 (empty / overlong)", async () => {
    const longId = "x".repeat(129);
    const badQueries = [
      "examId=", // empty
      `examId=${longId}`, // overlong
      "candidateId=",
      "assignedProctorUserId=",
      "attemptId=not-a-uuid", // attemptId remains UUID-authoritative
    ];
    for (const q of badQueries) {
      const res = await ctx.app.inject({
        method: "GET",
        url: `/api/admin/recovery/incidents?${q}`,
        cookies: { "auth-token": adminToken },
      });
      expect(res.statusCode, `query ${q} must be 400`).toBe(400);
      expect(res.json().error.code).toBe("VALIDATION_ERROR");
    }
  });

  it("non-UUID text IDs are accepted for filters (text-ID authoritative model)", async () => {
    // exams.id / candidate_profiles.id / users.id are `text` — DB-legal
    // non-UUID ids that the rest of the API accepts must not be rejected here.
    const now = new Date();
    const courseId = randomUUID();
    const examId = "exam-nonuuid-1";
    const candUserId = "user-cand-nonuuid-1";
    const candId = "cand-nonuuid-1";
    const proctorUserId = "user-proctor-nonuuid-1";

    await insertRecoveryCourse(
      ctx.db,
      ctx.org.id,
      "Non-UUID Course",
      "NU",
      now,
      courseId,
    );
    await insertRecoveryExam(
      ctx.db,
      ctx.org.id,
      courseId,
      "Non-UUID Exam",
      now,
      { id: examId },
    );
    await ctx.db.insert(schema.users).values([
      {
        id: candUserId,
        organizationId: ctx.org.id,
        username: `nonuuid-cand-${uniquePrefix()}`,
        passwordHash: "hash",
        name: "NonUUID Candidate",
        role: "Candidate",
        isActive: true,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: proctorUserId,
        organizationId: ctx.org.id,
        username: `nonuuid-proc-${uniquePrefix()}`,
        passwordHash: "hash",
        name: "NonUUID Proctor",
        role: "Proctor",
        isActive: true,
        createdAt: now,
        updatedAt: now,
      },
    ]);
    await insertRecoveryCandidateProfile(
      ctx.db,
      ctx.org.id,
      candId,
      candUserId,
      now,
    );
    await ctx.db.insert(schema.examProctorAssignments).values({
      id: randomUUID(),
      organizationId: ctx.org.id,
      examId: seed.examId,
      proctorUserId,
      status: "active",
      assignedBy: ctx.admin.id,
      assignedAt: now,
      revokedBy: null,
      revokedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    await ctx.db.insert(schema.examIncidents).values([
      {
        id: randomUUID(),
        organizationId: ctx.org.id,
        examId,
        attemptId: null,
        candidateId: null,
        type: "other",
        severity: "info",
        status: "open",
        occurredAt: null,
        description: "nonuuid-exam-incident",
        resolutionSummary: null,
        resolvedAt: null,
        resolvedBy: null,
        reportedBy: ctx.admin.id,
        version: 1,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: randomUUID(),
        organizationId: ctx.org.id,
        examId: seed.examId,
        attemptId: null,
        candidateId: candId,
        type: "other",
        severity: "info",
        status: "open",
        occurredAt: null,
        description: "nonuuid-cand-incident",
        resolutionSummary: null,
        resolvedAt: null,
        resolvedBy: null,
        reportedBy: ctx.admin.id,
        version: 1,
        createdAt: now,
        updatedAt: now,
      },
    ]);

    const byExam = await ctx.app.inject({
      method: "GET",
      url: `/api/admin/recovery/incidents?examId=${examId}`,
      cookies: { "auth-token": adminToken },
    });
    expect(byExam.statusCode).toBe(200);
    expect(
      (byExam.json().items as Array<{ incident: { examId: string } }>).some(
        (i) => i.incident.examId === examId,
      ),
    ).toBe(true);

    const byCand = await ctx.app.inject({
      method: "GET",
      url: `/api/admin/recovery/incidents?candidateId=${candId}`,
      cookies: { "auth-token": adminToken },
    });
    expect(byCand.statusCode).toBe(200);
    expect(
      (
        byCand.json().items as Array<{ incident: { candidateId: string } }>
      ).some((i) => i.incident.candidateId === candId),
    ).toBe(true);

    const byProctor = await ctx.app.inject({
      method: "GET",
      url: `/api/admin/recovery/incidents?assignedProctorUserId=${proctorUserId}`,
      cookies: { "auth-token": adminToken },
    });
    expect(byProctor.statusCode).toBe(200);
    expect(byProctor.json().items.length).toBeGreaterThan(0);
  });

  it("invalid enum filters are rejected with 400", async () => {
    const badQueries = [
      "status=bogus",
      "severity=catastrophic",
      "incidentType=bogus",
      "unresolvedOnly=1",
    ];
    for (const q of badQueries) {
      const res = await ctx.app.inject({
        method: "GET",
        url: `/api/admin/recovery/incidents?${q}`,
        cookies: { "auth-token": adminToken },
      });
      expect(res.statusCode, `query ${q} must be 400`).toBe(400);
      expect(res.json().error.code).toBe("VALIDATION_ERROR");
    }
  });

  it("createdFrom after createdTo is rejected with 400", async () => {
    const res = await ctx.app.inject({
      method: "GET",
      url: "/api/admin/recovery/incidents?createdFrom=2026-08-01T00:00:00.000Z&createdTo=2026-07-01T00:00:00.000Z",
      cookies: { "auth-token": adminToken },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("VALIDATION_ERROR");
  });

  it("filters narrow the page — status filter", async () => {
    const res = await ctx.app.inject({
      method: "GET",
      url: "/api/admin/recovery/incidents?status=resolved",
      cookies: { "auth-token": adminToken },
    });
    expect(res.statusCode).toBe(200);
    const items = res.json().items as Array<{
      incident: { status: string };
    }>;
    for (const it of items) expect(it.incident.status).toBe("resolved");
  });

  it("filters narrow the page — examId filter", async () => {
    const res = await ctx.app.inject({
      method: "GET",
      url: `/api/admin/recovery/incidents?examId=${seed.examId}`,
      cookies: { "auth-token": adminToken },
    });
    expect(res.statusCode).toBe(200);
    const items = res.json().items as Array<{
      examSummary: { id: string };
    }>;
    for (const it of items) expect(it.examSummary.id).toBe(seed.examId);
  });

  it("filters narrow the page — severity filter", async () => {
    const res = await ctx.app.inject({
      method: "GET",
      url: "/api/admin/recovery/incidents?severity=critical",
      cookies: { "auth-token": adminToken },
    });
    expect(res.statusCode).toBe(200);
    const items = res.json().items as Array<{
      incident: { severity: string };
    }>;
    for (const it of items) expect(it.incident.severity).toBe("critical");
  });

  it("filters narrow the page — assignedProctorUserId (current active)", async () => {
    const res = await ctx.app.inject({
      method: "GET",
      url: `/api/admin/recovery/incidents?assignedProctorUserId=${proctorUserId}`,
      cookies: { "auth-token": adminToken },
    });
    expect(res.statusCode).toBe(200);
    const items = res.json().items as Array<{
      activeProctors: Array<{ userId: string }>;
    }>;
    for (const it of items)
      expect(it.activeProctors.some((p) => p.userId === proctorUserId)).toBe(
        true,
      );
  });

  it("limit bounds — limit=1 yields at most one item and a nextCursor", async () => {
    const res = await ctx.app.inject({
      method: "GET",
      url: "/api/admin/recovery/incidents?limit=1",
      cookies: { "auth-token": adminToken },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.items.length).toBeLessThanOrEqual(1);
  });

  // ── #784 B3 — the honest-count boundary the dashboard card renders ──
  // The response has no `total`, so the card's three-branch display rests on
  // the keyset protocol: `nextCursor === null` ⇔ this page holds ALL matching
  // rows. These two tests pin that equivalence at the card's limit (20) on a
  // dedicated exam (the examId filter controls the exact base count the
  // org-wide queue cannot).
  describe("unresolved count boundary at the dashboard page limit (B02 anchor)", () => {
    let boundaryExamId: string;

    /** Seeds `count` incidents directly on the boundary exam. */
    async function seedBoundaryIncidents(
      statuses: Array<"open" | "investigating" | "resolved" | "dismissed">,
      examId: string = boundaryExamId,
    ): Promise<void> {
      const now = new Date();
      const rows = statuses.map((status, i) => ({
        id: randomUUID(),
        organizationId: ctx.org.id,
        examId,
        attemptId: null,
        candidateId: null,
        type: "network_interruption" as const,
        severity: "minor" as const,
        status,
        occurredAt: null,
        description: `boundary incident ${i}`,
        resolutionSummary: status === "resolved" ? "done" : null,
        resolvedAt: status === "resolved" ? now : null,
        resolvedBy: status === "resolved" ? ctx.admin.id : null,
        reportedBy: ctx.admin.id,
        version: 1,
        createdAt: now,
        // Strictly increasing timestamps keep the keyset order deterministic.
        updatedAt: new Date(now.getTime() + i),
      }));
      await ctx.db.insert(schema.examIncidents).values(rows);
    }

    it("exactly 20 unresolved (plus resolved noise) → nextCursor=null proves the exact count 20", async () => {
      const now = new Date();
      const courseId = randomUUID();
      boundaryExamId = randomUUID();
      await insertRecoveryCourse(
        ctx.db,
        ctx.org.id,
        "boundary course",
        "RB",
        now,
        courseId,
      );
      await insertRecoveryExam(
        ctx.db,
        ctx.org.id,
        courseId,
        "Boundary Exam",
        now,
        {
          id: boundaryExamId,
        },
      );
      await seedBoundaryIncidents([
        ...Array<"open">(20).fill("open"),
        ...Array<"resolved">(5).fill("resolved"),
      ]);

      const res = await ctx.app.inject({
        method: "GET",
        url: `/api/admin/recovery/incidents?unresolvedOnly=true&limit=20&examId=${boundaryExamId}`,
        cookies: { "auth-token": adminToken },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.items.length).toBe(20);
      // A null cursor with a FULL page is what makes 20 an exact fact.
      expect(body.nextCursor).toBeNull();
      for (const it of body.items)
        expect(["open", "investigating"]).toContain(it.incident.status);
    });

    it("a 21st unresolved incident flips the same query to a bounded page (>20)", async () => {
      await seedBoundaryIncidents(["open"]);

      const res = await ctx.app.inject({
        method: "GET",
        url: `/api/admin/recovery/incidents?unresolvedOnly=true&limit=20&examId=${boundaryExamId}`,
        cookies: { "auth-token": adminToken },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.items.length).toBe(20);
      expect(body.nextCursor).not.toBeNull();
    });

    it("unresolvedOnly=true positively includes investigating and excludes terminal statuses", async () => {
      // Isolated exam so the page is exactly the four seeded rows — the
      // status set equality dies if the predicate drops investigating or
      // leaks a terminal status, which a negatives-only probe cannot see.
      const now = new Date();
      const courseId = randomUUID();
      const predicateExamId = randomUUID();
      await insertRecoveryCourse(
        ctx.db,
        ctx.org.id,
        "predicate course",
        "RP",
        now,
        courseId,
      );
      await insertRecoveryExam(
        ctx.db,
        ctx.org.id,
        courseId,
        "Predicate Exam",
        now,
        {
          id: predicateExamId,
        },
      );
      await seedBoundaryIncidents(
        ["open", "investigating", "resolved", "dismissed"],
        predicateExamId,
      );

      const res = await ctx.app.inject({
        method: "GET",
        url: `/api/admin/recovery/incidents?unresolvedOnly=true&examId=${predicateExamId}`,
        cookies: { "auth-token": adminToken },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      const items = body.items as Array<{ incident: { status: string } }>;
      expect(items.map((it) => it.incident.status).sort()).toEqual([
        "investigating",
        "open",
      ]);
      expect(items.length).toBe(2);
      expect(body.nextCursor).toBeNull();
    });
  });

  it("limit over max is rejected with 400", async () => {
    const res = await ctx.app.inject({
      method: "GET",
      url: "/api/admin/recovery/incidents?limit=1000",
      cookies: { "auth-token": adminToken },
    });
    expect(res.statusCode).toBe(400);
  });

  it("malformed cursors are rejected with 400 (shape / non-UUID id / non-canonical datetime)", async () => {
    // Three input partitions of the same RecoveryCursorWireSchema refine —
    // an invalid cursor must be rejected at the API boundary, never reach
    // the repo's keyset predicate.
    const badCursors = [
      "not-a-cursor", // missing `<createdAtISO>|<id>` pipe shape
      "2026-08-01T00:00:00.000Z%7Cnot-a-uuid", // id is not a UUID
      `2026-08-01%7C${seed.incidentId}`, // datetime is not canonical ISO
    ];
    for (const cursor of badCursors) {
      const res = await ctx.app.inject({
        method: "GET",
        url: `/api/admin/recovery/incidents?cursor=${cursor}`,
        cookies: { "auth-token": adminToken },
      });
      expect(res.statusCode, `cursor ${cursor} must be 400`).toBe(400);
    }
  });

  it("cursor pagination — no-dup/no-gap across pages", async () => {
    // Seed several more incidents so pagination exercises multiple pages.
    const now = new Date();
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const id = randomUUID();
      ids.push(id);
      await ctx.db.insert(schema.examIncidents).values({
        id,
        organizationId: ctx.org.id,
        examId: seed.examId,
        attemptId: null,
        candidateId: null,
        type: "other",
        severity: "info",
        status: "open",
        occurredAt: null,
        description: `paginate-${i}`,
        resolutionSummary: null,
        resolvedAt: null,
        resolvedBy: null,
        reportedBy: ctx.admin.id,
        version: 1,
        createdAt: new Date(now.getTime() + i * 60_000),
        updatedAt: new Date(now.getTime() + i * 60_000),
      });
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 6; page++) {
      const query = cursor ? `&cursor=${encodeURIComponent(cursor)}` : "";
      const url: string = `/api/admin/recovery/incidents?limit=2${query}`;
      const res = await ctx.app.inject({
        method: "GET",
        url,
        cookies: { "auth-token": adminToken },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        items: Array<{ incident: { id: string; description: string } }>;
        nextCursor: string | null;
      };
      for (const it of body.items) {
        if (it.incident.description.startsWith("paginate-")) {
          seen.push(it.incident.id);
        }
      }
      cursor = body.nextCursor;
      if (!cursor) break;
    }
    // All 3 paginate incidents must appear exactly once.
    expect(seen.length).toBe(3);
    expect(new Set(seen).size).toBe(3);
    for (const id of ids) expect(seen).toContain(id);
  });

  it("broken parent chain fails closed with 503 AUTHZ_UNAVAILABLE", async () => {
    // An incident in the Admin's org whose examId references an exam that
    // exists but belongs to ANOTHER org — the org-scoped parent lookup cannot
    // resolve the chain. The queue must fail closed (503 AUTHZ_UNAVAILABLE),
    // never silently drop the row from the admin audit surface.
    const now = new Date();
    const brokenOrgId = randomUUID();
    const brokenCourseId = randomUUID();
    const brokenExamId = randomUUID();
    const brokenIncidentId = randomUUID();
    await ctx.db.insert(schema.organizations).values({
      id: brokenOrgId,
      name: "Broken Org",
      displayName: "Broken Org",
      slug: `broken-${brokenOrgId}`,
      createdAt: now,
      updatedAt: now,
    });
    await insertRecoveryCourse(
      ctx.db,
      brokenOrgId,
      "Broken Course",
      "BC",
      now,
      brokenCourseId,
    );
    await insertRecoveryExam(
      ctx.db,
      brokenOrgId,
      brokenCourseId,
      "Broken Foreign Exam",
      now,
      { id: brokenExamId },
    );
    await ctx.db.insert(schema.examIncidents).values({
      id: brokenIncidentId,
      organizationId: ctx.org.id,
      examId: brokenExamId,
      attemptId: null,
      candidateId: null,
      type: "other",
      severity: "info",
      status: "open",
      occurredAt: null,
      description: "broken-parent",
      resolutionSummary: null,
      resolvedAt: null,
      resolvedBy: null,
      reportedBy: ctx.admin.id,
      version: 1,
      createdAt: now,
      updatedAt: now,
    });
    try {
      const res = await ctx.app.inject({
        method: "GET",
        url: "/api/admin/recovery/incidents",
        cookies: { "auth-token": adminToken },
      });
      expect(res.statusCode).toBe(503);
      expect(res.json().error.code).toBe("AUTHZ_UNAVAILABLE");
    } finally {
      // Remove the corrupted row so it cannot poison later queue reads.
      await ctx.db
        .delete(schema.examIncidents)
        .where(
          and(
            eq(schema.examIncidents.organizationId, ctx.org.id),
            eq(schema.examIncidents.id, brokenIncidentId),
          ),
        );
    }
  });
});

// ── Recovery Incident Aggregate Detail (contract §6.3) ──

describe("Admin Recovery aggregate detail — GET /admin/recovery/incidents/:incidentId", () => {
  let ctx2: Awaited<ReturnType<typeof buildTestApp>>;
  let adminToken2: string;
  let candidateToken2: string;
  let cleanupOrgId2: string | null = null;
  let aggregateIncidentId: string;
  let aggregateExamId: string;
  let aggregateAttemptId: string;
  let aggregateCandidateProfileId: string;
  let proctor2Token: string;
  let proctor2UserId: string;

  beforeAll(async () => {
    ctx2 = await buildTestApp(plugin);
    cleanupOrgId2 = ctx2.org.id;
    adminToken2 = ctx2.adminToken;
    candidateToken2 = ctx2.candidateToken;

    // Build an exam + attempt + candidate + proctor + incident for the aggregate.
    const now = new Date();
    const courseId = randomUUID();
    aggregateExamId = randomUUID();
    const attemptId = randomUUID();
    const enrollmentId = randomUUID();
    const candidateProfileId = randomUUID();
    aggregateIncidentId = randomUUID();
    aggregateAttemptId = attemptId;
    aggregateCandidateProfileId = candidateProfileId;

    await insertRecoveryCourse(
      ctx2.db,
      ctx2.org.id,
      "Aggregate Detail Course",
      "ADC",
      now,
      courseId,
    );
    await insertRecoveryExam(
      ctx2.db,
      ctx2.org.id,
      courseId,
      "Aggregate Detail Exam",
      now,
      { id: aggregateExamId },
    );
    await insertRecoveryCandidateProfile(
      ctx2.db,
      ctx2.org.id,
      candidateProfileId,
      ctx2.candidate.id,
      now,
    );
    await insertRecoveryEnrollment(
      ctx2.db,
      ctx2.org.id,
      enrollmentId,
      aggregateExamId,
      candidateProfileId,
      now,
    );
    await insertRecoveryAttempt(
      ctx2.db,
      ctx2.org.id,
      aggregateExamId,
      enrollmentId,
      candidateProfileId,
      now,
      { id: attemptId },
    );
    await ctx2.db.insert(schema.examIncidents).values({
      id: aggregateIncidentId,
      organizationId: ctx2.org.id,
      examId: aggregateExamId,
      attemptId,
      candidateId: candidateProfileId,
      type: "device_failure",
      severity: "major",
      status: "open",
      occurredAt: null,
      description: "aggregate detail route incident",
      resolutionSummary: null,
      resolvedAt: null,
      resolvedBy: null,
      reportedBy: ctx2.admin.id,
      version: 1,
      createdAt: now,
      updatedAt: now,
    });

    // Proctor with active assignment on this exam — must STILL be denied.
    const proctor = await createAssignedUserForTest(
      ctx2.db,
      ctx2.org.id,
      "Proctor",
      `aggproctor-${uniquePrefix()}`,
      { isPrimary: true, isActive: true },
    );
    proctor2UserId = proctor.user.id;
    proctor2Token = proctor.token;
    await ctx2.db.insert(schema.examProctorAssignments).values({
      id: randomUUID(),
      organizationId: ctx2.org.id,
      examId: aggregateExamId,
      proctorUserId: proctor2UserId,
      status: "active",
      assignedBy: ctx2.admin.id,
      assignedAt: now,
      revokedBy: null,
      revokedAt: null,
      createdAt: now,
      updatedAt: now,
    });
  });

  afterAll(async () => {
    if (cleanupOrgId2) {
      await cleanupOrganizationTestData(ctx2.db, cleanupOrgId2);
    }
    await ctx2.cleanup();
  });

  it("Admin reads the aggregate — returns frozen projection", async () => {
    const res = await ctx2.app.inject({
      method: "GET",
      url: `/api/admin/recovery/incidents/${aggregateIncidentId}`,
      cookies: { "auth-token": adminToken2 },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.incident.id).toBe(aggregateIncidentId);
    expect(body.incident.version).toBe(1);
    // examSummary now carries closeAt (effective-deadline canonical input).
    expect(body.examSummary.id).toBe(aggregateExamId);
    expect(body.examSummary.title).toBe("Aggregate Detail Exam");
    expect(body.examSummary.status).toBe("open");
    expect(body.examSummary.closeAt).toEqual(expect.any(String));
    expect(Array.isArray(body.events)).toBe(true);
    expect(Array.isArray(body.notes)).toBe(true);
    expect(Array.isArray(body.actions)).toBe(true);
    expect(Array.isArray(body.attemptMemberships)).toBe(true);
    expect(Array.isArray(body.interruptionLinks)).toBe(true);
    expect(Array.isArray(body.candidateSummaries)).toBe(true);
    expect(Array.isArray(body.attemptSummaries)).toBe(true);
    expect(Array.isArray(body.timeAdjustmentSummaries)).toBe(true);
    expect(Array.isArray(body.auditReferences)).toBe(true);
    expect(body.snapshotAt).toEqual(expect.any(String));
    // allowedActions is the FINAL per-caller intersection (J5-R0 §6.2 / §6.3):
    // status candidates(open) ∩ Admin capabilities (investigate + resolve) ∩
    // incident shape. The seeded incident is ANCHORED, so `link_attempt` is
    // structurally impossible (ADR-014 §2 anchor/membership mutual exclusion)
    // and MUST be absent even though the status machine lists it.
    expect(body.allowedActions).toEqual([
      "investigate",
      "add_note",
      "change_severity",
      "resolve",
      "dismiss",
      "link_action",
      "link_interruption",
    ]);
    expect(body.allowedActions).not.toContain("link_attempt");
    // Each attempt summary carries the EFFECTIVE deadline (not raw deadlineAt)
    // — the field is renamed to make the semantics explicit — and the score
    // (Task 7a additive field; null because the seeded attempts are ungraded).
    for (const a of body.attemptSummaries) {
      expect(a.effectiveDeadlineAt).toEqual(expect.any(String));
      expect(a).not.toHaveProperty("deadlineAt");
      expect(a.score).toBeNull();
    }
  });

  it("Proctor with incident.view + active assignment is STILL denied", async () => {
    const res = await ctx2.app.inject({
      method: "GET",
      url: `/api/admin/recovery/incidents/${aggregateIncidentId}`,
      cookies: { "auth-token": proctor2Token },
    });
    expect(res.statusCode).toBe(403);
  });

  it("Candidate is denied", async () => {
    const res = await ctx2.app.inject({
      method: "GET",
      url: `/api/admin/recovery/incidents/${aggregateIncidentId}`,
      cookies: { "auth-token": candidateToken2 },
    });
    expect(res.statusCode).toBe(403);
  });

  it("Anonymous (no cookie) is denied with 401", async () => {
    const res = await ctx2.app.inject({
      method: "GET",
      url: `/api/admin/recovery/incidents/${aggregateIncidentId}`,
    });
    expect(res.statusCode).toBe(401);
  });

  it("missing incident returns 404 (resolver fail-closed, anti-enumeration)", async () => {
    const res = await ctx2.app.inject({
      method: "GET",
      url: `/api/admin/recovery/incidents/${randomUUID()}`,
      cookies: { "auth-token": adminToken2 },
    });
    expect(res.statusCode).toBe(404);
  });

  it("attemptSummaries carry the EFFECTIVE deadline = min(exam.closeAt, attempt.deadlineAt)", async () => {
    // Build an exam whose closeAt is EARLIER than the attempt deadlineAt — the
    // effective deadline MUST be the exam closeAt, not the raw attempt
    // deadlineAt. This is the canonical authority (contract §6.2 / §6.3): the
    // frontend MUST NOT derive it.
    const now = new Date();
    const courseId = randomUUID();
    const examId = randomUUID();
    const attemptId = randomUUID();
    const enrollmentId = randomUUID();
    const candidateUserId = randomUUID();
    const candidateProfileId = randomUUID();
    const incidentId = randomUUID();
    const examCloseAt = new Date(now.getTime() + 1_800_000); // +30min
    const attemptDeadlineAt = new Date(now.getTime() + 7_200_000); // +2h

    // A dedicated candidate user — the shared ctx2.candidate fixture already
    // has a candidate profile in this org (unique per user).
    await ctx2.db.insert(schema.users).values({
      id: candidateUserId,
      organizationId: ctx2.org.id,
      username: `edcand-${uniquePrefix()}`,
      passwordHash: "hash",
      name: "Effective Deadline Candidate",
      role: "Candidate",
      isActive: true,
      createdAt: now,
      updatedAt: now,
    });
    await insertRecoveryCourse(
      ctx2.db,
      ctx2.org.id,
      "Effective Deadline Course",
      "EDC",
      now,
      courseId,
    );
    await insertRecoveryExam(
      ctx2.db,
      ctx2.org.id,
      courseId,
      "Effective Deadline Exam",
      now,
      { id: examId, closeAt: examCloseAt },
    );
    await insertRecoveryCandidateProfile(
      ctx2.db,
      ctx2.org.id,
      candidateProfileId,
      candidateUserId,
      now,
    );
    await insertRecoveryEnrollment(
      ctx2.db,
      ctx2.org.id,
      enrollmentId,
      examId,
      candidateProfileId,
      now,
    );
    await insertRecoveryAttempt(
      ctx2.db,
      ctx2.org.id,
      examId,
      enrollmentId,
      candidateProfileId,
      now,
      { id: attemptId, deadlineAt: attemptDeadlineAt, score: 91 },
    );
    await ctx2.db.insert(schema.examIncidents).values({
      id: incidentId,
      organizationId: ctx2.org.id,
      examId,
      attemptId,
      candidateId: candidateProfileId,
      type: "network_interruption",
      severity: "major",
      status: "open",
      occurredAt: null,
      description: "effective deadline boundary incident",
      resolutionSummary: null,
      resolvedAt: null,
      resolvedBy: null,
      reportedBy: ctx2.admin.id,
      version: 1,
      createdAt: now,
      updatedAt: now,
    });

    const res = await ctx2.app.inject({
      method: "GET",
      url: `/api/admin/recovery/incidents/${incidentId}`,
      cookies: { "auth-token": adminToken2 },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    const attemptSummary = body.attemptSummaries.find(
      (a: { id: string }) => a.id === attemptId,
    );
    expect(attemptSummary).toBeDefined();
    // Task 7a additive field: the graded attempt's score is projected.
    expect(attemptSummary.score).toBe(91);
    // exam.closeAt (+30min) is earlier than attempt.deadlineAt (+2h) →
    // effectiveDeadlineAt MUST equal examCloseAt, not attemptDeadlineAt.
    expect(attemptSummary.effectiveDeadlineAt).toBe(examCloseAt.toISOString());
  });

  it("broken parent chain fails closed with 503 AUTHZ_UNAVAILABLE", async () => {
    // An incident in the Admin's org whose examId references an exam that
    // exists but belongs to ANOTHER org — the resolver already validated the
    // incident exists in-org, but the aggregate's org-scoped exam lookup cannot
    // resolve the parent. Fail closed (503), never a bare 500.
    const now = new Date();
    const foreignOrgId = randomUUID();
    const foreignCourseId = randomUUID();
    const foreignExamId = randomUUID();
    const brokenIncidentId = randomUUID();
    await ctx2.db.insert(schema.organizations).values({
      id: foreignOrgId,
      name: "Agg Broken Org",
      displayName: "Agg Broken Org",
      slug: `abbo-${foreignOrgId}`,
      createdAt: now,
      updatedAt: now,
    });
    await insertRecoveryCourse(
      ctx2.db,
      foreignOrgId,
      "Agg Broken Course",
      "ABC",
      now,
      foreignCourseId,
    );
    await insertRecoveryExam(
      ctx2.db,
      foreignOrgId,
      foreignCourseId,
      "Agg Broken Foreign Exam",
      now,
      { id: foreignExamId },
    );
    await ctx2.db.insert(schema.examIncidents).values({
      id: brokenIncidentId,
      organizationId: ctx2.org.id,
      examId: foreignExamId,
      attemptId: null,
      candidateId: null,
      type: "other",
      severity: "info",
      status: "open",
      occurredAt: null,
      description: "agg-broken-parent",
      resolutionSummary: null,
      resolvedAt: null,
      resolvedBy: null,
      reportedBy: ctx2.admin.id,
      version: 1,
      createdAt: now,
      updatedAt: now,
    });
    try {
      const res = await ctx2.app.inject({
        method: "GET",
        url: `/api/admin/recovery/incidents/${brokenIncidentId}`,
        cookies: { "auth-token": adminToken2 },
      });
      expect(res.statusCode).toBe(503);
      expect(res.json().error.code).toBe("AUTHZ_UNAVAILABLE");
    } finally {
      await ctx2.db
        .delete(schema.examIncidents)
        .where(
          and(
            eq(schema.examIncidents.organizationId, ctx2.org.id),
            eq(schema.examIncidents.id, brokenIncidentId),
          ),
        );
    }
  });

  it("exam-wide incident + action link only (no membership) returns 200", async () => {
    // ADR-014 §7 — anchor, membership, operator action links,
    // and interruption evidence links are INDEPENDENT durable relationships.
    // The canonical time-grant path creates adjustment + action link
    // atomically WITHOUT a membership row; the aggregate MUST still read.
    const now = new Date();
    const incidentId = randomUUID();
    await ctx2.db.insert(schema.examIncidents).values({
      id: incidentId,
      organizationId: ctx2.org.id,
      examId: aggregateExamId,
      attemptId: null,
      candidateId: null,
      type: "system_outage",
      severity: "major",
      status: "open",
      occurredAt: null,
      description: "agg-action-link-only",
      resolutionSummary: null,
      resolvedAt: null,
      resolvedBy: null,
      reportedBy: ctx2.admin.id,
      version: 1,
      createdAt: now,
      updatedAt: now,
    });
    // ADR-014 §7: for force_submit, actionId IS the force-submitted attemptId.
    await ctx2.db.insert(schema.examIncidentActions).values({
      id: randomUUID(),
      organizationId: ctx2.org.id,
      incidentId,
      actionType: "force_submit",
      actionId: aggregateAttemptId,
      attemptId: aggregateAttemptId,
      actorId: ctx2.admin.id,
      linkedAt: now,
      operationId: randomUUID(),
    });

    const res = await ctx2.app.inject({
      method: "GET",
      url: `/api/admin/recovery/incidents/${incidentId}`,
      cookies: { "auth-token": adminToken2 },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.actions.length).toBe(1);
    expect(body.actions[0].attemptId).toBe(aggregateAttemptId);
    // Wire decision: attemptSummaries = anchor ∪ membership ONLY — the
    // link-referenced attempt is validated but not summarized.
    expect(body.attemptSummaries).toEqual([]);
    // Exam-wide (unanchored) incident keeps `link_attempt` for an Admin.
    expect(body.allowedActions).toContain("link_attempt");
  });

  it("exam-wide incident + interruption link only (no membership) returns 200", async () => {
    // Same independence proof via an interruption evidence
    // link — no membership row exists, the read MUST still succeed.
    const now = new Date();
    const incidentId = randomUUID();
    const interruptionId = randomUUID();
    await ctx2.db.insert(schema.examIncidents).values({
      id: incidentId,
      organizationId: ctx2.org.id,
      examId: aggregateExamId,
      attemptId: null,
      candidateId: null,
      type: "system_outage",
      severity: "major",
      status: "open",
      occurredAt: null,
      description: "agg-interruption-link-only",
      resolutionSummary: null,
      resolvedAt: null,
      resolvedBy: null,
      reportedBy: ctx2.admin.id,
      version: 1,
      createdAt: now,
      updatedAt: now,
    });
    await ctx2.db.insert(schema.attemptInterruptions).values({
      id: interruptionId,
      organizationId: ctx2.org.id,
      attemptId: aggregateAttemptId,
      createdAt: now,
    });
    await ctx2.db.insert(schema.examIncidentInterruptionLinks).values({
      id: randomUUID(),
      organizationId: ctx2.org.id,
      incidentId,
      attemptId: aggregateAttemptId,
      interruptionId,
      linkedBy: ctx2.admin.id,
      linkedAt: now,
      operationId: randomUUID(),
    });

    const res = await ctx2.app.inject({
      method: "GET",
      url: `/api/admin/recovery/incidents/${incidentId}`,
      cookies: { "auth-token": adminToken2 },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.interruptionLinks.length).toBe(1);
    expect(body.interruptionLinks[0].attemptId).toBe(aggregateAttemptId);
    expect(body.attemptSummaries).toEqual([]);
  });

  it("anchor + membership conflict fails closed with 503 AUTHZ_UNAVAILABLE", async () => {
    // ADR-014 §2 makes anchor and membership mutually
    // exclusive. A historical row carrying BOTH is tenant-data corruption;
    // the aggregate must fail closed (503), never project the forbidden graph.
    const now = new Date();
    const incidentId = randomUUID();
    await ctx2.db.insert(schema.examIncidents).values({
      id: incidentId,
      organizationId: ctx2.org.id,
      examId: aggregateExamId,
      attemptId: aggregateAttemptId,
      candidateId: aggregateCandidateProfileId,
      type: "device_failure",
      severity: "info",
      status: "open",
      occurredAt: null,
      description: "agg-anchor-membership-conflict",
      resolutionSummary: null,
      resolvedAt: null,
      resolvedBy: null,
      reportedBy: ctx2.admin.id,
      version: 1,
      createdAt: now,
      updatedAt: now,
    });
    await ctx2.db.insert(schema.examIncidentAttempts).values({
      id: randomUUID(),
      organizationId: ctx2.org.id,
      incidentId,
      attemptId: aggregateAttemptId,
      relationshipType: "affected",
      linkedBy: ctx2.admin.id,
      operationId: randomUUID(),
      linkedAt: now,
    });
    try {
      const res = await ctx2.app.inject({
        method: "GET",
        url: `/api/admin/recovery/incidents/${incidentId}`,
        cookies: { "auth-token": adminToken2 },
      });
      expect(res.statusCode).toBe(503);
      expect(res.json().error.code).toBe("AUTHZ_UNAVAILABLE");
    } finally {
      await ctx2.db
        .delete(schema.examIncidentAttempts)
        .where(eq(schema.examIncidentAttempts.incidentId, incidentId));
      await ctx2.db
        .delete(schema.examIncidents)
        .where(
          and(
            eq(schema.examIncidents.organizationId, ctx2.org.id),
            eq(schema.examIncidents.id, incidentId),
          ),
        );
    }
  });

  it("aggregate detail projects only the linked time_grant adjustment (unrelated grants on the same attempt are excluded)", async () => {
    // INVARIANT: timeAdjustmentSummaries is action-identity-driven. Two grants
    // exist on aggregateAttemptId; only G1 is linked via a time_grant action.
    // G2 (same attempt, not linked) must NOT appear in the projection.
    const now = new Date();
    const beforeDeadline = new Date(now.getTime() + 3_600_000);
    const afterDeadline = new Date(now.getTime() + 7_200_000);
    const g1 = randomUUID();
    const g2 = randomUUID();
    for (const gid of [g1, g2]) {
      await ctx2.db.insert(schema.attemptTimeAdjustments).values({
        id: gid,
        operationId: randomUUID(),
        organizationId: ctx2.org.id,
        attemptId: aggregateAttemptId,
        interruptionId: null,
        incidentId: null,
        policy: "operator_incident",
        source: "operator",
        beforeDeadline,
        afterDeadline,
        addedSeconds: 3600,
        reasonCode: "network",
        reasonText: "round4-http",
        actorId: ctx2.admin.id,
        createdAt: now,
      });
    }
    const incidentId = randomUUID();
    await ctx2.db.insert(schema.examIncidents).values({
      id: incidentId,
      organizationId: ctx2.org.id,
      examId: aggregateExamId,
      attemptId: null,
      candidateId: null,
      type: "system_outage",
      severity: "major",
      status: "open",
      occurredAt: null,
      description: "agg-http-time-grant-linked-only",
      resolutionSummary: null,
      resolvedAt: null,
      resolvedBy: null,
      reportedBy: ctx2.admin.id,
      version: 1,
      createdAt: now,
      updatedAt: now,
    });
    await ctx2.db.insert(schema.examIncidentActions).values({
      id: randomUUID(),
      organizationId: ctx2.org.id,
      incidentId,
      actionType: "time_grant",
      actionId: g1,
      attemptId: aggregateAttemptId,
      actorId: ctx2.admin.id,
      linkedAt: now,
      operationId: randomUUID(),
    });
    try {
      const res = await ctx2.app.inject({
        method: "GET",
        url: `/api/admin/recovery/incidents/${incidentId}`,
        cookies: { "auth-token": adminToken2 },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      // Only G1 projected; G2 excluded.
      expect(body.timeAdjustmentSummaries).toHaveLength(1);
      expect(body.timeAdjustmentSummaries[0].id).toBe(g1);
      expect(body.timeAdjustmentSummaries[0].attemptId).toBe(
        aggregateAttemptId,
      );
    } finally {
      await ctx2.db
        .delete(schema.examIncidentActions)
        .where(eq(schema.examIncidentActions.incidentId, incidentId));
      await ctx2.db
        .delete(schema.attemptTimeAdjustments)
        .where(inArray(schema.attemptTimeAdjustments.id, [g1, g2]));
      await ctx2.db
        .delete(schema.examIncidents)
        .where(
          and(
            eq(schema.examIncidents.organizationId, ctx2.org.id),
            eq(schema.examIncidents.id, incidentId),
          ),
        );
    }
  });

  it("aggregate detail maps a broken time_grant referent to HTTP 503 AUTHZ_UNAVAILABLE", async () => {
    // A time_grant action whose actionId does not resolve to an
    // adjustment is tenant-graph corruption. The public error mapping is
    // 503 AUTHZ_UNAVAILABLE (no internal sentinel leaked).
    const now = new Date();
    const incidentId = randomUUID();
    await ctx2.db.insert(schema.examIncidents).values({
      id: incidentId,
      organizationId: ctx2.org.id,
      examId: aggregateExamId,
      attemptId: null,
      candidateId: null,
      type: "system_outage",
      severity: "major",
      status: "open",
      occurredAt: null,
      description: "agg-http-time-grant-referent-broken",
      resolutionSummary: null,
      resolvedAt: null,
      resolvedBy: null,
      reportedBy: ctx2.admin.id,
      version: 1,
      createdAt: now,
      updatedAt: now,
    });
    // actionId references an adjustment that does not exist (no FK enforces it).
    await ctx2.db.insert(schema.examIncidentActions).values({
      id: randomUUID(),
      organizationId: ctx2.org.id,
      incidentId,
      actionType: "time_grant",
      actionId: randomUUID(),
      attemptId: aggregateAttemptId,
      actorId: ctx2.admin.id,
      linkedAt: now,
      operationId: randomUUID(),
    });
    try {
      const res = await ctx2.app.inject({
        method: "GET",
        url: `/api/admin/recovery/incidents/${incidentId}`,
        cookies: { "auth-token": adminToken2 },
      });
      expect(res.statusCode).toBe(503);
      expect(res.json().error.code).toBe("AUTHZ_UNAVAILABLE");
    } finally {
      await ctx2.db
        .delete(schema.examIncidentActions)
        .where(eq(schema.examIncidentActions.incidentId, incidentId));
      await ctx2.db
        .delete(schema.examIncidents)
        .where(
          and(
            eq(schema.examIncidents.organizationId, ctx2.org.id),
            eq(schema.examIncidents.id, incidentId),
          ),
        );
    }
  });
});

// ── Recovery Attempt Operations Context (contract §6.4) ──

describe("Admin Recovery attempt operations — GET /admin/recovery/attempts/:attemptId", () => {
  let ctx3: Awaited<ReturnType<typeof buildTestApp>>;
  let adminToken3: string;
  let candidateToken3: string;
  let cleanupOrgId3: string | null = null;
  let proctor3Token: string;
  let proctor3UserId: string;
  let attemptId3: string;
  let examId3: string;
  let enrollmentId3: string;
  let candidateProfileId3: string;
  let relatedIncidentId: string;
  let episodeId: string;
  let adjustmentId: string;

  beforeAll(async () => {
    ctx3 = await buildTestApp(plugin);
    cleanupOrgId3 = ctx3.org.id;
    adminToken3 = ctx3.adminToken;
    candidateToken3 = ctx3.candidateToken;

    // Build an exam + attempt + candidate for the operations context, with a
    // full interruption episode, a time adjustment, an audit log, and a
    // related incident so the projection is exercised end-to-end.
    const now = new Date();
    const courseId = randomUUID();
    examId3 = randomUUID();
    attemptId3 = randomUUID();
    enrollmentId3 = randomUUID();
    candidateProfileId3 = randomUUID();
    relatedIncidentId = randomUUID();
    episodeId = randomUUID();
    adjustmentId = randomUUID();

    await insertRecoveryCourse(
      ctx3.db,
      ctx3.org.id,
      "Attempt Ops Course",
      "AOC",
      now,
      courseId,
    );
    await insertRecoveryExam(
      ctx3.db,
      ctx3.org.id,
      courseId,
      "Attempt Ops Exam",
      now,
      { id: examId3 },
    );
    await insertRecoveryCandidateProfile(
      ctx3.db,
      ctx3.org.id,
      candidateProfileId3,
      ctx3.candidate.id,
      now,
    );
    await insertRecoveryEnrollment(
      ctx3.db,
      ctx3.org.id,
      enrollmentId3,
      examId3,
      candidateProfileId3,
      now,
    );
    await insertRecoveryAttempt(
      ctx3.db,
      ctx3.org.id,
      examId3,
      enrollmentId3,
      candidateProfileId3,
      now,
      { id: attemptId3 },
    );
    // One interruption episode with a detected event (the events table has no
    // event_sequence; occurredAt is the chronological key).
    await ctx3.db.insert(schema.attemptInterruptions).values({
      id: episodeId,
      organizationId: ctx3.org.id,
      attemptId: attemptId3,
      createdAt: now,
    });
    await ctx3.db.insert(schema.attemptInterruptionEvents).values({
      id: randomUUID(),
      organizationId: ctx3.org.id,
      attemptId: attemptId3,
      interruptionId: episodeId,
      eventType: "detected",
      occurredAt: now,
      observedLastActivityAt: now,
      detectionSource: "heartbeat_timeout",
      timeoutSeconds: 60,
      policy: "bounded_grace",
      reasonCode: "heartbeat_timeout",
    });
    // One operator time adjustment on the attempt (full per-Attempt ledger).
    await ctx3.db.insert(schema.attemptTimeAdjustments).values({
      id: adjustmentId,
      operationId: randomUUID(),
      organizationId: ctx3.org.id,
      attemptId: attemptId3,
      interruptionId: null,
      incidentId: relatedIncidentId,
      policy: "operator_incident",
      source: "operator",
      beforeDeadline: new Date(now.getTime() + 3_600_000),
      afterDeadline: new Date(now.getTime() + 7_200_000),
      addedSeconds: 3600,
      reasonCode: "network",
      reasonText: "a3-route-http",
      actorId: ctx3.admin.id,
      createdAt: now,
    });
    // Related incident via an attempt membership row.
    await ctx3.db.insert(schema.examIncidents).values({
      id: relatedIncidentId,
      organizationId: ctx3.org.id,
      examId: examId3,
      attemptId: null,
      candidateId: null,
      type: "network_interruption",
      severity: "major",
      status: "open",
      occurredAt: null,
      description: "attempt ops related incident",
      resolutionSummary: null,
      resolvedAt: null,
      resolvedBy: null,
      reportedBy: ctx3.admin.id,
      version: 1,
      createdAt: now,
      updatedAt: now,
    });
    await ctx3.db.insert(schema.examIncidentAttempts).values({
      id: randomUUID(),
      organizationId: ctx3.org.id,
      incidentId: relatedIncidentId,
      attemptId: attemptId3,
      relationshipType: "affected",
      linkedAt: now,
      linkedBy: ctx3.admin.id,
      operationId: randomUUID(),
    });
    // One audit entry on the attempt target → the timeline.
    await ctx3.db.insert(schema.auditLogs).values({
      id: randomUUID(),
      organizationId: ctx3.org.id,
      actorId: ctx3.admin.id,
      action: "attempt.disrupted",
      targetType: "attempt",
      targetId: attemptId3,
      metadata: { reasonCode: "heartbeat_timeout" },
      ipAddress: null,
      userAgent: null,
      createdAt: now,
    });

    // Proctor with active assignment — must STILL be denied.
    const proctor = await createAssignedUserForTest(
      ctx3.db,
      ctx3.org.id,
      "Proctor",
      `a3proctor-${uniquePrefix()}`,
      { isPrimary: true, isActive: true },
    );
    proctor3UserId = proctor.user.id;
    proctor3Token = proctor.token;
    await ctx3.db.insert(schema.examProctorAssignments).values({
      id: randomUUID(),
      organizationId: ctx3.org.id,
      examId: examId3,
      proctorUserId: proctor3UserId,
      status: "active",
      assignedBy: ctx3.admin.id,
      assignedAt: now,
      revokedBy: null,
      revokedAt: null,
      createdAt: now,
      updatedAt: now,
    });
  });

  afterAll(async () => {
    if (cleanupOrgId3) {
      await cleanupOrganizationTestData(ctx3.db, cleanupOrgId3);
    }
    await ctx3.cleanup();
  });

  it("Admin reads the operations context — returns frozen projection", async () => {
    const res = await ctx3.app.inject({
      method: "GET",
      url: `/api/admin/recovery/attempts/${attemptId3}`,
      cookies: { "auth-token": adminToken3 },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.attempt).toEqual({
      id: attemptId3,
      examId: examId3,
      candidateId: candidateProfileId3,
      attemptNo: 1,
      status: "in_progress",
      startedAt: expect.any(String),
      deadlineAt: expect.any(String),
      effectiveDeadlineAt: expect.any(String),
      submittedAt: null,
      gradedAt: null,
      lastActivityAt: expect.any(String),
      misconduct: false,
    });
    expect(body.examSummary).toEqual({
      id: examId3,
      title: "Attempt Ops Exam",
      status: "open",
      closeAt: expect.any(String),
    });
    expect(body.candidateSummary.id).toBe(candidateProfileId3);
    expect(body.candidateSummary.displayName).toEqual(expect.any(String));
    // Episode + chronological events.
    expect(body.interruptionEpisodes).toHaveLength(1);
    expect(body.interruptionEpisodes[0].interruption.id).toBe(episodeId);
    expect(body.interruptionEpisodes[0].events).toHaveLength(1);
    expect(body.interruptionEpisodes[0].events[0].eventType).toBe("detected");
    expect(body.interruptionEpisodes[0].events[0].detectionSource).toBe(
      "heartbeat_timeout",
    );
    // Full per-Attempt ledger (operator adjustment projected).
    expect(body.timeAdjustments).toHaveLength(1);
    expect(body.timeAdjustments[0].id).toBe(adjustmentId);
    expect(body.timeAdjustments[0].source).toBe("operator");
    expect(body.timeAdjustments[0].addedSeconds).toBe(3600);
    expect(body.timeAdjustments[0].beforeDeadline).toEqual(expect.any(String));
    expect(body.timeAdjustments[0].afterDeadline).toEqual(expect.any(String));
    // Timeline carries the audit entry.
    expect(body.timeline).toHaveLength(1);
    expect(body.timeline[0].action).toBe("attempt.disrupted");
    expect(body.timeline[0].targetId).toBe(attemptId3);
    expect(body.timeline[0].actorName).toEqual(expect.any(String));
    // Related incident navigation stub (wire carries no linkedAt).
    expect(body.relatedIncidents).toEqual([
      {
        id: relatedIncidentId,
        status: "open",
        severity: "major",
        title: "attempt ops related incident",
      },
    ]);
    // in_progress Admin → all three status candidates pass the capability
    // intersection (Admin preset holds time.grant / force_submit / misconduct.mark).
    expect(body.allowedActions).toEqual([
      "time_grant",
      "force_submit",
      "misconduct_mark",
    ]);
    expect(body.snapshotAt).toEqual(expect.any(String));
  });

  it("Proctor with incident.view + active assignment is STILL denied", async () => {
    const res = await ctx3.app.inject({
      method: "GET",
      url: `/api/admin/recovery/attempts/${attemptId3}`,
      cookies: { "auth-token": proctor3Token },
    });
    expect(res.statusCode).toBe(403);
  });

  it("Candidate is denied", async () => {
    const res = await ctx3.app.inject({
      method: "GET",
      url: `/api/admin/recovery/attempts/${attemptId3}`,
      cookies: { "auth-token": candidateToken3 },
    });
    expect(res.statusCode).toBe(403);
  });

  it("Anonymous (no cookie) is denied with 401", async () => {
    const res = await ctx3.app.inject({
      method: "GET",
      url: `/api/admin/recovery/attempts/${attemptId3}`,
    });
    expect(res.statusCode).toBe(401);
  });

  it("missing attempt returns 404 (anti-enumeration)", async () => {
    const res = await ctx3.app.inject({
      method: "GET",
      url: `/api/admin/recovery/attempts/${randomUUID()}`,
      cookies: { "auth-token": adminToken3 },
    });
    expect(res.statusCode).toBe(404);
  });

  it("non-UUID attemptId is rejected with 400 VALIDATION_ERROR", async () => {
    const res = await ctx3.app.inject({
      method: "GET",
      url: "/api/admin/recovery/attempts/not-a-uuid",
      cookies: { "auth-token": adminToken3 },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("VALIDATION_ERROR");
  });

  it("allowedActions shrinks with attempt status (submitted, voided)", async () => {
    // submitted → force_submit (recovery) + misconduct_mark; no time_grant.
    // voided → misconduct_mark only (statusActionCandidates ceiling).
    const now = new Date();
    const attempts: Array<{ id: string; enrollmentId: string }> = [];
    for (const status of ["submitted", "voided"] as const) {
      const candidateUserId = randomUUID();
      const candidateProfileId = randomUUID();
      const enrollmentId = randomUUID();
      const attemptId = randomUUID();
      attempts.push({ id: attemptId, enrollmentId });
      await ctx3.db.insert(schema.users).values({
        id: candidateUserId,
        organizationId: ctx3.org.id,
        username: `a3stat-${status}-${uniquePrefix()}`,
        passwordHash: "hash",
        name: `A3 ${status} candidate`,
        role: "Candidate",
        isActive: true,
        createdAt: now,
        updatedAt: now,
      });
      await insertRecoveryCandidateProfile(
        ctx3.db,
        ctx3.org.id,
        candidateProfileId,
        candidateUserId,
        now,
      );
      await insertRecoveryEnrollment(
        ctx3.db,
        ctx3.org.id,
        enrollmentId,
        examId3,
        candidateProfileId,
        now,
      );
      await insertRecoveryAttempt(
        ctx3.db,
        ctx3.org.id,
        examId3,
        enrollmentId,
        candidateProfileId,
        now,
        { id: attemptId, status: status },
      );
    }
    try {
      const submitted = await ctx3.app.inject({
        method: "GET",
        url: `/api/admin/recovery/attempts/${attempts[0]!.id}`,
        cookies: { "auth-token": adminToken3 },
      });
      expect(submitted.statusCode).toBe(200);
      expect(submitted.json().attempt.status).toBe("submitted");
      expect(submitted.json().allowedActions).toEqual([
        "force_submit",
        "misconduct_mark",
      ]);
      const voided = await ctx3.app.inject({
        method: "GET",
        url: `/api/admin/recovery/attempts/${attempts[1]!.id}`,
        cookies: { "auth-token": adminToken3 },
      });
      expect(voided.statusCode).toBe(200);
      expect(voided.json().attempt.status).toBe("voided");
      expect(voided.json().allowedActions).toEqual(["misconduct_mark"]);
    } finally {
      for (const { id, enrollmentId } of attempts) {
        await ctx3.db
          .delete(schema.examAttempts)
          .where(
            and(
              eq(schema.examAttempts.organizationId, ctx3.org.id),
              eq(schema.examAttempts.id, id),
            ),
          );
        await ctx3.db
          .delete(schema.examEnrollments)
          .where(
            and(
              eq(schema.examEnrollments.organizationId, ctx3.org.id),
              eq(schema.examEnrollments.id, enrollmentId),
            ),
          );
      }
    }
  });

  it("effectiveDeadlineAt = min(exam.closeAt, attempt.deadlineAt) computed by the route", async () => {
    // exam.closeAt (+30min) is earlier than attempt.deadlineAt (+2h) → the
    // wire effectiveDeadlineAt MUST equal examCloseAt (canonical authority,
    // contract §6.4 — the frontend never derives it).
    const now = new Date();
    const courseId = randomUUID();
    const examId = randomUUID();
    const enrollmentId = randomUUID();
    const candidateUserId = randomUUID();
    const candidateProfileId = randomUUID();
    const attemptId = randomUUID();
    const examCloseAt = new Date(now.getTime() + 1_800_000);
    const attemptDeadlineAt = new Date(now.getTime() + 7_200_000);
    await ctx3.db.insert(schema.users).values({
      id: candidateUserId,
      organizationId: ctx3.org.id,
      username: `a3deadline-${uniquePrefix()}`,
      passwordHash: "hash",
      name: "A3 Deadline Candidate",
      role: "Candidate",
      isActive: true,
      createdAt: now,
      updatedAt: now,
    });
    await insertRecoveryCourse(
      ctx3.db,
      ctx3.org.id,
      "A3 Deadline Course",
      "A3D",
      now,
      courseId,
    );
    await insertRecoveryExam(
      ctx3.db,
      ctx3.org.id,
      courseId,
      "A3 Deadline Exam",
      now,
      { id: examId, closeAt: examCloseAt },
    );
    await insertRecoveryCandidateProfile(
      ctx3.db,
      ctx3.org.id,
      candidateProfileId,
      candidateUserId,
      now,
    );
    await insertRecoveryEnrollment(
      ctx3.db,
      ctx3.org.id,
      enrollmentId,
      examId,
      candidateProfileId,
      now,
    );
    await insertRecoveryAttempt(
      ctx3.db,
      ctx3.org.id,
      examId,
      enrollmentId,
      candidateProfileId,
      now,
      { id: attemptId, deadlineAt: attemptDeadlineAt },
    );
    try {
      const res = await ctx3.app.inject({
        method: "GET",
        url: `/api/admin/recovery/attempts/${attemptId}`,
        cookies: { "auth-token": adminToken3 },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.attempt.effectiveDeadlineAt).toBe(examCloseAt.toISOString());
    } finally {
      await ctx3.db
        .delete(schema.examAttempts)
        .where(
          and(
            eq(schema.examAttempts.organizationId, ctx3.org.id),
            eq(schema.examAttempts.id, attemptId),
          ),
        );
      await ctx3.db
        .delete(schema.examEnrollments)
        .where(
          and(
            eq(schema.examEnrollments.organizationId, ctx3.org.id),
            eq(schema.examEnrollments.id, enrollmentId),
          ),
        );
    }
  });

  it("broken parent chain fails closed with 503 AUTHZ_UNAVAILABLE", async () => {
    // An attempt in the Admin's org whose examId references an exam that
    // exists but belongs to ANOTHER org — the org-scoped parent lookup cannot
    // resolve the chain. Fail closed (503), never a bare 500.
    const now = new Date();
    const foreignOrgId = randomUUID();
    const foreignCourseId = randomUUID();
    const foreignExamId = randomUUID();
    const enrollmentId = randomUUID();
    const attemptId = randomUUID();
    await ctx3.db.insert(schema.organizations).values({
      id: foreignOrgId,
      name: "A3 Broken Org",
      displayName: "A3 Broken Org",
      slug: `a3bo-${foreignOrgId}`,
      createdAt: now,
      updatedAt: now,
    });
    await insertRecoveryCourse(
      ctx3.db,
      foreignOrgId,
      "A3 Broken Course",
      "A3BC",
      now,
      foreignCourseId,
    );
    await insertRecoveryExam(
      ctx3.db,
      foreignOrgId,
      foreignCourseId,
      "A3 Broken Foreign Exam",
      now,
      { id: foreignExamId },
    );
    // The attempt row is in the Admin's org but points at the foreign exam —
    // the FK on exam_id is satisfied (the exam row exists); only the org-scoped
    // parent lookup fails.
    await insertRecoveryEnrollment(
      ctx3.db,
      ctx3.org.id,
      enrollmentId,
      foreignExamId,
      candidateProfileId3,
      now,
    );
    await insertRecoveryAttempt(
      ctx3.db,
      ctx3.org.id,
      foreignExamId,
      enrollmentId,
      candidateProfileId3,
      now,
      { id: attemptId },
    );
    try {
      const res = await ctx3.app.inject({
        method: "GET",
        url: `/api/admin/recovery/attempts/${attemptId}`,
        cookies: { "auth-token": adminToken3 },
      });
      expect(res.statusCode).toBe(503);
      expect(res.json().error.code).toBe("AUTHZ_UNAVAILABLE");
    } finally {
      await ctx3.db
        .delete(schema.examAttempts)
        .where(
          and(
            eq(schema.examAttempts.organizationId, ctx3.org.id),
            eq(schema.examAttempts.id, attemptId),
          ),
        );
      await ctx3.db
        .delete(schema.examEnrollments)
        .where(
          and(
            eq(schema.examEnrollments.organizationId, ctx3.org.id),
            eq(schema.examEnrollments.id, enrollmentId),
          ),
        );
    }
  });
});

// ── Recovery Exam Context (contract §6.5) ──

describe("Admin Recovery exam context — GET /admin/recovery/exams/:examId", () => {
  let ctx4: Awaited<ReturnType<typeof buildTestApp>>;
  let adminToken4: string;
  let candidateToken4: string;
  let cleanupOrgId4: string | null = null;
  let proctor4Token: string;
  let proctor4UserId: string;
  let examId4: string;

  beforeAll(async () => {
    ctx4 = await buildTestApp(plugin);
    cleanupOrgId4 = ctx4.org.id;
    adminToken4 = ctx4.adminToken;
    candidateToken4 = ctx4.candidateToken;

    // Exam + incidents + attempts + proctor for the exam recovery aggregate.
    const now = new Date();
    const courseId = randomUUID();
    examId4 = randomUUID();
    const enrollmentId = randomUUID();
    const candidateProfileId = randomUUID();

    await insertRecoveryCourse(
      ctx4.db,
      ctx4.org.id,
      "Exam Ctx Course",
      "ECC",
      now,
      courseId,
    );
    await insertRecoveryExam(
      ctx4.db,
      ctx4.org.id,
      courseId,
      "Exam Ctx Exam",
      now,
      { id: examId4 },
    );
    await insertRecoveryCandidateProfile(
      ctx4.db,
      ctx4.org.id,
      candidateProfileId,
      ctx4.candidate.id,
      now,
    );
    await insertRecoveryEnrollment(
      ctx4.db,
      ctx4.org.id,
      enrollmentId,
      examId4,
      candidateProfileId,
      now,
    );
    await insertRecoveryAttempt(
      ctx4.db,
      ctx4.org.id,
      examId4,
      enrollmentId,
      candidateProfileId,
      now,
    );
    // Two incidents (open/major + resolved/info).
    await ctx4.db.insert(schema.examIncidents).values([
      {
        id: randomUUID(),
        organizationId: ctx4.org.id,
        examId: examId4,
        attemptId: null,
        candidateId: null,
        type: "network_interruption",
        severity: "major",
        status: "open",
        occurredAt: null,
        description: "exam-ctx-open",
        resolutionSummary: null,
        resolvedAt: null,
        resolvedBy: null,
        reportedBy: ctx4.admin.id,
        version: 1,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: randomUUID(),
        organizationId: ctx4.org.id,
        examId: examId4,
        attemptId: null,
        candidateId: null,
        type: "operator_error",
        severity: "info",
        status: "resolved",
        occurredAt: null,
        description: "exam-ctx-resolved",
        resolutionSummary: "resolved",
        resolvedAt: now,
        resolvedBy: ctx4.admin.id,
        reportedBy: ctx4.admin.id,
        version: 2,
        createdAt: new Date(now.getTime() + 60_000),
        updatedAt: now,
      },
    ]);
    // Active proctor with assignment on this exam.
    const proctor = await createAssignedUserForTest(
      ctx4.db,
      ctx4.org.id,
      "Proctor",
      `examctxproctor-${uniquePrefix()}`,
      { isPrimary: true, isActive: true },
    );
    proctor4UserId = proctor.user.id;
    proctor4Token = proctor.token;
    await ctx4.db.insert(schema.examProctorAssignments).values({
      id: randomUUID(),
      organizationId: ctx4.org.id,
      examId: examId4,
      proctorUserId: proctor4UserId,
      status: "active",
      assignedBy: ctx4.admin.id,
      assignedAt: now,
      revokedBy: null,
      revokedAt: null,
      createdAt: now,
      updatedAt: now,
    });
  });

  afterAll(async () => {
    if (cleanupOrgId4) {
      await cleanupOrganizationTestData(ctx4.db, cleanupOrgId4);
    }
    await ctx4.cleanup();
  });

  it("Admin reads the exam recovery context — frozen projection", async () => {
    const res = await ctx4.app.inject({
      method: "GET",
      url: `/api/admin/recovery/exams/${examId4}`,
      cookies: { "auth-token": adminToken4 },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.examSummary).toEqual({
      id: examId4,
      title: "Exam Ctx Exam",
      status: "open",
      timingMode: "timed_window",
      closeAt: expect.any(String),
    });
    expect(body.incidentStats).toEqual({
      total: 2,
      byStatus: { open: 1, investigating: 0, resolved: 1, dismissed: 0 },
      bySeverity: { info: 1, minor: 0, major: 1, critical: 0 },
    });
    // Newest first — the resolved incident (+60s) leads.
    expect(body.recentIncidents.map((r: { type: string }) => r.type)).toEqual([
      "operator_error",
      "network_interruption",
    ]);
    expect(body.activeProctors).toEqual([
      { userId: proctor4UserId, displayName: expect.any(String) },
    ]);
    expect(body.attemptStatusDistribution).toEqual({ in_progress: 1 });
    expect(body.snapshotAt).toEqual(expect.any(String));
  });

  it("Proctor with incident.view + active assignment is STILL denied", async () => {
    const res = await ctx4.app.inject({
      method: "GET",
      url: `/api/admin/recovery/exams/${examId4}`,
      cookies: { "auth-token": proctor4Token },
    });
    expect(res.statusCode).toBe(403);
  });

  it("Candidate is denied", async () => {
    const res = await ctx4.app.inject({
      method: "GET",
      url: `/api/admin/recovery/exams/${examId4}`,
      cookies: { "auth-token": candidateToken4 },
    });
    expect(res.statusCode).toBe(403);
  });

  it("Anonymous (no cookie) is denied with 401", async () => {
    const res = await ctx4.app.inject({
      method: "GET",
      url: `/api/admin/recovery/exams/${examId4}`,
    });
    expect(res.statusCode).toBe(401);
  });

  it("missing exam returns 404 (anti-enumeration)", async () => {
    const res = await ctx4.app.inject({
      method: "GET",
      url: `/api/admin/recovery/exams/${randomUUID()}`,
      cookies: { "auth-token": adminToken4 },
    });
    expect(res.statusCode).toBe(404);
  });

  it("broken proctor→User resolution fails closed with 503 AUTHZ_UNAVAILABLE", async () => {
    // An active assignment whose proctor user lives in ANOTHER org — the FK is
    // satisfied, but the same-org User join cannot resolve it (corruption).
    const now = new Date();
    const foreignOrgId = randomUUID();
    const foreignUserId = randomUUID();
    await ctx4.db.insert(schema.organizations).values({
      id: foreignOrgId,
      name: "Exam Ctx Foreign Org",
      displayName: "Exam Ctx Foreign Org",
      slug: `ecfo-${foreignOrgId}`,
      createdAt: now,
      updatedAt: now,
    });
    await ctx4.db.insert(schema.users).values({
      id: foreignUserId,
      organizationId: foreignOrgId,
      username: `examctx-foreign-${uniquePrefix()}`,
      passwordHash: "hash",
      name: "Foreign Proctor",
      role: "Proctor",
      isActive: true,
      createdAt: now,
      updatedAt: now,
    });
    await ctx4.db.insert(schema.examProctorAssignments).values({
      id: randomUUID(),
      organizationId: ctx4.org.id,
      examId: examId4,
      proctorUserId: foreignUserId,
      status: "active",
      assignedBy: ctx4.admin.id,
      assignedAt: now,
      revokedBy: null,
      revokedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    try {
      const res = await ctx4.app.inject({
        method: "GET",
        url: `/api/admin/recovery/exams/${examId4}`,
        cookies: { "auth-token": adminToken4 },
      });
      expect(res.statusCode).toBe(503);
      expect(res.json().error.code).toBe("AUTHZ_UNAVAILABLE");
    } finally {
      await ctx4.db
        .delete(schema.examProctorAssignments)
        .where(
          and(
            eq(schema.examProctorAssignments.organizationId, ctx4.org.id),
            eq(schema.examProctorAssignments.examId, examId4),
            eq(schema.examProctorAssignments.proctorUserId, foreignUserId),
          ),
        );
      await ctx4.db
        .delete(schema.users)
        .where(
          and(
            eq(schema.users.organizationId, foreignOrgId),
            eq(schema.users.id, foreignUserId),
          ),
        );
      await ctx4.db
        .delete(schema.organizations)
        .where(eq(schema.organizations.id, foreignOrgId));
    }
  });
});
