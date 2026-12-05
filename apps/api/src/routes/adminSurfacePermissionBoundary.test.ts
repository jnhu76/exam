/**
 * Permission boundary test: organization/system administrative surfaces.
 *
 * Proves:
 *   - every organization/system route × Teacher / Proctor / Grader /
 *     Candidate (the four business roles): 403 denial — the Maintainer
 *     boundary on these surfaces is owned separately by
 *     apps/api/src/authz/operationalBoundary.test.ts (ADR-017), which this
 *     matrix deliberately does not exercise
 *   - every such route unauthenticated: 401
 *   - route-specific owner suites prove Admin capability-stage passage
 *   - every mutating route: real non-vacuous zero-write evidence
 *   - candidate-field PATCH/DELETE: real fixture, material property change
 *   - candidate import: positive control — Admin same-payload success
 *   - audit absence after awaited transactional mutation boundaries
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { HTTPMethods } from "fastify";
import {
  buildTestApp,
  createCandidateViaApi,
  createAssignedUserForTest,
  uniquePrefix,
} from "./testHelpers.js";
import authRoutes from "./auth.js";
import candidateRoutes from "./candidate.js";
import candidateFieldRoutes from "./candidateField.js";
import settingsRoutes from "./settings.js";
import systemRoutes from "./system.js";
import importLogRoutes from "./importLogs.js";
import { emailRoutes } from "./email.js";
import auditRoutes from "./audit.js";
import { createAuditLogRepo } from "@exam/db/repository/auditLogRepo";
import { createCandidateFieldRepo } from "@exam/db/repository/candidateFieldRepo";
import { createCandidateRepo } from "@exam/db/repository/candidateRepo";
import { createSettingsRepo } from "@exam/db/repository/settingsRepo";
import { createUserRepo } from "@exam/db/repository/userRepo";
import { schema } from "@exam/db/schema/pg";
import { eq } from "drizzle-orm";

function requireDefined<T>(
  value: T | null | undefined,
  message: string,
): asserts value is T {
  expect(value, message).toBeDefined();
}

async function expectAuditCountStable(
  auditRepo: ReturnType<typeof createAuditLogRepo>,
  ctx: Parameters<typeof auditRepo.listPaginatedFiltered>[0],
  expectedTotal: number,
  settleMs = 800,
): Promise<void> {
  const deadline = Date.now() + settleMs;
  while (Date.now() < deadline) {
    const result = await auditRepo.listPaginatedFiltered(ctx, 1, 1000, {});
    if (result.total > expectedTotal) {
      expect(result.total).toBe(expectedTotal);
      return;
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  const result = await auditRepo.listPaginatedFiltered(ctx, 1, 1000, {});
  expect(result.total).toBe(expectedTotal);
}

function orgCtx(ctx: Awaited<ReturnType<typeof buildTestApp>>) {
  return {
    kind: "user" as const,
    actorId: ctx.admin.id,
    organizationId: ctx.org.id,
    targetOrganizationId: ctx.org.id,
    role: "Admin" as const,
    permissions: [] as import("@exam/domain").Permission[],
    sessionId: "test",
  };
}

/**
 * 14 routes that work with static URLs (no dynamic resource ID needed).
 * These are safe for it.each iteration because the URL is fixed and the
 * handler runs (or is blocked at authz) without needing a real resource.
 */
const staticRoutes: ReadonlyArray<{
  method: HTTPMethods;
  url: string;
  payload?: object;
  isRead: boolean;
}> = [
  { method: "GET", url: "/api/candidate-fields", isRead: true },
  {
    method: "POST",
    url: "/api/candidate-fields",
    payload: {
      name: `boundary-${uniquePrefix()}`,
      label: "Boundary Test Field",
      fieldType: "text",
      required: false,
      unique: false,
      sortOrder: 99,
    },
    isRead: false,
  },
  { method: "GET", url: "/api/candidate-fields/template", isRead: true },
  { method: "GET", url: "/api/admin/settings", isRead: true },
  { method: "GET", url: "/api/admin/settings/branding", isRead: true },
  {
    method: "PATCH",
    url: "/api/admin/settings/branding",
    payload: { productName: "Boundary Test" },
    isRead: false,
  },
  { method: "GET", url: "/api/system/health", isRead: true },
  { method: "GET", url: "/api/system/dashboard", isRead: true },
  { method: "GET", url: "/api/system/diagnostics", isRead: true },
  { method: "GET", url: "/api/admin/import-logs", isRead: true },
  {
    method: "POST",
    url: "/api/email/test",
    payload: { to: "boundary-test@example.com" },
    isRead: false,
  },
  { method: "GET", url: "/api/admin/audit-logs", isRead: true },
  {
    method: "POST",
    url: "/api/candidates",
    payload: {
      username: `boundary-${uniquePrefix()}`,
      password: "password123",
      name: "Boundary Create",
      fields: {},
    },
    isRead: false,
  },
  {
    method: "POST",
    url: "/api/candidates/import",
    payload: {
      rows: [
        {
          username: `boundary-imp-${uniquePrefix()}`,
          password: "password123",
          name: "Import Boundary",
        },
      ],
    },
    isRead: false,
  },
];

/**
 * 3 routes that need a dynamically created resource ID.
 * These are tested individually, not via it.each.
 */
const dynamicRouteKeys = [
  "PATCH /api/candidate-fields/:id",
  "DELETE /api/candidate-fields/:id",
  "PATCH /api/candidates/:id",
] as const;

describe("admin-surface permission boundary", () => {
  let ctx: Awaited<ReturnType<typeof buildTestApp>>;
  let fieldId: string;
  let identityFieldName: string;
  let candidateId: string;
  let candidateUserId: string;

  beforeAll(async () => {
    ctx = await buildTestApp(async (fastify) => {
      await fastify.register(authRoutes, { prefix: "/auth" });
      await fastify.register(candidateRoutes);
      await fastify.register(candidateFieldRoutes);
      await fastify.register(settingsRoutes);
      await fastify.register(systemRoutes);
      await fastify.register(importLogRoutes);
      await fastify.register(emailRoutes);
      await fastify.register(auditRoutes);
    });

    // Create a unique identity field first (required by candidate-field validation
    // which requires exactly one unique identity field when any fields are configured).
    // This is needed before we create any other candidate fields.
    const fieldRepo = createCandidateFieldRepo(ctx.db);
    identityFieldName = `admin-surface-identity-${uniquePrefix()}`;
    await fieldRepo.create(orgCtx(ctx), {
      name: identityFieldName,
      label: "Admin Surface Identity Field",
      fieldType: "text",
      required: true,
      unique: true,
      sortOrder: 0,
    });

    // Create a real candidate field fixture for PATCH/DELETE tests (non-unique)
    const f = await fieldRepo.create(orgCtx(ctx), {
      name: `admin-surface-field-${uniquePrefix()}`,
      label: "Admin Surface Test Field",
      fieldType: "text",
      required: false,
      unique: false,
      sortOrder: 1,
    });
    fieldId = f.id;

    // Create a real candidate fixture for PATCH tests.
    // Since we now have configured fields (1 unique + 1 optional), the helper
    // fills in the required identity field value.
    const candidate = await createCandidateViaApi(
      ctx.app,
      ctx.adminToken,
      `admin-surface-candidate-${uniquePrefix()}`,
      ctx.org.id,
    );
    candidateId = candidate.candidateProfileId;
    candidateUserId = candidate.userId;
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  describe("unauthenticated — 17 routes", () => {
    it.each(staticRoutes)(
      "$method $url returns 401",
      async ({ method, url, payload }) => {
        const res = await ctx.app.inject({
          method,
          url,
          ...(payload ? { payload } : {}),
        });
        expect(res.statusCode).toBe(401);
        expect(res.json().error.code).toBe("AUTH_REQUIRED");
      },
    );

    it("PATCH /api/candidate-fields/:id returns 401", async () => {
      const res = await ctx.app.inject({
        method: "PATCH",
        url: `/api/candidate-fields/${fieldId}`,
        payload: {},
      });
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe("AUTH_REQUIRED");
    });

    it("DELETE /api/candidate-fields/:id returns 401", async () => {
      const res = await ctx.app.inject({
        method: "DELETE",
        url: `/api/candidate-fields/${fieldId}`,
      });
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe("AUTH_REQUIRED");
    });

    it("PATCH /api/candidates/:id returns 401", async () => {
      const res = await ctx.app.inject({
        method: "PATCH",
        url: `/api/candidates/${candidateId}`,
        payload: { name: "x" },
      });
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe("AUTH_REQUIRED");
    });
  });

  describe("non-Admin denied — 17 routes × 4 roles = 68 cells", () => {
    let teacherToken: string;
    let proctorToken: string;
    let graderToken: string;
    let candidateToken: string;

    beforeAll(async () => {
      const teacher = await createAssignedUserForTest(
        ctx.db,
        ctx.org.id,
        "Teacher",
        "admin-surface-all-teacher",
      );
      teacherToken = teacher.token;
      const proctor = await createAssignedUserForTest(
        ctx.db,
        ctx.org.id,
        "Proctor",
        "admin-surface-all-proctor",
      );
      proctorToken = proctor.token;
      const grader = await createAssignedUserForTest(
        ctx.db,
        ctx.org.id,
        "Grader",
        "admin-surface-all-grader",
      );
      graderToken = grader.token;
      const candidate = await createCandidateViaApi(
        ctx.app,
        ctx.adminToken,
        `admin-surface-all-cand-${uniquePrefix()}`,
        ctx.org.id,
      );
      candidateToken = candidate.token;
    });

    for (const [roleName, tokenFn] of [
      ["Teacher", () => teacherToken],
      ["Proctor", () => proctorToken],
      ["Grader", () => graderToken],
      ["Candidate", () => candidateToken],
    ] as const) {
      describe(roleName, () => {
        it.each(staticRoutes)(
          "$method $url returns 403",
          async ({ method, url, payload }) => {
            const res = await ctx.app.inject({
              method,
              url,
              ...(payload ? { payload } : {}),
              cookies: { "auth-token": tokenFn() },
            });
            expect(res.statusCode).toBe(403);
            expect(res.json().error.code).toBe("PERMISSION_DENIED");
          },
        );

        it(`PATCH /api/candidate-fields/:id returns 403`, async () => {
          const res = await ctx.app.inject({
            method: "PATCH",
            url: `/api/candidate-fields/${fieldId}`,
            payload: {},
            cookies: { "auth-token": tokenFn() },
          });
          expect(res.statusCode).toBe(403);
          expect(res.json().error.code).toBe("PERMISSION_DENIED");
        });

        it(`DELETE /api/candidate-fields/:id returns 403`, async () => {
          const res = await ctx.app.inject({
            method: "DELETE",
            url: `/api/candidate-fields/${fieldId}`,
            cookies: { "auth-token": tokenFn() },
          });
          expect(res.statusCode).toBe(403);
          expect(res.json().error.code).toBe("PERMISSION_DENIED");
        });

        it(`PATCH /api/candidates/:id returns 403`, async () => {
          const res = await ctx.app.inject({
            method: "PATCH",
            url: `/api/candidates/${candidateId}`,
            payload: { name: "x" },
            cookies: { "auth-token": tokenFn() },
          });
          expect(res.statusCode).toBe(403);
          expect(res.json().error.code).toBe("PERMISSION_DENIED");
        });
      });
    }
  });

  describe("zero-write evidence", () => {
    let teacherToken: string;

    beforeAll(async () => {
      const teacher = await createAssignedUserForTest(
        ctx.db,
        ctx.org.id,
        "Teacher",
        "admin-surface-zw-teacher",
      );
      teacherToken = teacher.token;
    });

    it("POST /api/candidate-fields denied — no field created, no audit", async () => {
      const repo = createCandidateFieldRepo(ctx.db);
      const before = await repo.list(orgCtx(ctx));
      const auditRepo = createAuditLogRepo(ctx.db);
      const auditBefore = await auditRepo.listPaginatedFiltered(
        orgCtx(ctx),
        1,
        1000,
        {},
      );

      const res = await ctx.app.inject({
        method: "POST",
        url: "/api/candidate-fields",
        payload: {
          name: `zw-${uniquePrefix()}`,
          label: "ZW Test",
          fieldType: "text",
          required: false,
          unique: false,
          sortOrder: 99,
        },
        cookies: { "auth-token": teacherToken },
      });
      expect(res.statusCode).toBe(403);

      const after = await repo.list(orgCtx(ctx));
      expect(after).toHaveLength(before.length);
      await expectAuditCountStable(auditRepo, orgCtx(ctx), auditBefore.total);
    });

    it("PATCH /api/admin/settings/branding denied — branding unchanged, no audit", async () => {
      const settingsRepo = createSettingsRepo(ctx.db);
      await settingsRepo.upsert(orgCtx(ctx), {
        productName: "admin-surface zero-write baseline",
      });
      const before = await settingsRepo.get(orgCtx(ctx));
      requireDefined(before, "settings must exist before denied PATCH");
      const auditRepo = createAuditLogRepo(ctx.db);
      const auditBefore = await auditRepo.listPaginatedFiltered(
        orgCtx(ctx),
        1,
        1000,
        {},
      );

      const res = await ctx.app.inject({
        method: "PATCH",
        url: "/api/admin/settings/branding",
        payload: { productName: "Should Not Change" },
        cookies: { "auth-token": teacherToken },
      });
      expect(res.statusCode).toBe(403);

      const after = await settingsRepo.get(orgCtx(ctx));
      requireDefined(after, "settings must exist after denied PATCH");
      expect(after.productName).toBe(before.productName);
      expect(new Date(after.updatedAt).getTime()).toBe(
        new Date(before.updatedAt).getTime(),
      );
      await expectAuditCountStable(auditRepo, orgCtx(ctx), auditBefore.total);
    });

    it("POST /api/candidates denied — no candidate created, no audit", async () => {
      const prefix = uniquePrefix();
      const zwUsername = `zw-cand-${prefix}`;
      const zwIdentity = `zw-identity-${prefix}`;
      const auditRepo = createAuditLogRepo(ctx.db);
      const auditBefore = await auditRepo.listPaginatedFiltered(
        orgCtx(ctx),
        1,
        1000,
        {},
      );

      const res = await ctx.app.inject({
        method: "POST",
        url: "/api/candidates",
        payload: {
          username: zwUsername,
          password: "password123",
          name: "ZW Candidate",
          fields: { [identityFieldName]: zwIdentity },
        },
        cookies: { "auth-token": teacherToken },
      });
      expect(res.statusCode).toBe(403);

      // Verify no user was created with this username
      const users = await ctx.db
        .select()
        .from(schema.users)
        .where(eq(schema.users.username, zwUsername));
      expect(users).toHaveLength(0);

      await expectAuditCountStable(auditRepo, orgCtx(ctx), auditBefore.total);
    });

    it("POST /api/candidates/import denied — no import, no audit", async () => {
      const auditRepo = createAuditLogRepo(ctx.db);
      const auditBefore = await auditRepo.listPaginatedFiltered(
        orgCtx(ctx),
        1,
        1000,
        {},
      );

      const res = await ctx.app.inject({
        method: "POST",
        url: "/api/candidates/import",
        payload: {
          rows: [
            {
              username: `zw-imp-${uniquePrefix()}`,
              password: "password123",
              name: "ZW Import",
            },
          ],
        },
        cookies: { "auth-token": teacherToken },
      });
      expect(res.statusCode).toBe(403);

      await expectAuditCountStable(auditRepo, orgCtx(ctx), auditBefore.total);
    });

    it("PATCH /api/candidates/:id with real candidate — denied, unchanged, no audit", async () => {
      const candidateRepo = createCandidateRepo(ctx.db);
      const userRepo = createUserRepo(ctx.db);
      const auditRepo = createAuditLogRepo(ctx.db);
      const auditBefore = await auditRepo.listPaginatedFiltered(
        orgCtx(ctx),
        1,
        1000,
        {},
      );

      const candidateBefore = await candidateRepo.findById(
        orgCtx(ctx),
        candidateId,
      );
      const userBefore = await userRepo.findById(orgCtx(ctx), candidateUserId);
      requireDefined(
        candidateBefore,
        "candidate must exist before denied PATCH",
      );
      requireDefined(
        userBefore,
        "candidate user must exist before denied PATCH",
      );

      const res = await ctx.app.inject({
        method: "PATCH",
        url: `/api/candidates/${candidateId}`,
        payload: { name: "Should Not Update" },
        cookies: { "auth-token": teacherToken },
      });
      expect(res.statusCode).toBe(403);

      const candidateAfter = await candidateRepo.findById(
        orgCtx(ctx),
        candidateId,
      );
      const userAfter = await userRepo.findById(orgCtx(ctx), candidateUserId);
      requireDefined(candidateAfter, "candidate must exist after denied PATCH");
      requireDefined(userAfter, "candidate user must exist after denied PATCH");

      expect(candidateAfter).toEqual(candidateBefore);
      expect(userAfter).toEqual(userBefore);

      await expectAuditCountStable(auditRepo, orgCtx(ctx), auditBefore.total);
    });

    it("POST /api/email/test denied — no side effect", async () => {
      const auditRepo = createAuditLogRepo(ctx.db);
      const auditBefore = await auditRepo.listPaginatedFiltered(
        orgCtx(ctx),
        1,
        1000,
        {},
      );

      const res = await ctx.app.inject({
        method: "POST",
        url: "/api/email/test",
        payload: { to: "test@example.com" },
        cookies: { "auth-token": teacherToken },
      });
      expect(res.statusCode).toBe(403);

      await expectAuditCountStable(auditRepo, orgCtx(ctx), auditBefore.total);
    });

    it("PATCH /api/candidate-fields/:id denied — real field unchanged, no audit", async () => {
      const fieldRepo = createCandidateFieldRepo(ctx.db);
      const auditRepo = createAuditLogRepo(ctx.db);
      const auditBefore = await auditRepo.listPaginatedFiltered(
        orgCtx(ctx),
        1,
        1000,
        {},
      );

      // Verify the fixture field was created in beforeAll
      const beforeField = await fieldRepo.findById(orgCtx(ctx), fieldId);
      requireDefined(beforeField, "field fixture must exist");

      const beforeJson = JSON.stringify(beforeField);

      const res = await ctx.app.inject({
        method: "PATCH",
        url: `/api/candidate-fields/${fieldId}`,
        payload: {
          label: "Should Not Update",
          sortOrder: 999,
        },
        cookies: { "auth-token": teacherToken },
      });
      expect(res.statusCode).toBe(403);

      const afterField = await fieldRepo.findById(orgCtx(ctx), fieldId);
      requireDefined(afterField, "field must still exist after denied PATCH");
      expect(JSON.stringify(afterField)).toBe(beforeJson);

      await expectAuditCountStable(auditRepo, orgCtx(ctx), auditBefore.total);
    });

    it("DELETE /api/candidate-fields/:id denied — real deletable field exists, no audit", async () => {
      const fieldRepo = createCandidateFieldRepo(ctx.db);
      const auditRepo = createAuditLogRepo(ctx.db);
      const auditBefore = await auditRepo.listPaginatedFiltered(
        orgCtx(ctx),
        1,
        1000,
        {},
      );

      // Create a fresh field for delete test (non-unique, so deletion guard passes)
      const delField = await fieldRepo.create(orgCtx(ctx), {
        name: `zw-del-${uniquePrefix()}`,
        label: "ZW Delete Target",
        fieldType: "text",
        required: false,
        unique: false,
        sortOrder: 48,
      });
      const beforeField = await fieldRepo.findById(orgCtx(ctx), delField.id);
      requireDefined(beforeField, "delete target field must exist");

      const res = await ctx.app.inject({
        method: "DELETE",
        url: `/api/candidate-fields/${delField.id}`,
        cookies: { "auth-token": teacherToken },
      });
      expect(res.statusCode).toBe(403);

      // Verify field still exists
      const afterField = await fieldRepo.findById(orgCtx(ctx), delField.id);
      requireDefined(afterField, "field must still exist after denied DELETE");
      expect(afterField.id).toBe(beforeField.id);
      expect(afterField.name).toBe(beforeField.name);

      await expectAuditCountStable(auditRepo, orgCtx(ctx), auditBefore.total);
    });

    it("import denial proven non-vacuous — Admin same-payload positive control", async () => {
      const auditRepo = createAuditLogRepo(ctx.db);
      const auditBefore = await auditRepo.listPaginatedFiltered(
        orgCtx(ctx),
        1,
        1000,
        {},
      );

      const importUsername = `deep-imp-${uniquePrefix()}`;
      const importPayload = {
        rows: [
          {
            username: importUsername,
            password: "password123",
            name: "Deep Import Proof",
            fields: { [identityFieldName]: importUsername },
          },
        ],
      };

      // Step 1: Teacher denied
      const deniedRes = await ctx.app.inject({
        method: "POST",
        url: "/api/candidates/import",
        payload: importPayload,
        cookies: { "auth-token": teacherToken },
      });
      expect(deniedRes.statusCode).toBe(403);

      await expectAuditCountStable(auditRepo, orgCtx(ctx), auditBefore.total);

      // Verify user was NOT created
      const deniedUsers = await ctx.db
        .select()
        .from(schema.users)
        .where(eq(schema.users.username, importUsername));
      expect(deniedUsers).toHaveLength(0);

      // Step 2: Admin succeeds with same payload
      const adminRes = await ctx.app.inject({
        method: "POST",
        url: "/api/candidates/import",
        payload: importPayload,
        cookies: { "auth-token": ctx.adminToken },
      });
      expect([200, 201, 207]).toContain(adminRes.statusCode);

      // Verify user WAS created by admin
      const adminUsers = await ctx.db
        .select()
        .from(schema.users)
        .where(eq(schema.users.username, importUsername));
      expect(adminUsers).toHaveLength(1);
      expect(adminUsers[0]!.name).toBe("Deep Import Proof");
    });
  });
});
