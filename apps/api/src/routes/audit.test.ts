import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { and, eq, inArray, sql } from "drizzle-orm";
import { hashPassword } from "@exam/auth/password";
import { signJWT } from "@exam/auth/session";
import authRoutes from "./auth.js";
import auditRoutes from "./audit.js";
import { buildTestApp } from "./testHelpers.js";
import { schema } from "@exam/db/schema/pg";
import { cleanupOrganizationTestData } from "@exam/db/testCleanup";
import { executeInTransaction } from "@exam/db/types";
import type { RequestContext } from "@exam/domain";
import { CANDIDATE_DISPLAY_PLACEHOLDER } from "@exam/domain";
import { recordAtomicHttpAudit } from "../audit/auditWriter.js";
import type { ActiveAuditActionForDurability } from "../audit/auditPolicy.js";
import { AUDIT_EXPORT_MAX_ROWS } from "@exam/contracts";
import { getRuntimeConfig } from "../config/runtimeConfig.js";

const combinedPlugin: FastifyPluginAsync = async (fastify) => {
  await fastify.register(authRoutes, { prefix: "/auth" });
  await fastify.register(auditRoutes);
};

describe("audit log baseline (S06-lite)", () => {
  let ctx: Awaited<ReturnType<typeof buildTestApp>>;
  let orgId: string;
  let adminId: string;
  let adminUsername: string;
  let adminToken: string;
  let candidateId: string;

  beforeAll(async () => {
    ctx = await buildTestApp(combinedPlugin, { prefix: "/api" });
    orgId = ctx.org.id;
    const now = new Date();

    adminId = crypto.randomUUID();
    adminUsername = `audit-admin-${adminId.slice(0, 8)}`;
    await ctx.db.insert(schema.users).values({
      id: adminId,
      organizationId: orgId,
      username: adminUsername,
      passwordHash: await hashPassword("audit-pass-1"),
      name: "Audit Test Admin",
      role: "Admin",
      isActive: true,
      createdAt: now,
      updatedAt: now,
    });
    adminToken = signJWT(
      {
        actorId: adminId,
        role: "Admin",
        organizationId: orgId,
        authEpoch: 0,
      },
      getRuntimeConfig().authSecret.jwtSecret,
    );

    candidateId = crypto.randomUUID();
    await ctx.db.insert(schema.users).values({
      id: candidateId,
      organizationId: orgId,
      username: `audit-candidate-${candidateId.slice(0, 8)}`,
      passwordHash: await hashPassword("audit-pass-2"),
      name: "Audit Test Candidate",
      role: "Candidate",
      isActive: true,
      createdAt: now,
      updatedAt: now,
    });

    // Every authenticated request resolves authority from ACTIVE
    // user_role_assignments. Seed one active primary assignment per test user
    // so authenticate grants the role's preset (audit endpoints are gated by
    // capability). Without these rows both users collapse to 401 AUTH_REQUIRED.
    await ctx.db.insert(schema.userRoleAssignments).values([
      {
        id: crypto.randomUUID(),
        organizationId: orgId,
        userId: adminId,
        role: "Admin" as never,
        isPrimary: true,
        isActive: true,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: crypto.randomUUID(),
        organizationId: orgId,
        userId: candidateId,
        role: "Candidate" as never,
        isPrimary: true,
        isActive: true,
        createdAt: now,
        updatedAt: now,
      },
    ]);
  });

  afterAll(async () => {
    await ctx.db
      .delete(schema.auditLogs)
      .where(eq(schema.auditLogs.actorId, adminId));
    await ctx.db
      .delete(schema.auditLogs)
      .where(eq(schema.auditLogs.actorId, candidateId));
    await ctx.db.delete(schema.users).where(eq(schema.users.id, adminId));
    await ctx.db.delete(schema.users).where(eq(schema.users.id, candidateId));
    await ctx.cleanup();
  });

  /** Extracts the auth-token value from a set-cookie header (string or array). */
  function extractCookieValue(
    header: string | string[] | undefined,
  ): string | undefined {
    const raw = Array.isArray(header) ? header.join("; ") : (header ?? "");
    return raw.match(/auth-token=([^;]+)/)?.[1];
  }

  async function clearAudits() {
    await ctx.db
      .delete(schema.auditLogs)
      .where(eq(schema.auditLogs.actorId, adminId));
    await ctx.db
      .delete(schema.auditLogs)
      .where(eq(schema.auditLogs.targetId, adminId));
    await ctx.db
      .delete(schema.auditLogs)
      .where(eq(schema.auditLogs.targetId, adminUsername));
  }

  async function readAuditsForActor(actorId: string) {
    return ctx.db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.actorId, actorId));
  }

  async function readAuditsForTarget(targetId: string) {
    return ctx.db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.targetId, targetId));
  }

  async function waitForAudit(predicate?: () => Promise<boolean>) {
    await ctx.drainAuditWrites();
    if (predicate) expect(await predicate()).toBe(true);
  }

  async function writeTransactionalAudit(
    request: FastifyRequest,
    requestContext: RequestContext,
    action: ActiveAuditActionForDurability<"atomic">,
    targetType: string,
    targetId: string,
    metadata?: Record<string, unknown>,
  ) {
    await executeInTransaction(ctx.db, (tx) =>
      recordAtomicHttpAudit(tx, request, requestContext, {
        action,
        targetType,
        targetId,
        ...(metadata ? { metadata } : {}),
      }),
    );
  }

  describe("login.success audit", () => {
    it("emits login.success on successful login", async () => {
      await clearAudits();

      const response = await ctx.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: {
          username: adminUsername,
          password: "audit-pass-1",
        },
      });
      expect(response.statusCode).toBe(200);

      await waitForAudit();
      const rows = await readAuditsForActor(adminId);
      const successRows = rows.filter((r) => r.action === "login.success");
      expect(successRows).toHaveLength(1);
      expect(successRows[0]!.actorId).toBe(adminId);
      expect(successRows[0]!.targetType).toBe("user");
      expect(successRows[0]!.targetId).toBe(adminId);
      expect(successRows[0]!.metadata).toHaveProperty("requestId");
      expect(successRows[0]!.metadata).not.toHaveProperty("username");
    });
  });

  describe("login.failure audit", () => {
    it("emits login.failure when password is wrong", async () => {
      await clearAudits();

      const response = await ctx.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: {
          username: adminUsername,
          password: "wrong-password",
        },
      });
      expect(response.statusCode).toBe(401);

      await waitForAudit(
        async () => (await readAuditsForTarget(adminId)).length >= 1,
      );
      const rows = await readAuditsForTarget(adminId);
      const failures = rows.filter((r) => r.action === "login.failure");
      expect(failures).toHaveLength(1);
      expect(failures[0]!.targetType).toBe("login");
      expect(failures[0]!.metadata).toMatchObject({
        reason: "invalid_password",
      });
      expect(failures[0]!.metadata).not.toHaveProperty("username");
    });

    it("emits login.failure when user is unknown", async () => {
      const marker = `nobody-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      await ctx.db
        .delete(schema.auditLogs)
        .where(eq(schema.auditLogs.targetId, "anonymous"));

      const response = await ctx.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: {
          username: marker,
          password: "whatever",
        },
      });
      expect(response.statusCode).toBe(401);

      await waitForAudit(
        async () => (await readAuditsForTarget("anonymous")).length > 0,
      );
      const rows = await readAuditsForTarget("anonymous");
      const failures = rows.filter((r) => r.action === "login.failure");
      expect(failures).toHaveLength(1);
      expect(failures[0]!.metadata).toMatchObject({ reason: "unknown_user" });
      expect(failures[0]!.metadata).not.toHaveProperty("username");
    });
  });

  describe("logout audit", () => {
    it("emits logout audit when authenticated user logs out", async () => {
      await clearAudits();

      const response = await ctx.app.inject({
        method: "POST",
        url: "/api/auth/logout",
        cookies: { "auth-token": adminToken },
      });
      expect(response.statusCode).toBe(204);

      await waitForAudit();
      const rows = await readAuditsForActor(adminId);
      const logouts = rows.filter((r) => r.action === "logout");
      expect(logouts).toHaveLength(1);
      expect(logouts[0]!.actorId).toBe(adminId);
      expect(logouts[0]!.targetType).toBe("user");
      expect(logouts[0]!.targetId).toBe(adminId);

      // #325: this logout durably advanced the admin's credential epoch, so
      // the pre-logout adminToken is revoked for later tests in this
      // describe. Re-login and refresh the module-level token.
      const relogin = await ctx.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: {
          username: adminUsername,
          password: "audit-pass-1",
        },
      });
      expect(relogin.statusCode).toBe(200);
      const refreshed = extractCookieValue(relogin.headers["set-cookie"] ?? "");
      if (refreshed) {
        adminToken = refreshed;
      }
    });

    it("does NOT emit logout audit when called without authentication", async () => {
      await clearAudits();

      const response = await ctx.app.inject({
        method: "POST",
        url: "/api/auth/logout",
      });
      expect(response.statusCode).toBe(204);

      await waitForAudit();
      const rows = await readAuditsForActor(adminId);
      const logouts = rows.filter((r) => r.action === "logout");
      expect(logouts).toHaveLength(0);
    });
  });

  describe("GET /api/admin/audit-logs", () => {
    it("returns paginated audit logs for Admin", async () => {
      await clearAudits();
      for (let i = 0; i < 3; i += 1) {
        await ctx.app.inject({
          method: "POST",
          url: "/api/auth/login",
          payload: {
            username: adminUsername,
            password: "audit-pass-1",
          },
        });
      }
      await waitForAudit();

      const response = await ctx.app.inject({
        method: "GET",
        url: "/api/admin/audit-logs",
        cookies: { "auth-token": adminToken },
      });
      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body).toMatchObject({ items: expect.any(Array) });
      // nextCursor is null on the last page (fewer rows than limit) or an
      // opaque string when more rows remain.
      expect(
        body.nextCursor === null || typeof body.nextCursor === "string",
      ).toBe(true);
      expect(body.items.length).toBeGreaterThanOrEqual(3);
      const ours = body.items.filter(
        (i: { actorId: string }) => i.actorId === adminId,
      );
      expect(ours.length).toBeGreaterThanOrEqual(3);
      expect(body.items[0]).toMatchObject({
        id: expect.any(String),
        organizationId: orgId,
        actorId: expect.any(String),
        action: expect.any(String),
        targetType: expect.any(String),
        targetId: expect.any(String),
        metadata: expect.any(Object),
        createdAt: expect.any(String),
      });
    });

    it("filters by action query param", async () => {
      await clearAudits();
      for (let i = 0; i < 2; i += 1) {
        await ctx.app.inject({
          method: "POST",
          url: "/api/auth/login",
          payload: {
            username: adminUsername,
            password: "audit-pass-1",
          },
        });
      }
      await ctx.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: {
          username: adminUsername,
          password: "nope",
        },
      });
      await waitForAudit();

      const response = await ctx.app.inject({
        method: "GET",
        url: "/api/admin/audit-logs?action=login.success",
        cookies: { "auth-token": adminToken },
      });
      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(
        body.items.every(
          (item: { action: string }) => item.action === "login.success",
        ),
      ).toBe(true);
      const ours = body.items.filter(
        (i: { actorId: string }) => i.actorId === adminId,
      );
      expect(ours.length).toBe(2);
    });

    it("filters by targetType query param", async () => {
      await clearAudits();
      const fakeReq = {
        id: "t",
        ip: "127.0.0.1",
        headers: { "user-agent": "vitest" },
      } as unknown as FastifyRequest;
      const examTarget = crypto.randomUUID();
      const userTarget = crypto.randomUUID();
      await writeTransactionalAudit(
        fakeReq,
        {
          actorId: adminId,
          organizationId: orgId,
          role: "Admin",
          permissions: [],
          sessionId: "test",
        },
        "exam.publish",
        "exam",
        examTarget,
      );
      await writeTransactionalAudit(
        fakeReq,
        {
          actorId: adminId,
          organizationId: orgId,
          role: "Admin",
          permissions: [],
          sessionId: "test",
        },
        "user.create",
        "user",
        userTarget,
      );
      await waitForAudit(
        async () => (await readAuditsForTarget(examTarget)).length >= 1,
      );
      await waitForAudit(
        async () => (await readAuditsForTarget(userTarget)).length >= 1,
      );

      const response = await ctx.app.inject({
        method: "GET",
        url: "/api/admin/audit-logs?targetType=exam",
        cookies: { "auth-token": adminToken },
      });
      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(
        body.items.every(
          (item: { targetType: string }) => item.targetType === "exam",
        ),
      ).toBe(true);
      expect(
        body.items.some((i: { targetId: string }) => i.targetId === examTarget),
      ).toBe(true);
      expect(
        body.items.some((i: { targetId: string }) => i.targetId === userTarget),
      ).toBe(false);
    });

    it("filters by inclusive date range (from / to)", async () => {
      await clearAudits();
      const t0 = "2026-01-01T00:00:00.000Z";
      const t1 = "2026-02-01T00:00:00.000Z";
      const t2 = "2026-03-01T00:00:00.000Z";
      const t3 = "2026-04-01T00:00:00.000Z";
      const markers: Record<string, string> = {};
      for (const [tag, ts] of Object.entries({ t0, t1, t2, t3 })) {
        const targetId = `range-${tag}-${crypto.randomUUID()}`;
        markers[tag] = targetId;
        await ctx.db.insert(schema.auditLogs).values({
          id: crypto.randomUUID(),
          organizationId: orgId,
          actorId: adminId,
          action: `range.${tag}`,
          targetType: "range_test",
          targetId,
          metadata: { requestId: "t" },
          createdAt: new Date(ts),
        });
      }

      // Filter by targetType=range_test so these queries only see the 4
      // rows this test created — not residual audit rows from other test
      // files sharing the worker database (default pageSize=20 would
      // paginate the range markers out otherwise).
      // from = t1: excludes t0.
      const fromRes = await ctx.app.inject({
        method: "GET",
        url: `/api/admin/audit-logs?targetType=range_test&from=${encodeURIComponent(t1)}`,
        cookies: { "auth-token": adminToken },
      });
      expect(fromRes.statusCode).toBe(200);
      const fromBody = fromRes.json();
      expect(
        fromBody.items.some(
          (i: { targetId: string }) => i.targetId === markers.t0,
        ),
      ).toBe(false);
      expect(
        fromBody.items.some(
          (i: { targetId: string }) => i.targetId === markers.t1,
        ),
      ).toBe(true);

      // to = t2: excludes t3.
      const toRes = await ctx.app.inject({
        method: "GET",
        url: `/api/admin/audit-logs?targetType=range_test&to=${encodeURIComponent(t2)}`,
        cookies: { "auth-token": adminToken },
      });
      expect(toRes.statusCode).toBe(200);
      const toBody = toRes.json();
      expect(
        toBody.items.some(
          (i: { targetId: string }) => i.targetId === markers.t2,
        ),
      ).toBe(true);
      expect(
        toBody.items.some(
          (i: { targetId: string }) => i.targetId === markers.t3,
        ),
      ).toBe(false);

      // from=t1, to=t2: only t1 and t2.
      const bothRes = await ctx.app.inject({
        method: "GET",
        url: `/api/admin/audit-logs?targetType=range_test&from=${encodeURIComponent(t1)}&to=${encodeURIComponent(t2)}`,
        cookies: { "auth-token": adminToken },
      });
      expect(bothRes.statusCode).toBe(200);
      const bothBody = bothRes.json();
      expect(
        bothBody.items.some(
          (i: { targetId: string }) => i.targetId === markers.t1,
        ),
      ).toBe(true);
      expect(
        bothBody.items.some(
          (i: { targetId: string }) => i.targetId === markers.t2,
        ),
      ).toBe(true);
      expect(
        bothBody.items.some(
          (i: { targetId: string }) => i.targetId === markers.t0,
        ),
      ).toBe(false);
      expect(
        bothBody.items.some(
          (i: { targetId: string }) => i.targetId === markers.t3,
        ),
      ).toBe(false);
    });

    it("supports keyset cursor pagination without overlap or skip", async () => {
      await clearAudits();
      // Five rows with distinct, deterministic timestamps so the (created_at,
      // id) ordering is fully controlled.
      for (let i = 0; i < 5; i += 1) {
        await ctx.db.insert(schema.auditLogs).values({
          id: crypto.randomUUID(),
          organizationId: orgId,
          actorId: adminId,
          action: "cursor.marker",
          targetType: "cursor_test",
          targetId: `cursor-${i}`,
          metadata: { requestId: "t" },
          createdAt: new Date(Date.UTC(2026, 0, i + 1, 12, 0, 0, 0)),
        });
      }

      const page = async (cursor?: string) => {
        const qs = `targetType=cursor_test&limit=2${
          cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""
        }`;
        const res = await ctx.app.inject({
          method: "GET",
          url: `/api/admin/audit-logs?${qs}`,
          cookies: { "auth-token": adminToken },
        });
        expect(res.statusCode).toBe(200);
        return res.json() as {
          items: Array<{ targetId: string }>;
          nextCursor: string | null;
        };
      };

      const p1 = await page();
      expect(p1.items).toHaveLength(2);
      expect(typeof p1.nextCursor).toBe("string");
      const p2 = await page(p1.nextCursor ?? undefined);
      expect(p2.items).toHaveLength(2);
      const p3 = await page(p2.nextCursor ?? undefined);
      expect(p3.items).toHaveLength(1);
      expect(p3.nextCursor).toBeNull();

      const ids = [...p1.items, ...p2.items, ...p3.items].map(
        (i) => i.targetId,
      );
      expect(new Set(ids).size).toBe(5);
    });

    it("keeps µs-distinct rows inside one millisecond across pages (no sub-ms drop)", async () => {
      await clearAudits();
      // Both rows share the millisecond `...123`; they differ only in sub-ms
      // µs digits. JS Date cannot carry µs, so the instants are planted as
      // SQL literals — the same shape the DB defaultNow() clock produces.
      // #877: the cursor position must survive the walk at full µs precision
      // or the continuation page drops the row inside the boundary ms.
      for (const [tag, instant] of [
        ["cursor-us-1", "2026-06-01T12:00:00.123456Z"],
        ["cursor-us-0", "2026-06-01T12:00:00.123123Z"],
      ] as const) {
        await ctx.db.insert(schema.auditLogs).values({
          id: crypto.randomUUID(),
          organizationId: orgId,
          actorId: adminId,
          action: "cursor.us",
          targetType: "cursor_us_test",
          targetId: tag,
          metadata: {},
          createdAt: sql`${instant}::timestamptz`,
        });
      }

      const page = async (cursor?: string) => {
        const qs = `targetType=cursor_us_test&limit=1${
          cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""
        }`;
        const res = await ctx.app.inject({
          method: "GET",
          url: `/api/admin/audit-logs?${qs}`,
          cookies: { "auth-token": adminToken },
        });
        expect(res.statusCode).toBe(200);
        return res.json() as {
          items: Array<{ targetId: string }>;
          nextCursor: string | null;
        };
      };

      const p1 = await page();
      expect(p1.items.map((i) => i.targetId)).toEqual(["cursor-us-1"]);
      expect(typeof p1.nextCursor).toBe("string");
      const p2 = await page(p1.nextCursor ?? undefined);
      expect(p2.items.map((i) => i.targetId)).toEqual(["cursor-us-0"]);
      expect(p2.nextCursor).toBeNull();
    });

    it("rejects a malformed cursor with 400 INVALID_CURSOR", async () => {
      const response = await ctx.app.inject({
        method: "GET",
        url: "/api/admin/audit-logs?cursor=garbage",
        cookies: { "auth-token": adminToken },
      });
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe("INVALID_CURSOR");

      // A stale-version cursor (v2 carried a ms-truncated position) decodes
      // to null too: the client gets 400 and restarts at page 1 instead of
      // resuming with a lossy position (#877).
      const stale = await ctx.app.inject({
        method: "GET",
        url: `/api/admin/audit-logs?cursor=${encodeURIComponent(
          `v2|2026-08-30T10:00:00.000Z|2026-08-30T09:36:21.000Z|${crypto.randomUUID()}`,
        )}`,
        cookies: { "auth-token": adminToken },
      });
      expect(stale.statusCode).toBe(400);
      expect(stale.json().error.code).toBe("INVALID_CURSOR");
    });

    it("freezes the audit window: rows written after page 1 stay invisible to later pages and a snapshot export", async () => {
      await clearAudits();
      for (let i = 0; i < 4; i += 1) {
        await ctx.db.insert(schema.auditLogs).values({
          id: crypto.randomUUID(),
          organizationId: orgId,
          actorId: adminId,
          action: "snapshot.marker",
          targetType: "snapshot_test",
          targetId: `snapshot-${i}`,
          metadata: {},
          createdAt: new Date(Date.UTC(2026, 0, i + 1, 12, 0, 0, 0)),
        });
      }

      const windowEnd = encodeURIComponent("2026-01-05T12:00:00.000Z");
      const page1 = await ctx.app.inject({
        method: "GET",
        url: `/api/admin/audit-logs?targetType=snapshot_test&limit=2&to=${windowEnd}`,
        cookies: { "auth-token": adminToken },
      });
      expect(page1.statusCode).toBe(200);
      const p1 = page1.json() as {
        items: Array<{ targetId: string }>;
        nextCursor: string | null;
        snapshotTo: string;
      };
      expect(p1.items.map((i) => i.targetId)).toEqual([
        "snapshot-3",
        "snapshot-2",
      ]);
      // The caller's `to` filter IS the first page's snapshot bound.
      expect(p1.snapshotTo).toBe("2026-01-05T12:00:00.000Z");

      // A row written after the window opened — a fixed PAST instant one
      // second beyond the bound, so the proof never depends on test speed.
      await ctx.db.insert(schema.auditLogs).values({
        id: crypto.randomUUID(),
        organizationId: orgId,
        actorId: adminId,
        action: "snapshot.marker",
        targetType: "snapshot_test",
        targetId: "snapshot-late",
        metadata: {},
        createdAt: new Date("2026-01-05T12:00:01.000Z"),
      });

      // Continuation page: the cursor owns the snapshot — no `to` is sent
      // and the late row must not leak in.
      const page2 = await ctx.app.inject({
        method: "GET",
        url: `/api/admin/audit-logs?targetType=snapshot_test&limit=2&cursor=${encodeURIComponent(p1.nextCursor!)}`,
        cookies: { "auth-token": adminToken },
      });
      expect(page2.statusCode).toBe(200);
      const p2 = page2.json() as {
        items: Array<{ targetId: string }>;
        nextCursor: string | null;
        snapshotTo: string;
      };
      expect(p2.items.map((i) => i.targetId)).toEqual([
        "snapshot-1",
        "snapshot-0",
      ]);
      expect(p2.snapshotTo).toBe(p1.snapshotTo);

      // Export bound to the SAME window: no late row.
      const boundExport = await ctx.app.inject({
        method: "GET",
        url: `/api/admin/audit-logs/export?targetType=snapshot_test&snapshotTo=${encodeURIComponent(p1.snapshotTo)}`,
        cookies: { "auth-token": adminToken },
      });
      expect(boundExport.statusCode).toBe(200);
      expect(boundExport.body).toContain("snapshot-0");
      expect(boundExport.body).not.toContain("snapshot-late");

      // A FRESH export window (no snapshotTo) does see the late row — the
      // bound, not the filter, is what hid it above.
      const freshExport = await ctx.app.inject({
        method: "GET",
        url: "/api/admin/audit-logs/export?targetType=snapshot_test",
        cookies: { "auth-token": adminToken },
      });
      expect(freshExport.statusCode).toBe(200);
      expect(freshExport.body).toContain("snapshot-late");
    });

    it("filters by actorId query param", async () => {
      await clearAudits();
      const fakeReq = {
        id: "t",
        ip: "127.0.0.1",
        headers: { "user-agent": "vitest" },
      } as unknown as FastifyRequest;
      const actorTarget = crypto.randomUUID();
      await writeTransactionalAudit(
        fakeReq,
        {
          actorId: adminId,
          organizationId: orgId,
          role: "Admin",
          permissions: [],
          sessionId: "test",
        },
        "user.role_changed",
        "user",
        actorTarget,
      );
      await waitForAudit(
        async () => (await readAuditsForTarget(actorTarget)).length >= 1,
      );

      const response = await ctx.app.inject({
        method: "GET",
        url: `/api/admin/audit-logs?actorId=${adminId}&targetType=user`,
        cookies: { "auth-token": adminToken },
      });
      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(
        body.items.every(
          (item: { actorId: string }) => item.actorId === adminId,
        ),
      ).toBe(true);
      expect(
        body.items.some(
          (i: { targetId: string }) => i.targetId === actorTarget,
        ),
      ).toBe(true);
    });
  });

  describe("GET /api/admin/audit-log/actions", () => {
    it("requires authentication", async () => {
      const response = await ctx.app.inject({
        method: "GET",
        url: "/api/admin/audit-log/actions",
      });
      expect(response.statusCode).toBe(401);
    });

    it("returns only ACTIVE actions with their policy facts", async () => {
      const response = await ctx.app.inject({
        method: "GET",
        url: "/api/admin/audit-log/actions",
        cookies: { "auth-token": adminToken },
      });
      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(Array.isArray(body.actions)).toBe(true);
      const actions = body.actions.map((a: { action: string }) => a.action);
      // #297 identity actions are present (the stale hardcoded dropdown
      // regression this projection kills).
      expect(actions).toContain("user.invited");
      expect(actions).toContain("user.invitation_revoked");
      expect(actions).toContain("auth.password_reset_requested");
      // The #298 export action is present.
      expect(actions).toContain("audit_log.exported");
      // Deprecated actions are excluded.
      expect(actions).not.toContain("attempt.saveAnswer");
      expect(actions).not.toContain("attempt.start");
      // Every entry carries the canonical policy facts.
      expect(body.actions[0]).toMatchObject({
        action: expect.any(String),
        durability: expect.any(String),
        obligation: expect.any(String),
        frequency: expect.any(String),
      });
    });
  });

  describe("GET /api/admin/audit-logs/export", () => {
    it("exports matching rows as CSV and audits audit_log.exported", async () => {
      await clearAudits();
      for (let i = 0; i < 2; i += 1) {
        await ctx.db.insert(schema.auditLogs).values({
          id: crypto.randomUUID(),
          organizationId: orgId,
          actorId: adminId,
          action: "export.marker",
          targetType: "export_test",
          targetId: `export-${i}`,
          metadata: { requestId: "req-123" },
          createdAt: new Date("2026-05-01T00:00:00.000Z"),
        });
      }

      const response = await ctx.app.inject({
        method: "GET",
        url: "/api/admin/audit-logs/export?targetType=export_test",
        cookies: { "auth-token": adminToken },
      });
      expect(response.statusCode).toBe(200);
      const text = response.body;
      // UTF-8 BOM + formula-injection-safe CSV.
      expect(text.startsWith("\uFEFF")).toBe(true);
      expect(text).toContain("时间");
      expect(text).toContain("export.marker");
      expect(text).toContain("req-123");
      // The export itself is audited under audit_log.exported, org-scoped.
      const rows = await ctx.db
        .select()
        .from(schema.auditLogs)
        .where(eq(schema.auditLogs.action, "audit_log.exported"));
      const exported = rows.find((r) => r.targetId === orgId);
      expect(exported).toBeDefined();
      expect(exported!.actorId).toBe(adminId);
      expect(exported!.metadata).toMatchObject({
        format: "csv",
        rowCount: 2,
      });
    });

    // PR-A: request and operation identity project into SEPARATE columns by
    // metadata KEY, never by value shape. A historical system row that stored
    // its operationId under metadata.requestId (the pre-PR-A writer) keeps
    // rendering under 请求ID — the export must not reclassify historical
    // values by their UUID/req-* format.
    it("projects request and operation identity into separate columns without reclassifying historical rows", async () => {
      await clearAudits();
      const historicalOperationId = crypto.randomUUID();
      const operationId = crypto.randomUUID();
      await ctx.db.insert(schema.auditLogs).values([
        {
          id: crypto.randomUUID(),
          organizationId: orgId,
          actorId: adminId,
          action: "export.marker",
          targetType: "export_identity_test",
          targetId: "historical-system",
          metadata: { requestId: historicalOperationId },
          createdAt: new Date("2026-05-01T00:00:00.000Z"),
        },
        {
          id: crypto.randomUUID(),
          organizationId: orgId,
          actorId: adminId,
          action: "export.marker",
          targetType: "export_identity_test",
          targetId: "system-delivery",
          metadata: { operationId },
          createdAt: new Date("2026-05-01T00:00:01.000Z"),
        },
        {
          id: crypto.randomUUID(),
          organizationId: orgId,
          actorId: adminId,
          action: "export.marker",
          targetType: "export_identity_test",
          targetId: "http-request",
          metadata: { requestId: "req-4" },
          createdAt: new Date("2026-05-01T00:00:02.000Z"),
        },
      ]);

      const response = await ctx.app.inject({
        method: "GET",
        url: "/api/admin/audit-logs/export?targetType=export_identity_test",
        cookies: { "auth-token": adminToken },
      });
      expect(response.statusCode).toBe(200);

      const lines = response.body.replace(/^\uFEFF/, "").split("\n");
      const header = lines[0]!.split(",");
      const requestCol = header.indexOf("请求ID");
      const operationCol = header.indexOf("操作ID");
      expect(requestCol).toBeGreaterThanOrEqual(0);
      expect(operationCol).toBeGreaterThanOrEqual(0);
      expect(operationCol).not.toBe(requestCol);

      const rowFor = (targetId: string): string[] => {
        const line = lines.find((l: string) => l.includes(targetId));
        expect(line, `row for ${targetId}`).toBeTruthy();
        return line!.split(",");
      };

      // Historical system value keeps rendering under 请求ID.
      const historical = rowFor("historical-system");
      expect(historical[requestCol]).toBe(historicalOperationId);
      expect(historical[operationCol]).toBe("");
      // New system rows expose the operationId under its own column only.
      const systemRow = rowFor("system-delivery");
      expect(systemRow[operationCol]).toBe(operationId);
      expect(systemRow[requestCol]).toBe("");
      // HTTP request identity stays untouched in 请求ID.
      const httpRequest = rowFor("http-request");
      expect(httpRequest[requestCol]).toBe("req-4");
      expect(httpRequest[operationCol]).toBe("");
    });

    // 30s budget (#858): the contract under test IS the volume — 10,001
    // inserted rows plus the server fetching limit+1 rows to refuse — and
    // that deterministic fixture cost exceeded the default 5s testTimeout on
    // all five CI API-coverage lanes (5010–5487ms) under 4-workers-on-2-cores
    // contention. Same per-test guardrail class as admissions/publishResults
    // durability tests; the assertions themselves are deterministic.
    it("refuses an export that exceeds the server row cap instead of truncating", async () => {
      await clearAudits();
      // The cap is server-owned (no client `limit` parameter), so this proof
      // runs against the real AUDIT_EXPORT_MAX_ROWS constant.
      const rows = Array.from(
        { length: AUDIT_EXPORT_MAX_ROWS + 1 },
        (_, i) => ({
          id: crypto.randomUUID(),
          organizationId: orgId,
          actorId: adminId,
          action: "export.marker",
          targetType: "export_cap_test",
          targetId: `cap-${i}`,
          metadata: {},
          createdAt: new Date("2026-05-02T00:00:00.000Z"),
        }),
      );
      for (let i = 0; i < rows.length; i += 500) {
        await ctx.db.insert(schema.auditLogs).values(rows.slice(i, i + 500));
      }
      const response = await ctx.app.inject({
        method: "GET",
        url: "/api/admin/audit-logs/export?targetType=export_cap_test",
        cookies: { "auth-token": adminToken },
      });
      expect(response.statusCode).toBe(409);
      expect(response.json().error.code).toBe("EXPORT_EXCEEDS_LIMIT");
      expect(response.json().error.details).toMatchObject({
        maxRows: AUDIT_EXPORT_MAX_ROWS,
      });
    }, 30_000);
  });

  describe("SuperAdmin cross-org metadata", () => {
    it("transactional audit captures actorOrganizationId when ctx acts cross-org", async () => {
      await clearAudits();
      const otherOrgId = crypto.randomUUID();
      const otherSlug = `audit-other-${otherOrgId.slice(0, 8)}`;
      const nowTs = new Date();
      await ctx.db.insert(schema.organizations).values({
        id: otherOrgId,
        name: "Audit Other Org",
        displayName: "Audit Other Org",
        slug: otherSlug,
        createdAt: nowTs,
        updatedAt: nowTs,
      });
      const targetId = crypto.randomUUID();

      const fakeRequest = {
        id: "test-req-id",
        ip: "127.0.0.1",
        headers: { "user-agent": "vitest" },
      } as unknown as FastifyRequest;

      try {
        await writeTransactionalAudit(
          fakeRequest,
          {
            actorId: adminId,
            organizationId: orgId,
            targetOrganizationId: otherOrgId,
            role: "Admin",
            permissions: [],
            sessionId: "test",
          },
          "user.role_changed",
          "exam",
          targetId,
          { oldRole: "Admin", newRole: "Candidate" },
        );

        await waitForAudit(
          async () => (await readAuditsForTarget(targetId)).length >= 1,
        );

        const rows = await ctx.db
          .select()
          .from(schema.auditLogs)
          .where(eq(schema.auditLogs.targetId, targetId));
        expect(rows.length).toBe(1);
        expect(rows[0]!.organizationId).toBe(orgId);
        expect(rows[0]!.metadata).toMatchObject({
          oldRole: "Admin",
          newRole: "Candidate",
          actorOrganizationId: orgId,
        });
        expect(rows[0]!.metadata).not.toHaveProperty("targetOrganizationId");
      } finally {
        await ctx.db
          .delete(schema.auditLogs)
          .where(eq(schema.auditLogs.targetId, targetId));
        await cleanupOrganizationTestData(ctx.db, otherOrgId);
      }
    });

    it("transactional audit omits actorOrganizationId for the actor org", async () => {
      await clearAudits();
      const targetId2 = crypto.randomUUID();

      const fakeRequest = {
        id: "test-req-id-2",
        ip: "127.0.0.1",
        headers: { "user-agent": "vitest" },
      } as unknown as FastifyRequest;

      await writeTransactionalAudit(
        fakeRequest,
        {
          actorId: adminId,
          organizationId: orgId,
          targetOrganizationId: orgId,
          role: "Admin",
          permissions: [],
          sessionId: "test",
        },
        "exam.publish",
        "course",
        targetId2,
      );

      await waitForAudit();
      const rows = await ctx.db
        .select()
        .from(schema.auditLogs)
        .where(eq(schema.auditLogs.targetId, targetId2));
      expect(rows.length).toBe(1);
      expect(rows[0]!.metadata).not.toHaveProperty("actorOrganizationId");
      expect(rows[0]!.metadata).not.toHaveProperty("targetOrganizationId");
    });

    it("transactional audit includes requestId from request.id", async () => {
      await clearAudits();
      const targetId3 = crypto.randomUUID();
      const testRequestId = crypto.randomUUID();

      const fakeRequest = {
        id: testRequestId,
        ip: "127.0.0.1",
        headers: { "user-agent": "vitest" },
      } as unknown as FastifyRequest;

      await writeTransactionalAudit(
        fakeRequest,
        {
          actorId: adminId,
          organizationId: orgId,
          targetOrganizationId: orgId,
          role: "Admin",
          permissions: [],
          sessionId: "test",
        },
        "exam.publish",
        "exam",
        targetId3,
      );

      await waitForAudit(async () => {
        const rows = await ctx.db
          .select()
          .from(schema.auditLogs)
          .where(eq(schema.auditLogs.targetId, targetId3));
        return rows.length > 0;
      });

      const rows = await ctx.db
        .select()
        .from(schema.auditLogs)
        .where(eq(schema.auditLogs.targetId, targetId3));
      expect(rows.length).toBe(1);
      expect(rows[0]!.metadata).toHaveProperty("requestId");
      expect(rows[0]!.metadata.requestId).toBe(testRequestId);
    });
  });

  describe("candidate actor display names (ADR-031 D2.5)", () => {
    const TARGET_TYPE = "candidate_actor_display";
    const NOW = new Date("2026-01-01T00:00:00.000Z");
    let boundProfileId: string;
    let snapshotProfileId: string;
    let ambiguousProfileId: string;
    let examA: string;
    let examB: string;
    let courseId: string;
    let boundUserId: string;

    function actorIdFor(profileId: string): string {
      return `candidate:${profileId}`;
    }

    beforeAll(async () => {
      courseId = crypto.randomUUID();
      await ctx.db.insert(schema.courses).values({
        id: courseId,
        organizationId: orgId,
        name: "Audit Candidate Display Course",
        code: `ACD-${courseId.slice(0, 8)}`,
        description: "",
        createdAt: NOW,
        updatedAt: NOW,
      });
      const examValues = (id: string, title: string) => ({
        id,
        organizationId: orgId,
        title,
        description: "",
        courseId,
        status: "open" as const,
        timingMode: "timed_window" as const,
        durationMinutes: 60,
        openAt: new Date(NOW.getTime() - 86_400_000),
        closeAt: new Date(NOW.getTime() + 86_400_000),
        passingScore: 60,
        totalScore: 100,
        questionSelectionMode: "manual" as const,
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
          batchSize: 10,
          batchInterval: 3,
          restrictIp: false,
          requireLockdown: false,
          showResultImmediately: true,
        },
        retakePolicy: "unlimited" as const,
        scoreStrategy: "highest" as const,
        maxAttempts: 1,
        createdAt: NOW,
        updatedAt: NOW,
      });
      examA = crypto.randomUUID();
      examB = crypto.randomUUID();
      await ctx.db
        .insert(schema.exams)
        .values([
          examValues(examA, "Audit Display Exam A"),
          examValues(examB, "Audit Display Exam B"),
        ]);

      boundUserId = crypto.randomUUID();
      await ctx.db.insert(schema.users).values({
        id: boundUserId,
        organizationId: orgId,
        username: `audit-display-${boundUserId}`,
        passwordHash: "hash",
        name: "审计绑定账号",
        role: "Candidate",
        isActive: true,
        createdAt: NOW,
        updatedAt: NOW,
      });

      boundProfileId = crypto.randomUUID();
      snapshotProfileId = crypto.randomUUID();
      ambiguousProfileId = crypto.randomUUID();
      await ctx.db.insert(schema.candidateProfiles).values([
        {
          id: boundProfileId,
          organizationId: orgId,
          userId: boundUserId,
          fields: {},
          source: "account",
          createdAt: NOW,
          updatedAt: NOW,
        },
        {
          id: snapshotProfileId,
          organizationId: orgId,
          userId: null,
          fields: {},
          source: "roster",
          createdAt: NOW,
          updatedAt: NOW,
        },
        {
          id: ambiguousProfileId,
          organizationId: orgId,
          userId: null,
          fields: {},
          source: "roster",
          createdAt: NOW,
          updatedAt: NOW,
        },
      ]);

      const rosterEntry = (
        examId: string,
        candidateProfileId: string,
        registrationKey: string,
        snapshotName: string,
      ) => ({
        id: crypto.randomUUID(),
        organizationId: orgId,
        examId,
        registrationKey,
        snapshot: { name: snapshotName },
        candidateProfileId,
        status: "claimed" as const,
        revokedAt: null,
        createdAt: NOW,
        updatedAt: NOW,
      });
      await ctx.db
        .insert(schema.examRosterEntries)
        .values([
          rosterEntry(
            examA,
            snapshotProfileId,
            `audit-snapshot-${snapshotProfileId}`,
            "审计冻结快照",
          ),
          rosterEntry(
            examA,
            ambiguousProfileId,
            `audit-ambiguous-a-${ambiguousProfileId}`,
            "审计歧义快照甲",
          ),
          rosterEntry(
            examB,
            ambiguousProfileId,
            `audit-ambiguous-b-${ambiguousProfileId}`,
            "审计歧义快照乙",
          ),
        ]);

      await ctx.db.insert(schema.auditLogs).values(
        [boundProfileId, snapshotProfileId, ambiguousProfileId].map(
          (profileId) => ({
            id: crypto.randomUUID(),
            organizationId: orgId,
            actorId: actorIdFor(profileId),
            action: "admission.credential.issue",
            targetType: TARGET_TYPE,
            targetId: crypto.randomUUID(),
            metadata: {},
            createdAt: NOW,
          }),
        ),
      );
    });

    afterAll(async () => {
      await ctx.db
        .delete(schema.auditLogs)
        .where(eq(schema.auditLogs.targetType, TARGET_TYPE));
      await ctx.db
        .delete(schema.examRosterEntries)
        .where(
          and(
            eq(schema.examRosterEntries.organizationId, orgId),
            inArray(schema.examRosterEntries.examId, [examA, examB]),
          ),
        );
      await ctx.db
        .delete(schema.candidateProfiles)
        .where(
          inArray(schema.candidateProfiles.id, [
            boundProfileId,
            snapshotProfileId,
            ambiguousProfileId,
          ]),
        );
      await ctx.db
        .delete(schema.exams)
        .where(inArray(schema.exams.id, [examA, examB]));
      await ctx.db
        .delete(schema.courses)
        .where(eq(schema.courses.id, courseId));
      await ctx.db.delete(schema.users).where(eq(schema.users.id, boundUserId));
    });

    it("hydrates bound actors with the account name, single snapshots with the snapshot, and ambiguity with the placeholder", async () => {
      const response = await ctx.app.inject({
        method: "GET",
        url: `/api/admin/audit-logs?targetType=${TARGET_TYPE}&limit=100`,
        cookies: { "auth-token": adminToken },
      });
      expect(response.statusCode).toBe(200);
      const items = response.json().items as Array<{
        actorId: string;
        actorName: string | null;
      }>;
      const byActor = new Map(items.map((item) => [item.actorId, item]));

      const boundItem = byActor.get(actorIdFor(boundProfileId));
      expect(boundItem).toBeDefined();
      expect(boundItem!.actorName).toBe("审计绑定账号");

      const snapshotItem = byActor.get(actorIdFor(snapshotProfileId));
      expect(snapshotItem).toBeDefined();
      expect(snapshotItem!.actorName).toBe("审计冻结快照");

      const ambiguousItem = byActor.get(actorIdFor(ambiguousProfileId));
      expect(ambiguousItem).toBeDefined();
      expect(ambiguousItem!.actorName).toBe(CANDIDATE_DISPLAY_PLACEHOLDER);
      expect(ambiguousItem!.actorName).not.toBe("审计歧义快照甲");
      expect(ambiguousItem!.actorName).not.toBe("审计歧义快照乙");
    });
  });

  describe("issuer actor display names (ADR-031 D12 :1907-1910)", () => {
    const TARGET_TYPE = "issuer_actor_display";
    const NOW = new Date("2026-02-01T00:00:00.000Z");
    let resolvableIssuerId: string;
    let missingIssuerId: string;

    function issuerActorId(issuerId: string): string {
      return `issuer:${issuerId}`;
    }

    beforeAll(async () => {
      resolvableIssuerId = crypto.randomUUID();
      missingIssuerId = crypto.randomUUID();
      await ctx.db.insert(schema.externalIssuers).values({
        id: resolvableIssuerId,
        organizationId: orgId,
        issuerKey: `audit-issuer-${resolvableIssuerId.slice(0, 8)}`,
        displayName: "集成上游签发方",
        algorithm: "RS256",
        publicKey: "-----BEGIN PUBLIC KEY-----\nseed\n-----END PUBLIC KEY-----",
        keyFingerprint: "seed-fingerprint",
        status: "enabled",
        allowJit: false,
        createdAt: NOW,
        updatedAt: NOW,
      });
      await ctx.db.insert(schema.auditLogs).values(
        [resolvableIssuerId, missingIssuerId].map((issuerId) => ({
          id: crypto.randomUUID(),
          organizationId: orgId,
          actorId: issuerActorId(issuerId),
          action: "integration.jit.provision",
          targetType: TARGET_TYPE,
          targetId: crypto.randomUUID(),
          metadata: {},
          createdAt: NOW,
        })),
      );
    });

    afterAll(async () => {
      await ctx.db
        .delete(schema.auditLogs)
        .where(eq(schema.auditLogs.targetType, TARGET_TYPE));
      await ctx.db
        .delete(schema.externalIssuers)
        .where(eq(schema.externalIssuers.id, resolvableIssuerId));
    });

    it("renders issuer actors as display_name, keeps an explicit placeholder for an unresolvable issuer, and never leaks the raw UUID", async () => {
      const response = await ctx.app.inject({
        method: "GET",
        url: `/api/admin/audit-logs?targetType=${TARGET_TYPE}&limit=100`,
        cookies: { "auth-token": adminToken },
      });
      expect(response.statusCode).toBe(200);
      const items = response.json().items as Array<{
        actorId: string;
        actorName: string | null;
      }>;
      const byActor = new Map(items.map((item) => [item.actorId, item]));

      const resolvable = byActor.get(issuerActorId(resolvableIssuerId));
      expect(resolvable).toBeDefined();
      expect(resolvable!.actorName).toBe("集成上游签发方");

      // An unresolvable issuer still renders the ROW with an explicit
      // placeholder — never a dropped row, never the raw internal UUID
      // exposed as a display name (D12 :1907-1910).
      const missing = byActor.get(issuerActorId(missingIssuerId));
      expect(
        missing,
        "the row must not be dropped when the actor name does not resolve",
      ).toBeDefined();
      expect(missing!.actorName).not.toBeNull();
      expect(missing!.actorName).not.toContain(missingIssuerId);
      expect(missing!.actorName).not.toBe(issuerActorId(missingIssuerId));
    });

    it("projects the same issuer display names into the CSV export", async () => {
      const response = await ctx.app.inject({
        method: "GET",
        url: `/api/admin/audit-logs/export?targetType=${TARGET_TYPE}`,
        cookies: { "auth-token": adminToken },
      });
      expect(response.statusCode).toBe(200);
      expect(response.body).toContain("集成上游签发方");
    });
  });
});
