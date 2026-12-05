import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import {
  buildTestApp,
  createAssignedUserForTest,
  createCandidateViaApi,
  uniquePrefix,
} from "../routes/testHelpers.js";
import apiSurfacePlugin from "../routes/apiSurface.js";
import type { TestContext } from "../routes/testHelpers.js";
import { createCandidateFieldRepo } from "@exam/db/repository/candidateFieldRepo";
import { createCandidateRepo } from "@exam/db/repository/candidateRepo";
import { schema } from "@exam/db/schema/pg";
import { eq } from "drizzle-orm";

/**
 * P7-E2A — Operational RBAC Boundary product tests (ADR-017 D1/D2/D7/D8/D14).
 *
 * Proves at the HTTP surface:
 *   - Maintainer can login and read operational health/diagnostics;
 *   - Maintainer holds ZERO business authority (users/candidates/courses/
 *     questions/exams/grading/scores/settings/incidents/proctor-assignments/
 *     recovery all denied, plus the admin management surface: candidate-field
 *     create/update/delete + template, candidate import/update, and the
 *     business-summary dashboard);
 *   - Maintainer cannot perform business mutations (force-submit, time grant,
 *     misconduct, result publish);
 *   - Maintainer never receives business-integrity diagnostics (D8);
 *   - operational responses never echo secrets or host paths (P7-E);
 *   - POST /email/test no longer rides the diagnostics view capability (D7);
 *   - Admin behavior unchanged (compatibility);
 *   - Admin + Maintainer on the same actor is rejected server-side (D14).
 */
describe("Operational RBAC Boundary", () => {
  let ctx: TestContext;
  let cleanup: () => Promise<void>;
  let maintainerToken: string;
  let maintainerUsername: string;
  let deniedFieldId: string;
  let deniedCandidateId: string;

  const apiRoutes: FastifyPluginAsync = async (fastify) => {
    // The real production composition: one /api scope owning every route.
    await fastify.register(apiSurfacePlugin, { prefix: "/api" });
  };

  beforeAll(async () => {
    // The apiSurface plugin owns the /api prefix itself — pass an empty
    // prefix so buildTestApp does not double-prefix to /api/api.
    const built = await buildTestApp(apiRoutes as FastifyPluginAsync, {
      prefix: "",
    });
    ctx = built;
    cleanup = built.cleanup;
    const maintainer = await createAssignedUserForTest(
      built.db,
      built.org.id,
      "Maintainer",
      "maintainer",
    );
    maintainerToken = maintainer.token;
    maintainerUsername = maintainer.user.username;

    // Real same-org fixtures for the dynamic admin-surface denial entries:
    // the Maintainer PATCH/DELETE requests below target rows that actually
    // exist, so the 403 proves the capability gate — never an incidental
    // 404/400 from a random ID meeting an unrelated validation order.
    // Order matters: candidate creation happens while the org still has ZERO
    // configured fields (a non-empty field set requires exactly one unique
    // identity field); the boundary field below is deliberately optional and
    // non-unique so it never becomes an identity field.
    const candidate = await createCandidateViaApi(
      built.app,
      built.adminToken,
      `maintainer-boundary-cand-${uniquePrefix()}`,
      built.org.id,
    );
    deniedCandidateId = candidate.candidateProfileId;
    const field = await createCandidateFieldRepo(built.db).create(
      repoCtx(built),
      {
        name: `maintainer-boundary-${uniquePrefix()}`,
        label: "Maintainer Boundary Field",
        fieldType: "text",
        required: false,
        unique: false,
        sortOrder: 50,
      },
    );
    deniedFieldId = field.id;
  });

  afterAll(async () => {
    await cleanup();
  });

  /** Admin RequestContext for direct repo fixture writes/reads (repos do not
   *  check capabilities; the route layer owns that gate). */
  function repoCtx(target: Pick<TestContext, "admin" | "org">) {
    return {
      kind: "user" as const,
      actorId: target.admin.id,
      organizationId: target.org.id,
      targetOrganizationId: target.org.id,
      role: "Admin" as const,
      permissions: [] as import("@exam/domain").Permission[],
      sessionId: "test",
    };
  }

  async function asMaintainer(method: string, url: string, payload?: unknown) {
    return ctx.app.inject({
      method,
      url,
      payload,
      cookies: { "auth-token": maintainerToken },
    });
  }

  async function asAdmin(method: string, url: string, payload?: unknown) {
    return ctx.app.inject({
      method,
      url,
      payload,
      cookies: { "auth-token": ctx.adminToken },
    });
  }

  describe("Maintainer login + operational read", () => {
    it("Maintainer can login and /auth/me reports the role", async () => {
      const res = await ctx.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: {
          username: maintainerUsername,
          password: "password123",
        },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.role).toBe("Maintainer");
      expect(body.capabilities).toContain("system.health.view");
      expect(body.capabilities).toContain("system.diagnostics.view");
      expect(body.capabilities).not.toContain("user.view");
      expect(body.capabilities).not.toContain("system.email.test");
    });

    it("Maintainer can read operational health", async () => {
      const res = await asMaintainer("GET", "/api/system/health");
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(typeof body.dbResponseMs).toBe("number");
    });

    it("Maintainer can read operational diagnostics", async () => {
      const res = await asMaintainer("GET", "/api/system/diagnostics");
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(typeof body.dbLatency).toBe("number");
      expect(body.redisStatus).toBeDefined();
      expect(body.emailStatus).toBeDefined();
      // #886: the #862 escalation counters belong to the OPERATIONAL
      // projection — Maintainer sees both, still never the integrity block.
      expect(typeof body.heartbeatStatus.consecutiveFailedTicks).toBe("number");
      expect(typeof body.deadlineScannerStatus.consecutiveFailedTicks).toBe(
        "number",
      );
      // #1004: the heartbeat incident counters are part of the same
      // OPERATIONAL projection (host-operator visibility, never tenant-scoped).
      expect(typeof body.heartbeatStatus.incidentCreatedCount).toBe("number");
      expect(typeof body.heartbeatStatus.incidentConflictCount).toBe("number");
    });

    it("a dual-role account (hand-edited DB) fails closed at login (D14 read-side)", async () => {
      // The write-side invariant makes this state unreachable through the
      // product; a hand-edited row set must still fail closed at login — the
      // union authority would otherwise grant the full Admin capability set
      // to a Maintainer account.
      const { user } = await createAssignedUserForTest(
        ctx.db,
        ctx.org.id,
        "Admin",
        "dual-login",
      );
      await ctx.db.insert(schema.userRoleAssignments).values({
        id: randomUUID(),
        organizationId: ctx.org.id,
        userId: user.id,
        role: "Maintainer",
        isPrimary: false,
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      const res = await ctx.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { username: user.username, password: "password123" },
      });
      expect(res.statusCode).toBe(401);

      // Clean up the deliberately-created violation: the org-wide fail-closed
      // backfill guard would reject every later authority mutation in this
      // file while a violating row remains.
      await ctx.db
        .delete(schema.userRoleAssignments)
        .where(eq(schema.userRoleAssignments.userId, user.id));
      await ctx.db.delete(schema.users).where(eq(schema.users.id, user.id));
    });

    it("an already-issued JWT is denied on the next request once the account becomes dual-role (F-05 JWT window)", async () => {
      // F-05: the write-side seam makes dual Admin+Maintainer unreachable through
      // the product, but a hand-edited row set must fail closed on the PER-REQUEST
      // authenticate path too — not only at login. An Admin session issued BEFORE
      // the dual state must not load the union authority on its next request.
      const { user, token } = await createAssignedUserForTest(
        ctx.db,
        ctx.org.id,
        "Admin",
        "dual-jwt",
      );
      const authed = (url: string) =>
        ctx.app.inject({
          method: "GET",
          url,
          cookies: { "auth-token": token },
        });

      // 1. The Admin session works before the dual state.
      expect((await authed("/api/system/health")).statusCode).toBe(200);

      // 2. Hand-insert an active Maintainer assignment → dual state (bypasses
      //    the mutation seam, the only way to produce it).
      await ctx.db.insert(schema.userRoleAssignments).values({
        id: randomUUID(),
        organizationId: ctx.org.id,
        userId: user.id,
        role: "Maintainer",
        isPrimary: false,
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      // 3. The same session is now denied on the per-request path: the kernel
      //    returns dual_admin_maintainer → authenticate fails closed. It never
      //    loads the union authority, so the Admin-only route is not reachable.
      const denied = await authed("/api/system/health");
      expect(denied.statusCode).toBe(503);

      // Clean up the deliberately-created violation.
      await ctx.db
        .delete(schema.userRoleAssignments)
        .where(eq(schema.userRoleAssignments.userId, user.id));
      await ctx.db.delete(schema.users).where(eq(schema.users.id, user.id));
    });

    it("Maintainer NEVER receives business-integrity diagnostics", async () => {
      const res = await asMaintainer("GET", "/api/system/diagnostics");
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body).not.toHaveProperty("integrity");
    });

    it("Admin still receives business-integrity diagnostics (no regression)", async () => {
      const res = await asAdmin("GET", "/api/system/diagnostics");
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.integrity).toBeDefined();
      expect(typeof body.integrity.submittedNotTerminalized).toBe("number");
    });

    it("all operational responses are free of secrets and host paths", async () => {
      const urls = ["/api/system/health", "/api/system/diagnostics"];
      for (const url of urls) {
        const res = await asAdmin("GET", url);
        expect(res.statusCode, `GET ${url}`).toBe(200);
        const text = JSON.stringify(res.json());
        expect(text).not.toMatch(
          /postgresql:\/\/|PGPASSWORD|SMTP_PASSWORD|JWT_SECRET|REDIS_PASSWORD|\/var\/lib|\/mnt\//i,
        );
      }
    });
  });

  describe("Removed backup-evidence surface (ADR-023)", () => {
    // INVARIANT: the five backup-evidence routes are deleted from the route
    // table, so even the most privileged role gets 404 (unregistered route) —
    // a 403 here would mean a live route is still gated behind a deleted
    // permission key.
    it.each([
      ["GET", "/api/system/backups"],
      ["GET", "/api/system/restore-readiness"],
      ["GET", "/api/system/retention-readiness"],
      ["GET", "/api/system/ops-policy"],
      ["PUT", "/api/system/ops-policy"],
    ] as const)("%s %s → 404 for Admin (route deleted)", async (m, url) => {
      const res = await asAdmin(m, url, m === "PUT" ? {} : undefined);
      expect(res.statusCode, `${m} ${url}`).toBe(404);
    });

    it("the deleted surface is equally absent for Maintainer", async () => {
      const res = await asMaintainer("GET", "/api/system/backups");
      expect(res.statusCode).toBe(404);
    });
  });

  describe("Maintainer business denial", () => {
    it.each([
      ["GET", "/api/users"],
      ["GET", "/api/candidates"],
      ["GET", "/api/courses"],
      ["GET", "/api/questions"],
      ["GET", "/api/exams"],
      ["GET", "/api/admin/grading-queue"],
      ["GET", "/api/exams/00000000-0000-4000-8000-000000000001/scores"],
      ["GET", "/api/admin/settings"],
      ["GET", "/api/admin/settings/branding"],
      ["GET", "/api/admin/audit-logs"],
      ["GET", "/api/admin/import-logs"],
      ["GET", "/api/candidate-fields"],
      ["GET", "/api/admin/recovery/incidents"],
      ["GET", "/api/roles/assignable"],
      ["GET", "/api/exam-profiles"],
      [
        "GET",
        "/api/admin/attempts/00000000-0000-4000-8000-000000000001/export",
      ],
      [
        "GET",
        "/api/admin/attempts/00000000-0000-4000-8000-000000000001/export/csv",
      ],
    ] as const)("%s %s → 403", async (method, url) => {
      const res = await asMaintainer(method, url);
      expect(res.statusCode, `${method} ${url}`).toBe(403);
    });

    it.each([
      [
        "POST",
        "/api/users",
        {
          username: "denied",
          password: "password123",
          name: "Denied",
          role: "Admin",
        },
      ],
      [
        "POST",
        "/api/candidates",
        {
          username: "denied",
          password: "password123",
          name: "Denied",
          fields: {},
        },
      ],
      ["POST", "/api/courses", { name: "Denied", code: "D1" }],
      [
        "POST",
        "/api/questions",
        {
          courseId: "00000000-0000-4000-8000-000000000001",
          type: "single_choice",
          content: "q",
          options: [
            { id: "a", content: "1" },
            { id: "b", content: "2", isCorrect: true },
          ],
          standardAnswer: "b",
          score: 1,
        },
      ],
      [
        "POST",
        "/api/exams",
        {
          title: "Denied",
          courseId: "00000000-0000-4000-8000-000000000001",
          durationMinutes: 60,
          openAt: "2026-08-01T00:00:00.000Z",
          closeAt: "2026-08-02T00:00:00.000Z",
          passingScore: 0,
          totalScore: 100,
        },
      ],
      [
        "POST",
        "/api/exam-profiles",
        {
          name: "Denied",
          description: "",
          durationMinutes: 60,
          retakePolicy: "unlimited",
          maxAttempts: 1,
          scoreStrategy: "highest",
          resultPublicationMode: "immediate",
          interruptionTimePolicy: "strict",
        },
      ],
      [
        "POST",
        "/api/admin/exams/00000000-0000-4000-8000-000000000001/proctors",
        {
          operationId: "00000000-0000-4000-8000-000000000002",
          proctorUserId: "some-user",
        },
      ],
      [
        "PATCH",
        "/api/exams/00000000-0000-4000-8000-000000000001",
        { title: "Denied" },
      ],
      ["POST", "/api/exams/00000000-0000-4000-8000-000000000001/publish", {}],
      ["DELETE", "/api/exams/00000000-0000-4000-8000-000000000001", undefined],
    ] as const)("%s %s → 403", async (method, url, payload) => {
      const res = await asMaintainer(method, url, payload);
      expect(res.statusCode, `${method} ${url}`).toBe(403);
    });

    it("Maintainer cannot grade (grading-details denied)", async () => {
      const res = await asMaintainer(
        "GET",
        "/api/admin/attempts/00000000-0000-4000-8000-000000000001/grading-details",
      );
      expect(res.statusCode).toBe(403);
    });

    it("Maintainer cannot publish results", async () => {
      const res = await asMaintainer(
        "POST",
        "/api/exams/00000000-0000-4000-8000-000000000001/publish-results",
      );
      expect(res.statusCode).toBe(403);
    });

    it("Maintainer cannot force-submit / time-grant / mark misconduct", async () => {
      const attemptId = "00000000-0000-4000-8000-000000000001";
      const res1 = await asMaintainer(
        "POST",
        `/api/admin/attempts/${attemptId}/force-submit`,
        { operationId: randomUUID(), reason: "test" },
      );
      expect(res1.statusCode).toBe(403);
      const res2 = await asMaintainer(
        "POST",
        `/api/admin/attempts/${attemptId}/time-grants`,
        {
          operationId: randomUUID(),
          addedSeconds: 60,
          reasonCode: "test",
          reasonText: "test",
        },
      );
      expect(res2.statusCode).toBe(403);
      const res3 = await asMaintainer(
        "POST",
        `/api/admin/attempts/${attemptId}/misconduct`,
        { operationId: randomUUID(), severity: "warning", notes: "test" },
      );
      expect(res3.statusCode).toBe(403);
    });

    it("Maintainer cannot resolve incidents (business mutation)", async () => {
      const res = await asMaintainer(
        "POST",
        "/api/admin/incidents/00000000-0000-4000-8000-000000000001/resolve",
        {
          operationId: randomUUID(),
          expectedVersion: 1,
          resolutionSummary: "test",
        },
      );
      expect(res.statusCode).toBe(403);
    });

    it("Maintainer cannot modify organization settings", async () => {
      const res = await asMaintainer("PATCH", "/api/admin/settings/branding", {
        name: "Hacked",
      });
      expect(res.statusCode).toBe(403);
    });

    it("Maintainer cannot list role assignments (user management)", async () => {
      const res = await asMaintainer(
        "GET",
        `/api/users/${ctx.admin.id}/role-assignments`,
      );
      expect(res.statusCode).toBe(403);
    });

    describe("admin management surface (PR #931)", () => {
      // Seven HTTP entries the GET/POST matrices above do not reach:
      // candidate-field create/update/delete + template, candidate
      // import/update, and the business-summary dashboard. The route
      // matrices in routes/adminSurfacePermissionBoundary.test.ts prove the
      // same 403 gate for Teacher/Proctor/Grader/Candidate only — they never
      // exercise the Maintainer role, so these entries are this file's
      // detection. Bodies are schema-valid so a 400 can never mask the
      // permission verdict; dynamic URLs resolve real fixture rows (created
      // in beforeAll) so the 403 cannot be a 404 in disguise.
      it.each([
        [
          "GET",
          "/api/candidate-fields/template",
          (): string => "/api/candidate-fields/template",
          undefined,
        ],
        [
          "GET",
          "/api/system/dashboard",
          (): string => "/api/system/dashboard",
          undefined,
        ],
        [
          "POST",
          "/api/candidate-fields",
          (): string => "/api/candidate-fields",
          {
            name: `maintainer-surface-${uniquePrefix()}`,
            label: "Maintainer Denied Field",
            fieldType: "text",
            required: false,
            unique: false,
            sortOrder: 99,
          },
        ],
        [
          "POST",
          "/api/candidates/import",
          (): string => "/api/candidates/import",
          {
            rows: [
              {
                username: `maintainer-imp-${uniquePrefix()}`,
                password: "password123",
                name: "Maintainer Denied Import",
              },
            ],
          },
        ],
        [
          "PATCH",
          "/api/candidate-fields/:id",
          (): string => `/api/candidate-fields/${deniedFieldId}`,
          { label: "Denied" },
        ],
        [
          "DELETE",
          "/api/candidate-fields/:id",
          (): string => `/api/candidate-fields/${deniedFieldId}`,
          undefined,
        ],
        [
          "PATCH",
          "/api/candidates/:id",
          (): string => `/api/candidates/${deniedCandidateId}`,
          { name: "Denied" },
        ],
      ] as const)(
        "%s %s → 403 PERMISSION_DENIED",
        async (method, route, url, payload) => {
          const res = await asMaintainer(method, url(), payload);
          expect(res.statusCode, `${method} ${route}`).toBe(403);
          expect(res.json().error.code, `${method} ${route}`).toBe(
            "PERMISSION_DENIED",
          );
        },
      );

      it("denied mutations leave the real fixture rows untouched (zero-write witness)", async () => {
        // Self-contained: issues its own denied requests, so it never
        // depends on execution order relative to the matrix above.
        // Audit-row stability for this same capability gate is already
        // owned by the zero-write evidence in
        // routes/adminSurfacePermissionBoundary.test.ts; this witness adds
        // only the Maintainer-role fact for the mutating entries.
        const fieldRepo = createCandidateFieldRepo(ctx.db);
        const beforeField = await fieldRepo.findById(
          repoCtx(ctx),
          deniedFieldId,
        );
        expect(beforeField, "field fixture must exist").toBeDefined();
        const candidateRepo = createCandidateRepo(ctx.db);
        const beforeCandidate = await candidateRepo.findById(
          repoCtx(ctx),
          deniedCandidateId,
        );
        expect(beforeCandidate, "candidate fixture must exist").toBeDefined();

        const fieldRes = await asMaintainer(
          "PATCH",
          `/api/candidate-fields/${deniedFieldId}`,
          { label: "Should Not Update" },
        );
        expect(fieldRes.statusCode).toBe(403);
        const candidateRes = await asMaintainer(
          "PATCH",
          `/api/candidates/${deniedCandidateId}`,
          { name: "Should Not Update" },
        );
        expect(candidateRes.statusCode).toBe(403);

        const afterField = await fieldRepo.findById(
          repoCtx(ctx),
          deniedFieldId,
        );
        expect(JSON.stringify(afterField)).toBe(JSON.stringify(beforeField));
        const afterCandidate = await candidateRepo.findById(
          repoCtx(ctx),
          deniedCandidateId,
        );
        expect(JSON.stringify(afterCandidate)).toBe(
          JSON.stringify(beforeCandidate),
        );
      });
    });
  });

  describe("Email test capability split", () => {
    it("Maintainer cannot send a test email (no system.email.test)", async () => {
      const res = await asMaintainer("POST", "/api/email/test", {
        to: "someone@example.com",
      });
      expect(res.statusCode).toBe(403);
    });

    it("Admin can still send a test email (compatibility preserved)", async () => {
      const res = await asAdmin("POST", "/api/email/test", {
        to: "someone@example.com",
      });
      // 200 regardless of transport state (disabled/sent/failed) — the gate
      // must pass for Admin.
      expect(res.statusCode).toBe(200);
    });
  });

  describe("Admin ↔ Maintainer mutual exclusion at the HTTP surface (D14)", () => {
    it("rejects adding a Maintainer assignment to the Admin actor", async () => {
      const res = await asAdmin(
        "POST",
        `/api/users/${ctx.admin.id}/role-assignments`,
        {
          role: "Maintainer",
          isPrimary: false,
        },
      );
      expect(res.statusCode).toBe(400);
      expect(JSON.stringify(res.json())).toContain(
        "ADMIN_MAINTAINER_EXCLUSION",
      );
    });

    it("rejects adding an Admin assignment to a Maintainer actor", async () => {
      // Create a Maintainer through the approved path first.
      const created = await asAdmin("POST", "/api/users", {
        username: `ops-${Date.now()}`,
        password: "password123",
        name: "Ops Maintainer",
        role: "Maintainer",
      });
      expect(created.statusCode).toBe(201);
      const maintainerUser = created.json();

      const res = await asAdmin(
        "POST",
        `/api/users/${maintainerUser.id}/role-assignments`,
        {
          role: "Admin",
          isPrimary: false,
        },
      );
      expect(res.statusCode).toBe(400);
      expect(JSON.stringify(res.json())).toContain(
        "ADMIN_MAINTAINER_EXCLUSION",
      );
    });

    it("Maintainer is provisioned through the approved user path (D2)", async () => {
      const res = await asAdmin("POST", "/api/users", {
        username: `ops2-${Date.now()}`,
        password: "password123",
        name: "Ops Two",
        role: "Maintainer",
      });
      expect(res.statusCode).toBe(201);
      expect(res.json().role).toBe("Maintainer");

      // The user list shows Maintainer accounts (PHASE1_SUPPORTED_ROLES).
      const list = await asAdmin("GET", "/api/users");
      expect(list.statusCode).toBe(200);
      const roles = list.json().items.map((u: { role: string }) => u.role);
      expect(roles).toContain("Maintainer");
    });
  });
});
