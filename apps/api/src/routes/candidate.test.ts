import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { createCandidateFieldRepo } from "@exam/db/repository/candidateFieldRepo";
import { createImportJobLogRepo } from "@exam/db/repository/importJobLogRepo";
import { getErrorMessage } from "@exam/contracts";
import { hashPassword } from "@exam/auth/password";
import { signJWT } from "@exam/auth/session";
import { schema } from "@exam/db/schema/pg";
import { cleanupOrganizationTestData } from "@exam/db/testCleanup";
import { desc, eq, sql } from "drizzle-orm";
import candidateRoutes from "./candidate.js";
import { buildTestApp, createAssignedUserForTest } from "./testHelpers.js";
import { getRuntimeConfig } from "../config/runtimeConfig.js";

async function installCandidateCreateAuditFailure(
  db: Awaited<ReturnType<typeof buildTestApp>>["db"],
): Promise<() => Promise<void>> {
  const suffix = crypto.randomUUID().replaceAll("-", "");
  const functionName = `fail_candidate_create_audit_${suffix}`;
  const triggerName = `fail_candidate_create_audit_trigger_${suffix}`;
  await db.execute(
    sql.raw(`
      CREATE FUNCTION ${functionName}() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'injected candidate create audit failure';
      END;
      $$ LANGUAGE plpgsql
    `),
  );
  await db.execute(
    sql.raw(`
      CREATE TRIGGER ${triggerName}
      BEFORE INSERT ON audit_logs
      FOR EACH ROW
      WHEN (NEW.action = 'candidate.create')
      EXECUTE FUNCTION ${functionName}()
    `),
  );
  return async () => {
    await db.execute(
      sql.raw(`DROP TRIGGER IF EXISTS ${triggerName} ON audit_logs`),
    );
    await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${functionName}()`));
  };
}

async function installImportJobLogFailure(
  db: Awaited<ReturnType<typeof buildTestApp>>["db"],
): Promise<() => Promise<void>> {
  const suffix = crypto.randomUUID().replaceAll("-", "");
  const functionName = `fail_import_job_log_${suffix}`;
  const triggerName = `fail_import_job_log_trigger_${suffix}`;
  await db.execute(
    sql.raw(`
      CREATE FUNCTION ${functionName}() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'injected import job log failure';
      END;
      $$ LANGUAGE plpgsql
    `),
  );
  await db.execute(
    sql.raw(`
      CREATE TRIGGER ${triggerName}
      BEFORE INSERT ON import_job_logs
      FOR EACH ROW
      EXECUTE FUNCTION ${functionName}()
    `),
  );
  return async () => {
    await db.execute(
      sql.raw(`DROP TRIGGER IF EXISTS ${triggerName} ON import_job_logs`),
    );
    await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${functionName}()`));
  };
}

const ORG_USER_FK = "candidate_profiles_org_user_fk";

/**
 * The legacy broken-link fixture needs a foreign-org user link, which
 * migration 0054's composite FK makes unrepresentable. Drop it for the
 * fixture and restore it afterwards; `ensureOrgUserFk` also self-heals a
 * prior crashed run (it removes only rows that violate the constraint).
 */
async function dropOrgUserFk(
  db: Awaited<ReturnType<typeof buildTestApp>>["db"],
): Promise<void> {
  await db.execute(
    sql.raw(
      `ALTER TABLE "candidate_profiles" DROP CONSTRAINT IF EXISTS "${ORG_USER_FK}"`,
    ),
  );
}

async function ensureOrgUserFk(
  db: Awaited<ReturnType<typeof buildTestApp>>["db"],
): Promise<void> {
  await db.execute(
    sql.raw(`
      DELETE FROM "candidate_profiles" cp
      WHERE cp."user_id" IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM "users" u
          WHERE u."organization_id" = cp."organization_id"
            AND u."id" = cp."user_id"
        )
    `),
  );
  await db.execute(
    sql.raw(`
      DO $$ BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conname = '${ORG_USER_FK}'
            AND conrelid = 'candidate_profiles'::regclass
        ) THEN
          ALTER TABLE "candidate_profiles"
            ADD CONSTRAINT "${ORG_USER_FK}"
            FOREIGN KEY ("organization_id", "user_id")
            REFERENCES "users" ("organization_id", "id");
        END IF;
      END $$;
    `),
  );
}

describe("candidate routes", () => {
  let ctx: Awaited<ReturnType<typeof buildTestApp>>;
  let adminToken: string;
  let teacherToken: string;
  let organizationId: string;
  let identityFieldName: string;

  beforeAll(async () => {
    ctx = await buildTestApp(candidateRoutes);
    await ensureOrgUserFk(ctx.db);
    organizationId = crypto.randomUUID();
    const adminId = crypto.randomUUID();
    const now = new Date();
    await ctx.db.insert(schema.organizations).values({
      id: organizationId,
      name: "Candidate Test Organization",
      displayName: "Candidate Test Organization",
      slug: `candidate-test-${organizationId}`,
      createdAt: now,
      updatedAt: now,
    });
    await ctx.db.insert(schema.users).values({
      id: adminId,
      organizationId,
      username: `candidate-admin-${organizationId}`,
      passwordHash: await hashPassword("password123"),
      name: "Candidate Test Admin",
      role: "Admin",
      isActive: true,
      createdAt: now,
      updatedAt: now,
    });
    // Every login-capable test user needs a primary active
    // assignment, or the authority resolver returns no_active_assignments
    // and every authenticated request fail-closes with 401.
    await ctx.db.insert(schema.userRoleAssignments).values({
      id: crypto.randomUUID(),
      organizationId,
      userId: adminId,
      role: "Admin",
      isPrimary: true,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    });
    adminToken = signJWT(
      {
        actorId: adminId,
        role: "Admin",
        organizationId,
        authEpoch: 0,
      },
      getRuntimeConfig().authSecret.jwtSecret,
    );
    ({ token: teacherToken } = await createAssignedUserForTest(
      ctx.db,
      organizationId,
      "Teacher",
      "candidate-teacher",
    ));

    const fieldRepo = createCandidateFieldRepo(ctx.db);
    const repoCtx = {
      actorId: adminId,
      organizationId,
      targetOrganizationId: organizationId,
      role: "Admin" as const,
      permissions: [],
      sessionId: "test",
    };
    const created = await fieldRepo.create(repoCtx, {
      name: "employeeId",
      label: "身份编号",
      fieldType: "text",
      required: true,
      unique: true,
      sortOrder: 0,
    });
    identityFieldName = created.name;
  });

  afterAll(async () => {
    await ensureOrgUserFk(ctx.db);
    // Quiescence precondition (see testCleanup.ts): candidate routes emit
    // best-effort audit writes via `fastify.auditWrites`. A late insert that
    // commits between `deleteExamBusinessData` and the org-row delete causes an
    // `audit_logs_organization_id_organizations_id_fk` FK violation. Drain the
    // accepted audit work BEFORE deleting the org tree.
    await ctx.drainAuditWrites();
    await cleanupOrganizationTestData(ctx.db, organizationId);
    await ctx.cleanup();
  });

  it("GET /api/candidates returns 401 ErrorResponse without auth", async () => {
    const res = await ctx.app.inject({
      method: "GET",
      url: "/api/candidates",
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("AUTH_REQUIRED");
  });

  it("GET /api/candidates returns paginated list", async () => {
    const username = `listed-candidate-${Date.now()}`;
    const createRes = await ctx.app.inject({
      method: "POST",
      url: "/api/candidates",
      payload: {
        username,
        password: "password123",
        name: "Listed Candidate",
        fields: { [identityFieldName]: `listed-${Date.now()}` },
      },
      cookies: { "auth-token": adminToken },
    });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json();

    const res = await ctx.app.inject({
      method: "GET",
      url: "/api/candidates",
      cookies: { "auth-token": adminToken },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toHaveProperty("items");
    expect(body).toHaveProperty("total");
    expect(body).toHaveProperty("page", 1);
    expect(body).toHaveProperty("pageSize");
    expect(body.items).toBeInstanceOf(Array);
    expect(body.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: created.id,
          name: "Listed Candidate",
          username,
          isActive: true,
        }),
      ]),
    );
  });

  it("GET /api/candidates — org scope filters BEFORE pagination (foreign org never enters items or total)", async () => {
    const before = await ctx.app.inject({
      method: "GET",
      url: "/api/candidates",
      cookies: { "auth-token": adminToken },
    });
    expect(before.statusCode).toBe(200);
    const scopedTotal = before.json().total as number;
    expect(scopedTotal).toBeGreaterThan(0);

    // Foreign-org candidate row, inserted directly: the API has no cross-org
    // creation path, which is exactly the boundary this discriminator pins.
    const foreignOrgId = crypto.randomUUID();
    const now = new Date();
    await ctx.db.insert(schema.organizations).values({
      id: foreignOrgId,
      name: "R7 Foreign Org",
      displayName: "R7 Foreign Org",
      slug: `r7-foreign-${foreignOrgId}`,
      createdAt: now,
      updatedAt: now,
    });
    const foreignUserId = crypto.randomUUID();
    const foreignUsername = `r7-foreign-candidate-${foreignOrgId.slice(0, 8)}`;
    await ctx.db.insert(schema.users).values({
      id: foreignUserId,
      organizationId: foreignOrgId,
      username: foreignUsername,
      passwordHash: "unused",
      name: "R7 Foreign Candidate",
      role: "Candidate",
      isActive: true,
      createdAt: now,
      updatedAt: now,
    });
    await ctx.db.insert(schema.candidateProfiles).values({
      id: crypto.randomUUID(),
      organizationId: foreignOrgId,
      userId: foreignUserId,
      fields: {},
      createdAt: now,
      updatedAt: now,
    });

    // pageSize=1 returns exactly one in-scope row while the total still
    // reflects the FULL scoped set; the foreign row moves neither.
    const paged = await ctx.app.inject({
      method: "GET",
      url: "/api/candidates?page=1&pageSize=1",
      cookies: { "auth-token": adminToken },
    });
    expect(paged.statusCode).toBe(200);
    const pagedBody = paged.json();
    expect(pagedBody.items).toHaveLength(1);
    expect(pagedBody.total).toBe(scopedTotal);
    const usernames = (pagedBody.items as Array<{ username: string }>).map(
      (i) => i.username,
    );
    expect(usernames).not.toContain(foreignUsername);

    // Limit-less call agrees with the paged total (count is scope-first, not
    // page-first).
    const unpaged = await ctx.app.inject({
      method: "GET",
      url: "/api/candidates",
      cookies: { "auth-token": adminToken },
    });
    expect(unpaged.json().total).toBe(scopedTotal);

    await ctx.drainAuditWrites();
    await cleanupOrganizationTestData(ctx.db, foreignOrgId);
  });

  // #837: a candidate profile whose user link cannot be resolved through the
  // org-scoped user repo is tenant-graph corruption (cross-org user link —
  // candidate_profiles.user_id FK is satisfied, the org scope is not). The
  // routes must fail closed with AUTHZ_UNAVAILABLE, never render an
  // empty-name / fake-inactive identity or silently no-op the update.
  it("fails closed (503) when a candidate's user link is unresolvable", async () => {
    const now = new Date();
    const foreignOrgId = crypto.randomUUID();
    const foreignUserId = crypto.randomUUID();
    const brokenProfileId = crypto.randomUUID();
    await dropOrgUserFk(ctx.db);
    try {
      await ctx.db.insert(schema.organizations).values({
        id: foreignOrgId,
        name: "Broken Link Foreign Org",
        displayName: "Broken Link Foreign Org",
        slug: `broken-link-${foreignOrgId}`,
        createdAt: now,
        updatedAt: now,
      });
      await ctx.db.insert(schema.users).values({
        id: foreignUserId,
        organizationId: foreignOrgId,
        username: `broken-link-user-${foreignUserId}`,
        passwordHash: "hash",
        name: "Foreign User",
        role: "Candidate",
        isActive: true,
        createdAt: now,
        updatedAt: now,
      });
      await ctx.db.insert(schema.candidateProfiles).values({
        id: brokenProfileId,
        organizationId,
        userId: foreignUserId,
        fields: {},
        createdAt: now,
        updatedAt: now,
      });

      const listRes = await ctx.app.inject({
        method: "GET",
        url: "/api/candidates",
        cookies: { "auth-token": adminToken },
      });
      expect(listRes.statusCode).toBe(503);
      expect(listRes.json()).toMatchObject({
        error: { code: "AUTHZ_UNAVAILABLE", requestId: expect.any(String) },
      });

      const patchRes = await ctx.app.inject({
        method: "PATCH",
        url: `/api/candidates/${brokenProfileId}`,
        payload: { name: "Renamed" },
        cookies: { "auth-token": adminToken },
      });
      expect(patchRes.statusCode).toBe(503);
      expect(patchRes.json()).toMatchObject({
        error: { code: "AUTHZ_UNAVAILABLE" },
      });
    } finally {
      await ctx.db
        .delete(schema.candidateProfiles)
        .where(eq(schema.candidateProfiles.id, brokenProfileId));
      await ctx.db
        .delete(schema.users)
        .where(eq(schema.users.id, foreignUserId));
      await ctx.db
        .delete(schema.organizations)
        .where(eq(schema.organizations.id, foreignOrgId));
      await ensureOrgUserFk(ctx.db);
    }
  });

  it("allows Teacher to read the candidate list used by enrollment", async () => {
    const res = await ctx.app.inject({
      method: "GET",
      url: "/api/candidates",
      cookies: { "auth-token": teacherToken },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      items: expect.any(Array),
      total: expect.any(Number),
    });
  });

  it("PATCH /api/candidates/:id projects a roster snapshot and source short code for an unbound profile", async () => {
    const now = new Date();
    const courseId = crypto.randomUUID();
    await ctx.db.insert(schema.courses).values({
      id: courseId,
      organizationId,
      name: "Candidate Display Course",
      code: `CDC-${courseId.slice(0, 8)}`,
      description: "",
      createdAt: now,
      updatedAt: now,
    });
    const examId = crypto.randomUUID();
    await ctx.db.insert(schema.exams).values({
      id: examId,
      organizationId,
      title: "Candidate Display Exam",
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
        restrictIp: false,
        requireLockdown: false,
        showResultImmediately: true,
      },
      retakePolicy: "unlimited",
      scoreStrategy: "highest",
      maxAttempts: 1,
      createdAt: now,
      updatedAt: now,
    } as never);
    const rosterProfileId = crypto.randomUUID();
    await ctx.db.insert(schema.candidateProfiles).values({
      id: rosterProfileId,
      organizationId,
      userId: null,
      fields: {},
      source: "roster",
      createdAt: now,
      updatedAt: now,
    });
    await ctx.db.insert(schema.examRosterEntries).values({
      id: crypto.randomUUID(),
      organizationId,
      examId,
      registrationKey: `candidate-patch-${rosterProfileId}`,
      snapshot: { name: "档案冻结姓名" },
      candidateProfileId: rosterProfileId,
      status: "claimed",
      revokedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    const rosterRes = await ctx.app.inject({
      method: "PATCH",
      url: `/api/candidates/${rosterProfileId}`,
      payload: {},
      cookies: { "auth-token": adminToken },
    });
    expect(rosterRes.statusCode, rosterRes.body).toBe(200);
    expect(rosterRes.json()).toMatchObject({
      id: rosterProfileId,
      userId: null,
      name: "档案冻结姓名",
      username: `roster-${rosterProfileId.slice(0, 8)}`,
    });
    expect(rosterRes.json().name).not.toBe("-");
    expect(rosterRes.json().username).not.toBe("-");

    const provisionalProfileId = crypto.randomUUID();
    await ctx.db.insert(schema.candidateProfiles).values({
      id: provisionalProfileId,
      organizationId,
      userId: null,
      fields: {},
      source: "provisional",
      createdAt: now,
      updatedAt: now,
    });
    const provisionalRes = await ctx.app.inject({
      method: "PATCH",
      url: `/api/candidates/${provisionalProfileId}`,
      payload: {},
      cookies: { "auth-token": adminToken },
    });
    expect(provisionalRes.statusCode, provisionalRes.body).toBe(200);
    expect(provisionalRes.json()).toMatchObject({
      id: provisionalProfileId,
      userId: null,
      name: "临时考生",
      username: `provisional-${provisionalProfileId.slice(0, 8)}`,
    });

    // Two DIFFERENT frozen snapshots for the same profile resolve to the
    // explicit placeholder (ADR-031 D2.5 ambiguity rule) — never one
    // arbitrary row.
    const ambiguousProfileId = crypto.randomUUID();
    await ctx.db.insert(schema.candidateProfiles).values({
      id: ambiguousProfileId,
      organizationId,
      userId: null,
      fields: {},
      source: "roster",
      createdAt: now,
      updatedAt: now,
    });
    await ctx.db.insert(schema.examRosterEntries).values([
      {
        id: crypto.randomUUID(),
        organizationId,
        examId,
        registrationKey: `ambiguous-a-${ambiguousProfileId}`,
        snapshot: { name: "歧义快照甲" },
        candidateProfileId: ambiguousProfileId,
        status: "claimed",
        revokedAt: null,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: crypto.randomUUID(),
        organizationId,
        examId,
        registrationKey: `ambiguous-b-${ambiguousProfileId}`,
        snapshot: { name: "歧义快照乙" },
        candidateProfileId: ambiguousProfileId,
        status: "claimed",
        revokedAt: null,
        createdAt: now,
        updatedAt: now,
      },
    ]);
    const ambiguousRes = await ctx.app.inject({
      method: "PATCH",
      url: `/api/candidates/${ambiguousProfileId}`,
      payload: {},
      cookies: { "auth-token": adminToken },
    });
    expect(ambiguousRes.statusCode, ambiguousRes.body).toBe(200);
    expect(ambiguousRes.json()).toMatchObject({
      id: ambiguousProfileId,
      name: "名册考生",
      username: `roster-${ambiguousProfileId.slice(0, 8)}`,
    });
    expect(ambiguousRes.json().name).not.toBe("歧义快照甲");
    expect(ambiguousRes.json().name).not.toBe("歧义快照乙");
  });

  it("creates a candidate and updates its name through the HTTP routes", async () => {
    const identity = `E-${Date.now()}`;
    const res = await ctx.app.inject({
      method: "POST",
      url: "/api/candidates",
      payload: {
        username: `candidate-${Date.now()}`,
        password: "password123",
        name: "Test Candidate",
        fields: { [identityFieldName]: identity },
      },
      cookies: { "auth-token": adminToken },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.fields).toEqual({ [identityFieldName]: identity });
    expect(body).toHaveProperty("userId");

    const updateRes = await ctx.app.inject({
      method: "PATCH",
      url: `/api/candidates/${body.id}`,
      payload: { name: "Updated Candidate" },
      cookies: { "auth-token": adminToken },
    });
    expect(updateRes.statusCode).toBe(200);
    expect(updateRes.json()).toMatchObject({
      id: body.id,
      name: "Updated Candidate",
      fields: { [identityFieldName]: identity },
    });
  });

  it("POST /api/candidates returns field validation details", async () => {
    const res = await ctx.app.inject({
      method: "POST",
      url: "/api/candidates",
      payload: {
        username: `missing-field-${Date.now()}`,
        password: "password123",
        name: "Missing Field",
        fields: {},
      },
      cookies: { "auth-token": adminToken },
    });

    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body).toMatchObject({
      error: {
        code: "VALIDATION_ERROR",
        details: {
          fields: expect.arrayContaining([
            expect.objectContaining({
              field: `fields.${identityFieldName}`,
              code: "REQUIRED",
              // Machine params per message contract D0.4/D0.7 (C2): the
              // failing configured field's label is structural.
              params: { label: "身份编号" },
            }),
          ]),
        },
        requestId: expect.any(String),
      },
    });
    // T6: the compatibility message remains present and non-empty —
    // dual-emitted alongside the machine code, never removed.
    const requiredField = body.error.details.fields.find(
      (f: { code: string }) => f.code === "REQUIRED",
    );
    expect(requiredField.message.length).toBeGreaterThan(0);
  });

  it("POST /api/candidates returns a stable identity conflict", async () => {
    const identity = `duplicate-${Date.now()}`;
    const first = await ctx.app.inject({
      method: "POST",
      url: "/api/candidates",
      payload: {
        username: `candidate-first-${Date.now()}`,
        password: "password123",
        name: "First Candidate",
        fields: { [identityFieldName]: identity },
      },
      cookies: { "auth-token": adminToken },
    });
    expect(first.statusCode).toBe(201);

    const second = await ctx.app.inject({
      method: "POST",
      url: "/api/candidates",
      payload: {
        username: `candidate-second-${Date.now()}`,
        password: "password123",
        name: "Second Candidate",
        fields: { [identityFieldName]: identity },
      },
      cookies: { "auth-token": adminToken },
    });

    expect(second.statusCode).toBe(409);
    expect(second.json()).toMatchObject({
      error: {
        code: "CANDIDATE_IDENTITY_CONFLICT",
        requestId: expect.any(String),
      },
    });
  });

  it("POST /api/candidates identity probe never cross-matches JSON string vs number (targeted jsonb lookup)", async () => {
    // A profile row written outside the API can hold a JSON NUMBER under the
    // (text) identity field. The identity probe must keep the former
    // in-memory matcher's JS strict-equality semantics: a "42" string probe
    // never conflicts with a stored 42, while a stored "42" string does.
    const userId = crypto.randomUUID();
    const now = new Date();
    await ctx.db.insert(schema.users).values({
      id: userId,
      organizationId,
      username: `candidate-numseed-${crypto.randomUUID().slice(0, 8)}`,
      passwordHash: await hashPassword("password123"),
      name: "Numeric Seed",
      role: "Candidate",
      isActive: true,
      createdAt: now,
      updatedAt: now,
    });
    await ctx.db.insert(schema.candidateProfiles).values({
      id: crypto.randomUUID(),
      organizationId,
      userId,
      fields: { [identityFieldName]: 42 },
    });

    const stringProbe = await ctx.app.inject({
      method: "POST",
      url: "/api/candidates",
      payload: {
        username: `candidate-strprobe-${crypto.randomUUID().slice(0, 8)}`,
        password: "password123",
        name: "String Probe",
        fields: { [identityFieldName]: "42" },
      },
      cookies: { "auth-token": adminToken },
    });
    expect(stringProbe.statusCode).toBe(201);

    // The created "42" now conflicts on an equal string probe — the probe
    // still resolves genuine matches.
    const repeat = await ctx.app.inject({
      method: "POST",
      url: "/api/candidates",
      payload: {
        username: `candidate-strrepeat-${crypto.randomUUID().slice(0, 8)}`,
        password: "password123",
        name: "String Repeat",
        fields: { [identityFieldName]: "42" },
      },
      cookies: { "auth-token": adminToken },
    });
    expect(repeat.statusCode).toBe(409);
    expect(repeat.json()).toMatchObject({
      error: { code: "CANDIDATE_IDENTITY_CONFLICT" },
    });
  });

  it("PATCH /api/candidates/:id returns ErrorResponse v0 when missing", async () => {
    const res = await ctx.app.inject({
      method: "PATCH",
      url: `/api/candidates/${crypto.randomUUID()}`,
      payload: { name: "Missing Candidate" },
      cookies: { "auth-token": adminToken },
    });

    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({
      error: {
        code: "RESOURCE_NOT_FOUND",
        requestId: expect.any(String),
      },
    });
  });

  it("POST /api/candidates/import bulk imports candidates", async () => {
    const identitySuffix = Date.now();
    const res = await ctx.app.inject({
      method: "POST",
      url: "/api/candidates/import",
      payload: {
        rows: [
          {
            username: `import1-${Date.now()}`,
            password: "password123",
            name: "Import One",
            fields: { [identityFieldName]: `I001-${identitySuffix}` },
          },
          {
            username: `import2-${Date.now()}`,
            password: "password123",
            name: "Import Two",
            fields: { [identityFieldName]: `I002-${identitySuffix}` },
          },
        ],
      },
      cookies: { "auth-token": adminToken },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.created).toBe(2);
    expect(body.total).toBe(2);
    expect(body.logId).toEqual(expect.any(String));
  });

  it("POST /api/candidates/import re-imports by username as update", async () => {
    const username = `dup-${Date.now()}`;
    const identity = `D-${Date.now()}`;
    const res1 = await ctx.app.inject({
      method: "POST",
      url: "/api/candidates/import",
      payload: {
        rows: [
          {
            username,
            password: "password123",
            name: "Dup User",
            fields: { [identityFieldName]: identity },
          },
        ],
      },
      cookies: { "auth-token": adminToken },
    });
    expect(res1.statusCode).toBe(200);
    expect(res1.json().created).toBe(1);

    const res2 = await ctx.app.inject({
      method: "POST",
      url: "/api/candidates/import",
      payload: {
        rows: [
          {
            username,
            password: "password123",
            name: "Dup User Updated",
            fields: { [identityFieldName]: identity },
          },
        ],
      },
      cookies: { "auth-token": adminToken },
    });
    expect(res2.statusCode).toBe(200);
    const body = res2.json();
    expect(body.created).toBe(0);
    expect(body.updated).toBe(1);
    expect(body.errors).toHaveLength(0);
  });

  it("rolls back a newly created identity row when its import audit fails", async () => {
    const username = `audit-failure-${Date.now()}`;
    const removeFailure = await installCandidateCreateAuditFailure(ctx.db);
    try {
      const response = await ctx.app.inject({
        method: "POST",
        url: "/api/candidates/import",
        payload: {
          rows: [
            {
              username,
              password: "password123",
              name: "Rolled Back Candidate",
              fields: { [identityFieldName]: `R-${Date.now()}` },
            },
          ],
        },
        cookies: { "auth-token": adminToken },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ created: 0, updated: 0 });
      expect(response.json().errors).toHaveLength(1);
      const users = await ctx.db
        .select({ id: schema.users.id })
        .from(schema.users)
        .where(eq(schema.users.username, username));
      expect(users).toHaveLength(0);
    } finally {
      await removeFailure();
    }
  });

  // INVARIANT: the candidate.import audit targetId must always name a real
  // entity. When the import-log write succeeds it names that import-log row;
  // when the write fails no import-log entity exists, so the audit falls
  // back to the caller's organization — never the HTTP request id.
  it("candidate.import audit targets the persisted import log when the log write succeeds", async () => {
    const username = `log-success-${Date.now()}`;
    const res = await ctx.app.inject({
      method: "POST",
      url: "/api/candidates/import",
      payload: {
        rows: [
          {
            username,
            password: "password123",
            name: "Log Success Candidate",
            fields: { [identityFieldName]: `LS-${Date.now()}` },
          },
        ],
      },
      cookies: { "auth-token": adminToken },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.created).toBe(1);
    expect(body.logId).toEqual(expect.any(String));

    await ctx.drainAuditWrites();

    const [audit] = await ctx.db
      .select({
        targetType: schema.auditLogs.targetType,
        targetId: schema.auditLogs.targetId,
      })
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.action, "candidate.import"))
      .orderBy(desc(schema.auditLogs.createdAt))
      .limit(1);
    expect(audit).toBeDefined();
    expect(audit!.targetType).toBe("candidate_import");
    expect(audit!.targetId).toBe(body.logId);
  });

  it("candidate.import audit targets the organization when the import log write fails", async () => {
    const username = `log-failure-${Date.now()}`;
    const removeFailure = await installImportJobLogFailure(ctx.db);
    try {
      const res = await ctx.app.inject({
        method: "POST",
        url: "/api/candidates/import",
        payload: {
          rows: [
            {
              username,
              password: "password123",
              name: "Log Failure Candidate",
              fields: { [identityFieldName]: `LF-${Date.now()}` },
            },
          ],
        },
        cookies: { "auth-token": adminToken },
      });

      // Best-effort log failure must not escalate into the import result.
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.created).toBe(1);
      expect(body.errors).toHaveLength(0);
      expect(body.logId).toBeUndefined();

      await ctx.drainAuditWrites();

      // No import-log entity exists, so the audit target is the caller's
      // organization — never the HTTP request id.
      const [audit] = await ctx.db
        .select({
          targetType: schema.auditLogs.targetType,
          targetId: schema.auditLogs.targetId,
        })
        .from(schema.auditLogs)
        .where(eq(schema.auditLogs.action, "candidate.import"))
        .orderBy(desc(schema.auditLogs.createdAt))
        .limit(1);
      expect(audit).toBeDefined();
      expect(audit!.targetType).toBe("organization");
      expect(audit!.targetId).toBe(organizationId);
    } finally {
      await removeFailure();
    }
  });

  it("POST /api/candidates/import rejects missing username or name", async () => {
    const res = await ctx.app.inject({
      method: "POST",
      url: "/api/candidates/import",
      payload: {
        rows: [
          { username: "", password: "123456", name: "No User", fields: {} },
          { username: "no-name", password: "123456", name: "", fields: {} },
        ],
      },
      cookies: { "auth-token": adminToken },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.errors).toHaveLength(2);
    expect(body.errors[0].row).toBe(1);
    expect(body.errors[1].row).toBe(2);
    expect(body.logId).toEqual(expect.any(String));
  });

  it("POST /api/candidates/import row errors include stable code field", async () => {
    const res = await ctx.app.inject({
      method: "POST",
      url: "/api/candidates/import",
      payload: {
        rows: [
          { username: "", password: "123456", name: "No User", fields: {} },
        ],
      },
      cookies: { "auth-token": adminToken },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.errors).toHaveLength(1);
    expect(body.errors[0].row).toBe(1);
    expect(body.errors[0].code).toEqual(expect.any(String));
    expect(body.errors[0].code.length).toBeGreaterThan(0);
  });

  it("POST /api/candidates/import returns 400 ErrorResponse v0 for invalid body", async () => {
    const res = await ctx.app.inject({
      method: "POST",
      url: "/api/candidates/import",
      payload: {},
      cookies: { "auth-token": adminToken },
    });
    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.error.code).toBe("VALIDATION_ERROR");
    expect(body.error.message).toEqual(expect.any(String));
    expect(body.error.details.fields).toBeInstanceOf(Array);
    expect(body.error.details.fields.length).toBeGreaterThan(0);
    expect(body.error.requestId).toEqual(expect.any(String));
  });

  // C6 F-12: the import catch-all must reduce an unexpected internal
  // exception to the canonical INTERNAL_ERROR compatibility message — raw
  // exception prose (SQL, driver, trigger text) must never reach the
  // response errors[] or the persisted import log.
  it("import catch-all never persists raw internal exception text (C6 F-12)", async () => {
    const suffix = crypto.randomUUID().replaceAll("-", "");
    const functionName = `fail_import_leak_${suffix}`;
    const triggerName = `fail_import_leak_trigger_${suffix}`;
    await ctx.db.execute(
      sql.raw(`
        CREATE FUNCTION ${functionName}() RETURNS trigger AS $$
        BEGIN
          RAISE EXCEPTION 'INTERNAL_SENTINEL_DO_NOT_LEAK password=super-secret relation organizations does not exist';
        END;
        $$ LANGUAGE plpgsql
      `),
    );
    await ctx.db.execute(
      sql.raw(`
        CREATE TRIGGER ${triggerName}
        BEFORE INSERT ON audit_logs
        FOR EACH ROW
        WHEN (NEW.action = 'candidate.create')
        EXECUTE FUNCTION ${functionName}()
      `),
    );
    try {
      const username = `leak-probe-${Date.now()}`;
      const response = await ctx.app.inject({
        method: "POST",
        url: "/api/candidates/import",
        payload: {
          rows: [
            {
              username,
              password: "password123",
              name: "Leak Probe",
              fields: { [identityFieldName]: `L-${Date.now()}` },
            },
          ],
        },
        cookies: { "auth-token": adminToken },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.errors).toHaveLength(1);
      expect(body.errors[0].code).toBe("INTERNAL_ERROR");
      // Unknown/internal errors carry the canonical registry message, never
      // the raw exception prose.
      expect(body.errors[0].message).toBe(getErrorMessage("INTERNAL_ERROR"));
      const responseText = JSON.stringify(body);
      expect(responseText).not.toContain("INTERNAL_SENTINEL_DO_NOT_LEAK");
      expect(responseText).not.toContain("super-secret");
      expect(responseText).not.toContain("does not exist");

      // The persisted import log must be equally clean.
      expect(body.logId).toEqual(expect.any(String));
      const repoCtx = {
        actorId: crypto.randomUUID(),
        organizationId,
        targetOrganizationId: organizationId,
        role: "Admin" as const,
        permissions: [],
        sessionId: "test",
      };
      const { items } = await createImportJobLogRepo(ctx.db).list(
        repoCtx,
        1,
        10,
        "candidate",
      );
      const persisted = items.find((l) => l.id === body.logId);
      expect(persisted).toBeTruthy();
      const persistedText = JSON.stringify(persisted);
      expect(persistedText).not.toContain("INTERNAL_SENTINEL_DO_NOT_LEAK");
      expect(persistedText).not.toContain("super-secret");
      expect(persisted?.errorsDetail?.[0]?.message).toBe(
        getErrorMessage("INTERNAL_ERROR"),
      );
    } finally {
      await ctx.db.execute(
        sql.raw(`DROP TRIGGER IF EXISTS ${triggerName} ON audit_logs`),
      );
      await ctx.db.execute(
        sql.raw(`DROP FUNCTION IF EXISTS ${functionName}()`),
      );
    }
  });

  // Known-safe class: a ValidationError row keeps its approved compatibility
  // prose (the C6 F-12 allowlist), unlike unknown internal errors.
  it("known ValidationError rows keep their compatibility message (C6 F-12)", async () => {
    const res = await ctx.app.inject({
      method: "POST",
      url: "/api/candidates/import",
      payload: {
        rows: [
          {
            username: `missing-field-${Date.now()}`,
            password: "password123",
            name: "Missing Field",
            fields: {},
          },
        ],
      },
      cookies: { "auth-token": adminToken },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.errors).toHaveLength(1);
    expect(body.errors[0].code).toBe("VALIDATION_ERROR");
    expect(body.errors[0].message).toContain("身份编号");
  });
});
