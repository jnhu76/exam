import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import {
  STANDARD_PRODUCT_CONFIGURATION,
  type AttemptStatus,
  type QuestionSnapshot,
} from "@exam/domain";
import type { TestContext } from "./testHelpers.js";
import { buildTestApp } from "./testHelpers.js";
import systemRoutes from "./system.js";
import { resetRuntimeConfigForTest } from "../config/runtimeConfig.js";
import { getProductCapabilityProjection } from "../product/compositionRoot.js";
import { heartbeatMetrics } from "../plugins/heartbeat.js";
import { deadlineScannerMetrics } from "../plugins/deadlineScanner.js";
import {
  emailOutbox,
  organizations,
  workerHeartbeats,
  schema,
} from "@exam/db/schema/pg";
import { eq, inArray, sql } from "drizzle-orm";
import { BOOTSTRAP_PENDING_MESSAGE } from "../workers/emailDeliveryWorker.js";

// Integrity-block test fixtures accumulate submitted-attempt rows that
// change the tenant-wide anomaly totals. Tracked IDs let an inner afterAll
// delete them in FK-safe order (entries → attempts → enrollments → profiles →
// exams → users → courses) so each test sees a clean baseline and the
// bounded-sample cap assertions are not perturbed by leftover state.
const seeded = {
  gradingEntryIds: [] as string[],
  attemptIds: [] as string[],
  enrollmentIds: [] as string[],
  candidateProfileIds: [] as string[],
  examIds: [] as string[],
  userIds: [] as string[],
  courseIds: [] as string[],
};

async function cleanupWorkerHeartbeats(db: TestContext["db"]) {
  await db
    .delete(workerHeartbeats)
    .where(eq(workerHeartbeats.workerName, "email-delivery"));
}

function restoreEmailEnabled(prevEnabled: string | undefined) {
  if (prevEnabled === undefined) {
    delete process.env.EMAIL_ENABLED;
  } else {
    process.env.EMAIL_ENABLED = prevEnabled;
  }
  resetRuntimeConfigForTest();
}

describe("system routes", () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await buildTestApp(systemRoutes);
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  describe("GET /system/health", () => {
    it("returns health metrics with correct shape", async () => {
      const res = await ctx.app.inject({
        method: "GET",
        url: "/api/system/health",
        cookies: { "auth-token": ctx.adminToken },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body).toHaveProperty("cpu");
      expect(body).toHaveProperty("memory");
      expect(body).toHaveProperty("dbResponseMs");
      expect(body).toHaveProperty("status");
      expect(typeof body.cpu).toBe("number");
      expect(typeof body.memory).toBe("number");
      expect(typeof body.dbResponseMs).toBe("number");
      expect(["ok", "degraded", "critical"]).toContain(body.status);
    });

    it("returns cpu between 0 and 100", async () => {
      const res = await ctx.app.inject({
        method: "GET",
        url: "/api/system/health",
        cookies: { "auth-token": ctx.adminToken },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.cpu).toBeGreaterThanOrEqual(0);
      expect(body.cpu).toBeLessThanOrEqual(100);
    });

    it("returns memory between 0 and 100", async () => {
      const res = await ctx.app.inject({
        method: "GET",
        url: "/api/system/health",
        cookies: { "auth-token": ctx.adminToken },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.memory).toBeGreaterThanOrEqual(0);
      expect(body.memory).toBeLessThanOrEqual(100);
    });

    it("returns dbResponseMs as non-negative number", async () => {
      const res = await ctx.app.inject({
        method: "GET",
        url: "/api/system/health",
        cookies: { "auth-token": ctx.adminToken },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.dbResponseMs).toBeGreaterThanOrEqual(0);
    });
  });

  describe("GET /system/dashboard", () => {
    it("returns dashboard stats with correct shape", async () => {
      const res = await ctx.app.inject({
        method: "GET",
        url: "/api/system/dashboard",
        cookies: { "auth-token": ctx.adminToken },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body).toHaveProperty("totalQuestions");
      expect(body).toHaveProperty("activeExams");
      expect(body).toHaveProperty("totalCandidates");
      expect(body).toHaveProperty("todayExams");
      expect(body).toHaveProperty("recentExams");
      expect(typeof body.totalQuestions).toBe("number");
      expect(typeof body.activeExams).toBe("number");
      expect(typeof body.totalCandidates).toBe("number");
      expect(typeof body.todayExams).toBe("number");
      expect(Array.isArray(body.recentExams)).toBe(true);
    });

    it("returns non-negative counts", async () => {
      const res = await ctx.app.inject({
        method: "GET",
        url: "/api/system/dashboard",
        cookies: { "auth-token": ctx.adminToken },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.totalQuestions).toBeGreaterThanOrEqual(0);
      expect(body.activeExams).toBeGreaterThanOrEqual(0);
      expect(body.totalCandidates).toBeGreaterThanOrEqual(0);
      expect(body.todayExams).toBeGreaterThanOrEqual(0);
      expect(Array.isArray(body.recentExams)).toBe(true);
    });
  });

  describe("GET /system/public-config", () => {
    it("returns deployment mode and features without authentication", async () => {
      const res = await ctx.app.inject({
        method: "GET",
        url: "/api/system/public-config",
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body).toHaveProperty("deploymentMode");
      expect(body.deploymentMode).toBe("singleTenant");
      expect(body).toHaveProperty("features");
      expect(body.features).toHaveProperty("apiReference");
      expect(body).toHaveProperty("apiReference");
      expect(body.apiReference).toHaveProperty("uiPath");
      expect(body.apiReference).toHaveProperty("specPath");
    });

    it("returns the canonical Standard product projection without authentication", async () => {
      const res = await ctx.app.inject({
        method: "GET",
        url: "/api/system/public-config",
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      // Equality with the composition root proves the route does not rebuild
      // a second capability list.
      expect(body.product).toEqual(getProductCapabilityProjection());
      expect(body.product).toEqual({
        revision: 1,
        presentation: "standard",
        enabled: [...STANDARD_PRODUCT_CONFIGURATION.enabled],
      });
      expect(Object.keys(body.product).sort()).toEqual([
        "enabled",
        "presentation",
        "revision",
      ]);
    });

    it("does not expose actor permission, exam policy or obligation state in the projection", async () => {
      const res = await ctx.app.inject({
        method: "GET",
        url: "/api/system/public-config",
      });

      expect(res.statusCode).toBe(200);
      const product = res.json().product;
      expect(product).not.toHaveProperty("permissions");
      expect(product).not.toHaveProperty("requireQueue");
      expect(product).not.toHaveProperty("attemptStatus");
      expect(product).not.toHaveProperty("pendingManual");
    });

    it("does not expose SuperAdmin / tenant switcher / multiTenant fields", async () => {
      const res = await ctx.app.inject({
        method: "GET",
        url: "/api/system/public-config",
      });

      expect(res.statusCode).toBe(200);
      const bodyText = res.body;
      expect(bodyText).not.toContain("exposeSuperAdmin");
      expect(bodyText).not.toContain("tenantSwitcher");
      expect(bodyText).not.toContain("superAdminConsole");
      expect(bodyText).not.toContain("multiTenant");
    });

    it("does not expose secrets in the response body", async () => {
      const res = await ctx.app.inject({
        method: "GET",
        url: "/api/system/public-config",
      });

      expect(res.statusCode).toBe(200);
      const bodyText = res.body;
      expect(bodyText).not.toContain("JWT_SECRET");
      expect(bodyText).not.toContain("DATABASE_URL");
      expect(bodyText).not.toContain("password");
    });
  });

  describe("GET /system/diagnostics", () => {
    it("returns diagnostics with correct shape for admin", async () => {
      const res = await ctx.app.inject({
        method: "GET",
        url: "/api/system/diagnostics",
        cookies: { "auth-token": ctx.adminToken },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();

      expect(body).toHaveProperty("version");
      expect(body).toHaveProperty("uptime");
      expect(body).toHaveProperty("dbLatency");
      expect(typeof body.version).toBe("string");
      expect(typeof body.uptime).toBe("number");
      expect(typeof body.dbLatency).toBe("number");
      expect(body.dbLatency).toBeGreaterThanOrEqual(0);

      /* Explicit assertion that diagnostics degrades cleanly when Redis is absent. The test app does not register the redis plugin (fastify.redis === undefined), so the route's `if (fastify.redis)` branch is false → connected:false, latencyMs:null. Guardrail: diagnostics never breaks when Redis is down. */
      expect(body).toHaveProperty("redisStatus");
      expect(body.redisStatus.connected).toBe(false);
      expect(body.redisStatus.latencyMs).toBeNull();

      expect(body).toHaveProperty("heartbeatStatus");
      expect(body.heartbeatStatus).toHaveProperty("interval");
      expect(body.heartbeatStatus).toHaveProperty("timeout");
      expect(body.heartbeatStatus).toHaveProperty("lastScanAt");
      expect(body.heartbeatStatus).toHaveProperty("disruptedCount");
      expect(typeof body.heartbeatStatus.interval).toBe("number");
      expect(typeof body.heartbeatStatus.timeout).toBe("number");
      expect(typeof body.heartbeatStatus.disruptedCount).toBe("number");
      expect(body.heartbeatStatus.disruptedCount).toBeGreaterThanOrEqual(0);

      expect(body).toHaveProperty("deadlineScannerStatus");
      expect(body.deadlineScannerStatus).toHaveProperty("interval");
      expect(body.deadlineScannerStatus).toHaveProperty("lastScanAt");
      expect(body.deadlineScannerStatus).toHaveProperty("autoSubmitCount");
      expect(typeof body.deadlineScannerStatus.interval).toBe("number");
      expect(typeof body.deadlineScannerStatus.autoSubmitCount).toBe("number");
      expect(body.deadlineScannerStatus.autoSubmitCount).toBeGreaterThanOrEqual(
        0,
      );

      expect(body).toHaveProperty("config");
      expect(body.config).toHaveProperty("heartbeatInterval");
      expect(body.config).toHaveProperty("heartbeatTimeout");
      expect(body.config).toHaveProperty("deadlineScanInterval");
      expect(typeof body.config.heartbeatInterval).toBe("number");
      expect(typeof body.config.heartbeatTimeout).toBe("number");
      expect(typeof body.config.deadlineScanInterval).toBe("number");
    });

    // #800 PR-D A4-F2: both scanners' failure counters must be exposed on the
    // diagnostics surface (deadline scanner accumulated failedCount; heartbeat
    // disruption + incident-reconciliation legs). Counters are in-memory
    // since process start and reset on restart — the response shape proves
    // exposure, not persistence.
    it("exposes failure counters for the deadline scanner and both heartbeat legs", async () => {
      const res = await ctx.app.inject({
        method: "GET",
        url: "/api/system/diagnostics",
        cookies: { "auth-token": ctx.adminToken },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();

      expect(typeof body.deadlineScannerStatus.failedCount).toBe("number");
      expect(body.deadlineScannerStatus.failedCount).toBeGreaterThanOrEqual(0);

      expect(typeof body.heartbeatStatus.failedCount).toBe("number");
      expect(body.heartbeatStatus.failedCount).toBeGreaterThanOrEqual(0);
      expect(
        typeof body.heartbeatStatus.incidentReconciliationFailedCount,
      ).toBe("number");
      expect(
        body.heartbeatStatus.incidentReconciliationFailedCount,
      ).toBeGreaterThanOrEqual(0);
    });

    // #886: consecutiveFailedTicks is a live read of the plugin metrics —
    // the route keeps no counter of its own. Non-zero values set directly on
    // the metrics (the counter authority) must come back verbatim, and a
    // changed value on the next read proves the projection re-reads the
    // metrics rather than caching or zero-filling. try/finally restores the
    // module-level counters for sibling tests.
    it("projects non-zero consecutiveFailedTicks live from the scanner metrics", async () => {
      const prevHeartbeat = heartbeatMetrics.consecutiveFailedTicks;
      const prevScanner = deadlineScannerMetrics.consecutiveFailedTicks;
      heartbeatMetrics.consecutiveFailedTicks = 2;
      deadlineScannerMetrics.consecutiveFailedTicks = 3;
      try {
        const first = await ctx.app.inject({
          method: "GET",
          url: "/api/system/diagnostics",
          cookies: { "auth-token": ctx.adminToken },
        });
        expect(first.statusCode).toBe(200);
        const firstBody = first.json();
        expect(firstBody.heartbeatStatus.consecutiveFailedTicks).toBe(2);
        expect(firstBody.deadlineScannerStatus.consecutiveFailedTicks).toBe(3);

        heartbeatMetrics.consecutiveFailedTicks = 5;
        deadlineScannerMetrics.consecutiveFailedTicks = 7;
        const second = await ctx.app.inject({
          method: "GET",
          url: "/api/system/diagnostics",
          cookies: { "auth-token": ctx.adminToken },
        });
        expect(second.statusCode).toBe(200);
        const secondBody = second.json();
        expect(secondBody.heartbeatStatus.consecutiveFailedTicks).toBe(5);
        expect(secondBody.deadlineScannerStatus.consecutiveFailedTicks).toBe(7);
      } finally {
        heartbeatMetrics.consecutiveFailedTicks = prevHeartbeat;
        deadlineScannerMetrics.consecutiveFailedTicks = prevScanner;
      }
    });

    it("does not expose secrets in diagnostics response", async () => {
      const res = await ctx.app.inject({
        method: "GET",
        url: "/api/system/diagnostics",
        cookies: { "auth-token": ctx.adminToken },
      });

      expect(res.statusCode).toBe(200);
      const bodyText = res.body;
      expect(bodyText).not.toContain("JWT_SECRET");
      expect(bodyText).not.toContain("DATABASE_URL");
      expect(bodyText).not.toContain("password");
      // Email surface must not leak SMTP creds or recipient addresses.
      expect(bodyText).not.toContain("SMTP_");
      expect(bodyText).not.toContain("recipientEmail");
      expect(bodyText).not.toContain("bodyText");
      expect(bodyText).not.toContain("bodyHtml");
    });

    it("reports redisStatus connected:false when redis ping throws", async () => {
      // Inject a fake redis client whose ping() rejects, then restore. The
      // test app does not register the redis plugin, so we decorate first.
      const fakeThrowingRedis = {
        ping: async () => Promise.reject(new Error("ECONNREFUSED")),
      };
      ctx.app.redis = fakeThrowingRedis as never;
      try {
        const res = await ctx.app.inject({
          method: "GET",
          url: "/api/system/diagnostics",
          cookies: { "auth-token": ctx.adminToken },
        });
        expect(res.statusCode).toBe(200);
        const body = res.json();
        expect(body.redisStatus.connected).toBe(false);
        expect(body.redisStatus.latencyMs).toBeNull();
      } finally {
        ctx.app.redis = null;
      }
    });

    // ── M5: email diagnostics surface ──────────────────────────────
    // The test runtime has EMAIL_ENABLED=false (fake/disabled), so the
    // diagnostics emailStatus must report "disabled" with zeroed counts.
    it("includes emailStatus reporting disabled when email is disabled", async () => {
      const res = await ctx.app.inject({
        method: "GET",
        url: "/api/system/diagnostics",
        cookies: { "auth-token": ctx.adminToken },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();

      expect(body).toHaveProperty("emailStatus");
      expect(body.emailStatus).toHaveProperty("status", "disabled");
      expect(body.emailStatus).toHaveProperty("enabled", false);
      expect(body.emailStatus).toHaveProperty("worker");
      expect(body.emailStatus.worker).toHaveProperty("status", "disabled");
      expect(body.emailStatus).toHaveProperty("outbox");
      expect(body.emailStatus.outbox).toEqual({
        pending: 0,
        processing: 0,
        retryWait: 0,
        sent: 0,
        dead: 0,
      });
    });

    it("reports outbox counts and degraded status when email enabled + failed rows exist", async () => {
      // Flip email ON for this test and rebuild config. The test-mode guard
      // forces transport=fake, but `enabled` stays true — enough to exercise
      // the route's enabled branch (it queries outbox counts regardless of
      // transport).
      const prevEnabled = process.env.EMAIL_ENABLED;
      process.env.EMAIL_ENABLED = "true";
      resetRuntimeConfigForTest();

      // Seed a dead row + a sent row into the test org's outbox. We use
      // raw insert (not the repo) so we can set terminal statuses directly.
      const orgId = ctx.org.id;
      const seeded: (typeof emailOutbox.$inferInsert)[] = [
        {
          id: randomUUID(),
          organizationId: orgId,
          type: "grade_notification",
          recipientEmail: "a@x.com",
          subject: "s",
          bodyText: "t",
          status: "dead",
          attemptCount: 3,
          maxAttempts: 3,
          lastError: "boom",
        },
        {
          id: randomUUID(),
          organizationId: orgId,
          type: "grade_notification",
          recipientEmail: "b@x.com",
          subject: "s",
          bodyText: "t",
          status: "sent",
          attemptCount: 1,
          maxAttempts: 3,
          sentAt: new Date(),
        },
      ];
      await ctx.db.insert(emailOutbox).values(seeded);

      try {
        const res = await ctx.app.inject({
          method: "GET",
          url: "/api/system/diagnostics",
          cookies: { "auth-token": ctx.adminToken },
        });

        expect(res.statusCode).toBe(200);
        const body = res.json();
        expect(body.emailStatus.enabled).toBe(true);
        // dead > 0 ⇒ degraded per the status rules.
        expect(body.emailStatus.status).toBe("degraded");
        expect(body.emailStatus.outbox.dead).toBeGreaterThanOrEqual(1);
        expect(body.emailStatus.outbox.sent).toBeGreaterThanOrEqual(1);
      } finally {
        // Cleanup: remove seeded rows + restore env.
        await ctx.db
          .delete(emailOutbox)
          .where(eq(emailOutbox.organizationId, orgId));
        restoreEmailEnabled(prevEnabled);
      }
    });

    it("reports degraded worker status when heartbeat shows bootstrap_pending", async () => {
      const prevEnabled = process.env.EMAIL_ENABLED;
      process.env.EMAIL_ENABLED = "true";
      resetRuntimeConfigForTest();

      try {
        await ctx.db.insert(workerHeartbeats).values({
          id: randomUUID(),
          workerName: "email-delivery",
          workerInstanceId: "bootstrap-pending-test",
          lastPollAt: new Date(),
          lastSuccessAt: null,
          lastErrorAt: null,
          lastError: BOOTSTRAP_PENDING_MESSAGE,
        });

        const res = await ctx.app.inject({
          method: "GET",
          url: "/api/system/diagnostics",
          cookies: { "auth-token": ctx.adminToken },
        });

        expect(res.statusCode).toBe(200);
        const body = res.json();
        expect(body.emailStatus.enabled).toBe(true);
        expect(body.emailStatus.worker.status).toBe("degraded");
        expect(body.emailStatus.worker.lastError).toContain(
          "bootstrap_pending",
        );
        expect(body.emailStatus.status).toBe("degraded");
      } finally {
        await cleanupWorkerHeartbeats(ctx.db);
        restoreEmailEnabled(prevEnabled);
      }
    });

    it("reports available worker status when heartbeat shows a recent success", async () => {
      const prevEnabled = process.env.EMAIL_ENABLED;
      process.env.EMAIL_ENABLED = "true";
      resetRuntimeConfigForTest();

      try {
        const now = new Date();
        await ctx.db.insert(workerHeartbeats).values({
          id: randomUUID(),
          workerName: "email-delivery",
          workerInstanceId: "available-test",
          lastPollAt: now,
          lastSuccessAt: now,
          lastErrorAt: null,
          lastError: null,
        });

        const res = await ctx.app.inject({
          method: "GET",
          url: "/api/system/diagnostics",
          cookies: { "auth-token": ctx.adminToken },
        });

        expect(res.statusCode).toBe(200);
        const body = res.json();
        expect(body.emailStatus.enabled).toBe(true);
        expect(body.emailStatus.worker.status).toBe("available");
        expect(body.emailStatus.worker.lastError).toBeNull();
        expect(body.emailStatus.status).toBe("available");
      } finally {
        await cleanupWorkerHeartbeats(ctx.db);
        restoreEmailEnabled(prevEnabled);
      }
    });

    it("restores EMAIL_ENABLED correctly when it was initially absent", () => {
      const original = process.env.EMAIL_ENABLED;
      delete process.env.EMAIL_ENABLED;

      process.env.EMAIL_ENABLED = "true";
      resetRuntimeConfigForTest();
      restoreEmailEnabled(undefined);

      expect(process.env.EMAIL_ENABLED).toBeUndefined();

      if (original !== undefined) {
        process.env.EMAIL_ENABLED = original;
      }
      resetRuntimeConfigForTest();
    });

    // ── #1003: oldest due-pending age projection ─────────────────────
    // `oldestDuePendingAgeSeconds` is the authoritative field: the age of the
    // oldest DUE pending outbox row (status=pending AND nextAttemptAt null or
    // <= now, requesting org only), in whole seconds (floor). null means NO
    // row matched that due-pending set — a future-scheduled or non-pending
    // row can still exist, so null is NOT "the backlog is empty".
    // `oldestPendingAge` is the deprecated legacy name served from the SAME
    // single findDuePending projection during the compatibility window: the
    // two fields must stay identical, and any divergence is an implementation
    // defect. The scenarios pin the due-only set, the second/floor unit, the
    // boundary semantics and the org isolation over real PostgreSQL.
    describe("email oldest due-pending age projection (#1003)", () => {
      const T = new Date("2026-01-15T08:00:00.000Z");
      let orgBId = "";

      interface EmailAgeProjection {
        status: string;
        enabled: boolean;
        outbox: Record<string, number>;
        oldestPendingAge: number | null;
        oldestDuePendingAgeSeconds: number | null;
      }

      type OutboxSeed = Partial<typeof emailOutbox.$inferInsert> & {
        organizationId: string;
      };

      function setEmailEnabledForTest(value: string | undefined) {
        if (value === undefined) {
          delete process.env.EMAIL_ENABLED;
        } else {
          process.env.EMAIL_ENABLED = value;
        }
        resetRuntimeConfigForTest();
      }

      async function seedOutbox(seed: OutboxSeed) {
        await ctx.db.insert(emailOutbox).values({
          id: randomUUID(),
          type: "grade_notification",
          recipientEmail: "to@example.com",
          subject: "s",
          bodyText: "t",
          status: "pending",
          attemptCount: 0,
          maxAttempts: 3,
          createdAt: T,
          updatedAt: T,
          ...seed,
        });
      }

      async function readEmailStatus(): Promise<EmailAgeProjection> {
        const res = await ctx.app.inject({
          method: "GET",
          url: "/api/system/diagnostics",
          cookies: { "auth-token": ctx.adminToken },
        });
        expect(res.statusCode).toBe(200);
        return res.json().emailStatus as EmailAgeProjection;
      }

      /** Compatibility-window invariant: one projection, two field names. */
      function expectDualFieldAge(
        email: Pick<
          EmailAgeProjection,
          "oldestPendingAge" | "oldestDuePendingAgeSeconds"
        >,
        expected: number | null,
      ) {
        expect(email.oldestDuePendingAgeSeconds).toBe(expected);
        expect(email.oldestPendingAge).toBe(expected);
        expect(email.oldestPendingAge).toBe(email.oldestDuePendingAgeSeconds);
      }

      afterEach(async () => {
        const orgIds = [ctx.org.id];
        if (orgBId) {
          orgIds.push(orgBId);
        }
        await ctx.db
          .delete(emailOutbox)
          .where(inArray(emailOutbox.organizationId, orgIds));
        if (orgBId) {
          await ctx.db
            .delete(organizations)
            .where(eq(organizations.id, orgBId));
          orgBId = "";
        }
        ctx.setNow(null);
        setEmailEnabledForTest(undefined);
      });

      it("projects the exact age of the oldest due pending row: T-3600s -> 3600", async () => {
        ctx.setNow(T);
        setEmailEnabledForTest("true");
        await seedOutbox({
          organizationId: ctx.org.id,
          createdAt: new Date(T.getTime() - 3_600_000),
          nextAttemptAt: null,
        });
        const email = await readEmailStatus();
        expect(email.outbox.pending).toBe(1);
        expectDualFieldAge(email, 3600);
      });

      it("is null when only a future pending row exists (due-only set; pending count stays 1)", async () => {
        ctx.setNow(T);
        setEmailEnabledForTest("true");
        await seedOutbox({
          organizationId: ctx.org.id,
          createdAt: new Date(T.getTime() - 86_400_000),
          nextAttemptAt: new Date(T.getTime() + 3_600_000),
        });
        const email = await readEmailStatus();
        expect(email.outbox.pending).toBe(1);
        expectDualFieldAge(email, null);
      });

      it("a long-stuck DUE retry_wait row never feeds the age (young due pending sets 60)", async () => {
        ctx.setNow(T);
        setEmailEnabledForTest("true");
        await seedOutbox({
          organizationId: ctx.org.id,
          status: "retry_wait",
          attemptCount: 2,
          lastError: "smtp unavailable",
          createdAt: new Date(T.getTime() - 864_000_000),
          nextAttemptAt: new Date(T.getTime() - 1_000),
        });
        await seedOutbox({
          organizationId: ctx.org.id,
          status: "pending",
          createdAt: new Date(T.getTime() - 60_000),
          nextAttemptAt: null,
        });
        const email = await readEmailStatus();
        expect(email.outbox.pending).toBe(1);
        expect(email.outbox.retryWait).toBe(1);
        expectDualFieldAge(email, 60);
      });

      it("is null for future retry_wait, processing, dead and sent rows", async () => {
        ctx.setNow(T);
        setEmailEnabledForTest("true");
        await seedOutbox({
          organizationId: ctx.org.id,
          status: "retry_wait",
          attemptCount: 1,
          lastError: "smtp 454",
          createdAt: new Date(T.getTime() - 7_200_000),
          nextAttemptAt: new Date(T.getTime() + 600_000),
        });
        await seedOutbox({
          organizationId: ctx.org.id,
          status: "processing",
          attemptCount: 1,
          lockedAt: new Date(T.getTime() - 1_000),
          lockedBy: "pin-worker-1",
          createdAt: new Date(T.getTime() - 5_000_000),
        });
        await seedOutbox({
          organizationId: ctx.org.id,
          status: "dead",
          attemptCount: 3,
          maxAttempts: 3,
          lastError: "smtp 550",
          createdAt: new Date(T.getTime() - 86_400_000),
        });
        await seedOutbox({
          organizationId: ctx.org.id,
          status: "sent",
          attemptCount: 1,
          sentAt: new Date(T.getTime() - 30_000),
          createdAt: new Date(T.getTime() - 86_400_000),
        });
        const email = await readEmailStatus();
        expect(email.outbox).toEqual({
          pending: 0,
          processing: 1,
          retryWait: 1,
          sent: 1,
          dead: 1,
        });
        expectDualFieldAge(email, null);
      });

      it("ties on createdAt: two due pending rows with the same createdAt -> that age (7320)", async () => {
        ctx.setNow(T);
        setEmailEnabledForTest("true");
        await seedOutbox({
          organizationId: ctx.org.id,
          createdAt: new Date(T.getTime() - 7_320_000),
          nextAttemptAt: null,
        });
        await seedOutbox({
          organizationId: ctx.org.id,
          createdAt: new Date(T.getTime() - 7_320_000),
          nextAttemptAt: null,
        });
        const email = await readEmailStatus();
        expect(email.outbox.pending).toBe(2);
        expectDualFieldAge(email, 7320);
      });

      it("a newer DUE pending row sets the age while an older future pending exists (1, not 86400)", async () => {
        ctx.setNow(T);
        setEmailEnabledForTest("true");
        await seedOutbox({
          organizationId: ctx.org.id,
          createdAt: new Date(T.getTime() - 1_000),
          nextAttemptAt: null,
        });
        await seedOutbox({
          organizationId: ctx.org.id,
          createdAt: new Date(T.getTime() - 86_400_000),
          nextAttemptAt: new Date(T.getTime() + 3_600_000),
        });
        const email = await readEmailStatus();
        expect(email.outbox.pending).toBe(2);
        expectDualFieldAge(email, 1);
      });

      it("due boundary is inclusive: nextAttemptAt == now feeds the age (500)", async () => {
        ctx.setNow(T);
        setEmailEnabledForTest("true");
        await seedOutbox({
          organizationId: ctx.org.id,
          createdAt: new Date(T.getTime() - 500_000),
          nextAttemptAt: T,
        });
        const email = await readEmailStatus();
        expect(email.outbox.pending).toBe(1);
        expectDualFieldAge(email, 500);
      });

      it("not-yet-due by 1ms is excluded: nextAttemptAt == now+1ms -> null", async () => {
        ctx.setNow(T);
        setEmailEnabledForTest("true");
        await seedOutbox({
          organizationId: ctx.org.id,
          createdAt: new Date(T.getTime() - 500_000),
          nextAttemptAt: new Date(T.getTime() + 1),
        });
        const email = await readEmailStatus();
        expect(email.outbox.pending).toBe(1);
        expectDualFieldAge(email, null);
      });

      it("sub-second ages floor to whole seconds: T-1500ms -> 1", async () => {
        ctx.setNow(T);
        setEmailEnabledForTest("true");
        await seedOutbox({
          organizationId: ctx.org.id,
          createdAt: new Date(T.getTime() - 1_500),
          nextAttemptAt: null,
        });
        const email = await readEmailStatus();
        expectDualFieldAge(email, 1);
      });

      it("T-999ms projects a real 0, distinct from null (a due row exists)", async () => {
        ctx.setNow(T);
        setEmailEnabledForTest("true");
        await seedOutbox({
          organizationId: ctx.org.id,
          createdAt: new Date(T.getTime() - 999),
          nextAttemptAt: null,
        });
        const email = await readEmailStatus();
        expect(email.outbox.pending).toBe(1);
        expect(email.oldestDuePendingAgeSeconds).not.toBeNull();
        expectDualFieldAge(email, 0);
      });

      it("another org's 10-day due pending row is invisible (org isolation)", async () => {
        ctx.setNow(T);
        setEmailEnabledForTest("true");
        orgBId = randomUUID();
        await ctx.db.insert(organizations).values({
          id: orgBId,
          name: "pin-org-b",
          displayName: "Pin Org B",
          slug: `pin-org-b-${orgBId.slice(0, 8)}`,
          createdAt: T,
          updatedAt: T,
        });
        await seedOutbox({
          organizationId: orgBId,
          createdAt: new Date(T.getTime() - 864_000_000),
          nextAttemptAt: null,
        });
        const before = await readEmailStatus();
        expect(before.outbox.pending).toBe(0);
        expectDualFieldAge(before, null);

        await seedOutbox({
          organizationId: ctx.org.id,
          createdAt: new Date(T.getTime() - 100_000),
          nextAttemptAt: null,
        });
        const after = await readEmailStatus();
        expect(after.outbox.pending).toBe(1);
        expectDualFieldAge(after, 100);
      });

      it("disabled email config nulls both fields even though rows exist", async () => {
        ctx.setNow(T);
        setEmailEnabledForTest(undefined);
        await seedOutbox({
          organizationId: ctx.org.id,
          createdAt: new Date(T.getTime() - 3_600_000),
          nextAttemptAt: null,
        });
        const email = await readEmailStatus();
        expect(email.status).toBe("disabled");
        expect(email.enabled).toBe(false);
        expect(email.outbox).toEqual({
          pending: 0,
          processing: 0,
          retryWait: 0,
          sent: 0,
          dead: 0,
        });
        expectDualFieldAge(email, null);
      });

      it("unavailable (email_outbox unreadable) nulls both fields, not fake zeros", async () => {
        ctx.setNow(T);
        setEmailEnabledForTest("true");
        await seedOutbox({
          organizationId: ctx.org.id,
          createdAt: new Date(T.getTime() - 3_600_000),
          nextAttemptAt: null,
        });
        // Failure injection at the DB boundary inside this file's disposable
        // harness schema: pingDb still succeeds, every email_outbox query
        // throws -> buildEmailStatus catch branch. The rename is reverted in
        // finally, so the harness-owned table survives the test.
        await ctx.db.execute(
          sql`ALTER TABLE email_outbox RENAME TO email_outbox_unavailable_pin`,
        );
        try {
          const email = await readEmailStatus();
          expect(email.status).toBe("unavailable");
          expect(email.outbox).toEqual({
            pending: 0,
            processing: 0,
            retryWait: 0,
            sent: 0,
            dead: 0,
          });
          expectDualFieldAge(email, null);
        } finally {
          await ctx.db.execute(
            sql`ALTER TABLE email_outbox_unavailable_pin RENAME TO email_outbox`,
          );
        }
      });
    });

    // ── #1004: heartbeat incident counter projection ─────────────────
    // The plugin-owned `heartbeatMetrics` object stays the SINGLE mutation
    // authority; diagnostics only reads it. These tests pin exact-value
    // projection, independence of the two counters, read purity and the
    // absence of any second writer — not persistence (the counters are
    // process-local by contract and reset on restart).
    describe("heartbeat incident counter projection (#1004)", () => {
      interface IncidentSnapshot {
        created: number;
        conflicts: number;
      }

      function readIncidentCounters(): IncidentSnapshot {
        return {
          created: heartbeatMetrics.systemIncidentsCreated,
          conflicts: heartbeatMetrics.systemIncidentConflicts,
        };
      }

      function restoreIncidentCounters(previous: IncidentSnapshot) {
        heartbeatMetrics.systemIncidentsCreated = previous.created;
        heartbeatMetrics.systemIncidentConflicts = previous.conflicts;
      }

      async function readDiagnostics() {
        const res = await ctx.app.inject({
          method: "GET",
          url: "/api/system/diagnostics",
          cookies: { "auth-token": ctx.adminToken },
        });
        expect(res.statusCode).toBe(200);
        return res.json();
      }

      it("exposes both incident counters as zero on a fresh process", async () => {
        const body = await readDiagnostics();
        expect(body.heartbeatStatus.incidentCreatedCount).toBe(0);
        expect(body.heartbeatStatus.incidentConflictCount).toBe(0);
      });

      it("projects the exact owning-metric values without a second authority", async () => {
        const previous = readIncidentCounters();
        heartbeatMetrics.systemIncidentsCreated = 11;
        heartbeatMetrics.systemIncidentConflicts = 13;
        try {
          const first = await readDiagnostics();
          expect(first.heartbeatStatus.incidentCreatedCount).toBe(11);
          expect(first.heartbeatStatus.incidentConflictCount).toBe(13);

          // Mutating ONLY the metric must change the next projection. A
          // route-side mirror/cache would keep serving stale values and would
          // constitute a second authority.
          heartbeatMetrics.systemIncidentsCreated = 12;
          const second = await readDiagnostics();
          expect(second.heartbeatStatus.incidentCreatedCount).toBe(12);
          expect(second.heartbeatStatus.incidentConflictCount).toBe(13);
        } finally {
          restoreIncidentCounters(previous);
        }
      });

      it("keeps created and conflict counters independently represented", async () => {
        const previous = readIncidentCounters();
        try {
          heartbeatMetrics.systemIncidentsCreated = 5;
          heartbeatMetrics.systemIncidentConflicts = 0;
          const onlyCreated = await readDiagnostics();
          expect(onlyCreated.heartbeatStatus.incidentCreatedCount).toBe(5);
          expect(onlyCreated.heartbeatStatus.incidentConflictCount).toBe(0);

          heartbeatMetrics.systemIncidentsCreated = 0;
          heartbeatMetrics.systemIncidentConflicts = 9;
          const onlyConflict = await readDiagnostics();
          expect(onlyConflict.heartbeatStatus.incidentCreatedCount).toBe(0);
          expect(onlyConflict.heartbeatStatus.incidentConflictCount).toBe(9);
        } finally {
          restoreIncidentCounters(previous);
        }
      });

      it("does not mutate the owning metrics on read (read-only projection)", async () => {
        const previous = readIncidentCounters();
        heartbeatMetrics.systemIncidentsCreated = 3;
        heartbeatMetrics.systemIncidentConflicts = 4;
        try {
          await readDiagnostics();
          await readDiagnostics();
          expect(readIncidentCounters()).toEqual({ created: 3, conflicts: 4 });
        } finally {
          restoreIncidentCounters(previous);
        }
      });

      it("returns stable values across repeated reads", async () => {
        const previous = readIncidentCounters();
        heartbeatMetrics.systemIncidentsCreated = 21;
        heartbeatMetrics.systemIncidentConflicts = 4;
        try {
          const first = await readDiagnostics();
          const second = await readDiagnostics();
          expect(second.heartbeatStatus.incidentCreatedCount).toBe(
            first.heartbeatStatus.incidentCreatedCount,
          );
          expect(second.heartbeatStatus.incidentConflictCount).toBe(
            first.heartbeatStatus.incidentConflictCount,
          );
        } finally {
          restoreIncidentCounters(previous);
        }
      });

      it("exposes no fields beyond the documented heartbeat block allowlist", async () => {
        const body = await readDiagnostics();
        // Explicit allowlist (not a snapshot): a new key here would need its
        // own contract decision. The two #1004 counters carry plain integers —
        // no incident id/payload/organization identity is projected.
        expect(Object.keys(body.heartbeatStatus).sort()).toEqual([
          "activeSince",
          "consecutiveFailedTicks",
          "disruptedCount",
          "failedCount",
          "incidentConflictCount",
          "incidentCreatedCount",
          "incidentReconciliationFailedCount",
          "interval",
          "lastScanAt",
          "lastSettledAt",
          "lastStartedAt",
          "stallState",
          "startedAt",
          "timeout",
        ]);
        expect(typeof body.heartbeatStatus.incidentCreatedCount).toBe("number");
        expect(typeof body.heartbeatStatus.incidentConflictCount).toBe(
          "number",
        );
        // The counter values themselves must not smuggle serialized incident
        // evidence (ids, org, actor, error text); they are integers.
        expect(
          Number.isInteger(body.heartbeatStatus.incidentCreatedCount),
        ).toBe(true);
        expect(
          Number.isInteger(body.heartbeatStatus.incidentConflictCount),
        ).toBe(true);
      });

      it("denies a Candidate — host-operational diagnostics stay operator-only", async () => {
        const res = await ctx.app.inject({
          method: "GET",
          url: "/api/system/diagnostics",
          cookies: { "auth-token": ctx.candidateToken },
        });
        expect(res.statusCode).toBe(403);
        expect(res.json().heartbeatStatus).toBeUndefined();
      });
    });
  });

  // Read-only attempt-integrity anomalies.
  describe("GET /system/diagnostics integrity block", () => {
    // FK-ordered teardown of every row the two seed helpers created, so the
    // shared test tenant's anomaly totals return to a clean baseline between
    // tests and the bounded-sample assertions are not perturbed by leftovers.
    afterAll(async () => {
      const db = ctx.db;
      // Guard each delete: drizzle treats `.where(undefined)` as "no WHERE"
      // (DELETE ALL), which would wipe the shared tenant. Only delete when the
      // tracker is non-empty. FK-safe order: entries → attempts → enrollments
      // → profiles → exams → users → courses. Errors are swallowed because the
      // outer ctx.cleanup still drops the schema.
      if (seeded.gradingEntryIds.length > 0) {
        await db
          .delete(schema.attemptGradingEntries)
          .where(
            inArray(schema.attemptGradingEntries.id, seeded.gradingEntryIds),
          )
          .catch(() => {});
      }
      if (seeded.attemptIds.length > 0) {
        await db
          .delete(schema.examAttempts)
          .where(inArray(schema.examAttempts.id, seeded.attemptIds))
          .catch(() => {});
      }
      if (seeded.enrollmentIds.length > 0) {
        await db
          .delete(schema.examEnrollments)
          .where(inArray(schema.examEnrollments.id, seeded.enrollmentIds))
          .catch(() => {});
      }
      if (seeded.candidateProfileIds.length > 0) {
        await db
          .delete(schema.candidateProfiles)
          .where(
            inArray(schema.candidateProfiles.id, seeded.candidateProfileIds),
          )
          .catch(() => {});
      }
      if (seeded.examIds.length > 0) {
        await db
          .delete(schema.exams)
          .where(inArray(schema.exams.id, seeded.examIds))
          .catch(() => {});
      }
      if (seeded.userIds.length > 0) {
        await db
          .delete(schema.users)
          .where(inArray(schema.users.id, seeded.userIds))
          .catch(() => {});
      }
      if (seeded.courseIds.length > 0) {
        await db
          .delete(schema.courses)
          .where(inArray(schema.courses.id, seeded.courseIds))
          .catch(() => {});
      }
    });

    const questionSnapshot: QuestionSnapshot[] = [
      {
        originalQuestionId: "q-legacy-1",
        type: "single_choice",
        content: "Q",
        contentDocument: null,
        answerMode: null,
        attachments: [],
        options: [],
        standardAnswer: "a",
        score: 10,
        gradingRule: {
          multiSelectScoring: "all_correct_full",
          fillBlankMatchMode: "exact",
        },
        order: 0,
        rubric: null,
      },
    ];

    async function seedLegacyAttempt(
      overrides: {
        status?: AttemptStatus;
        gradingStatus?:
          | "auto_graded"
          | "pending_manual"
          | "fully_graded"
          | null;
        withEntry?: boolean;
        snapshot?: QuestionSnapshot[];
        attemptId?: string;
      } = {},
    ): Promise<string> {
      const now = new Date();
      const orgId = ctx.org.id;
      const courseId = randomUUID();
      const examId = randomUUID();
      const candidateProfileId = randomUUID();
      const userId = randomUUID();
      const snapshot = overrides.snapshot ?? questionSnapshot;
      seeded.courseIds.push(courseId);
      seeded.examIds.push(examId);
      seeded.candidateProfileIds.push(candidateProfileId);
      seeded.userIds.push(userId);

      await ctx.db.insert(schema.courses).values({
        id: courseId,
        organizationId: orgId,
        name: "Legacy",
        code: `LG-${randomUUID().slice(0, 6)}`,
        description: "",
        createdAt: now,
        updatedAt: now,
      });
      await ctx.db.insert(schema.exams).values({
        id: examId,
        organizationId: orgId,
        title: "Legacy exam",
        description: "",
        courseId,
        status: "closed",
        timingMode: "timed_window",
        durationMinutes: 60,
        openAt: now,
        closeAt: new Date(now.getTime() + 86400_000),
        passingScore: 60,
        totalScore: 100,
        questionSelectionMode: "manual",
        questionIds: snapshot.map(
          (q) => (q as { originalQuestionId: string }).originalQuestionId,
        ),
        questionSnapshot: snapshot,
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
        retakePolicy: "unlimited",
        scoreStrategy: "highest",
        maxAttempts: 1,
        interruptionTimePolicy: "operator_incident",
        createdAt: now,
        updatedAt: now,
      });
      await ctx.db.insert(schema.users).values({
        id: userId,
        organizationId: orgId,
        username: `lg-cand-${randomUUID().slice(0, 6)}`,
        passwordHash: "hash",
        name: "Legacy Candidate",
        role: "Candidate",
        isActive: true,
        createdAt: now,
        updatedAt: now,
      });
      await ctx.db.insert(schema.candidateProfiles).values({
        id: candidateProfileId,
        organizationId: orgId,
        userId,
        fields: {},
        createdAt: now,
        updatedAt: now,
      });
      const enrollmentId = randomUUID();
      seeded.enrollmentIds.push(enrollmentId);
      await ctx.db.insert(schema.examEnrollments).values({
        id: enrollmentId,
        organizationId: orgId,
        examId,
        candidateId: candidateProfileId,
        status: "completed",
        attemptCount: 1,
        createdAt: now,
        updatedAt: now,
      });
      const attemptId = overrides.attemptId ?? randomUUID();
      seeded.attemptIds.push(attemptId);
      await ctx.db.insert(schema.examAttempts).values({
        id: attemptId,
        organizationId: orgId,
        examId,
        enrollmentId,
        candidateId: candidateProfileId,
        attemptNo: 1,
        status: overrides.status ?? "submitted",
        // Explicit `null` must survive (legacy rows carry NULL grading_status);
        // only an ABSENT override falls back to the schema default.
        gradingStatus:
          overrides.gradingStatus === undefined
            ? "auto_graded"
            : overrides.gradingStatus,
        questionSnapshot: snapshot,
        answers: [],
        submittedAnswers: {
          schemaVersion: 1,
          answers: [],
        },
        submittedAt: now,
        gradedAt: null,
        createdAt: now,
        updatedAt: now,
      });
      if (overrides.withEntry) {
        const entryId = randomUUID();
        seeded.gradingEntryIds.push(entryId);
        await ctx.db.insert(schema.attemptGradingEntries).values({
          id: entryId,
          organizationId: orgId,
          attemptId,
          questionId: (snapshot[0] as { originalQuestionId: string })
            .originalQuestionId,
          gradingMode: "auto",
          status: "completed_auto",
          maxScore: 10,
          earnedScore: 10,
          candidateAnswer: "a",
          standardAnswer: "a",
          correct: true,
          comment: "",
          gradedBy: null,
          gradedAt: now,
          createdAt: now,
          updatedAt: now,
        });
      }
      return attemptId;
    }

    it("reports zero anomalies on a clean tenant", async () => {
      const res = await ctx.app.inject({
        method: "GET",
        url: "/api/system/diagnostics",
        cookies: { "auth-token": ctx.adminToken },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.integrity.submittedNotTerminalized).toBe(0);
      expect(body.integrity.submittedWorksetMismatch).toBe(0);
      expect(body.integrity.anomalies).toEqual([]);
    });

    it("detects legacy submitted+auto_graded attempts with identity evidence", async () => {
      const attemptId = await seedLegacyAttempt();

      const res = await ctx.app.inject({
        method: "GET",
        url: "/api/system/diagnostics",
        cookies: { "auth-token": ctx.adminToken },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.integrity.submittedNotTerminalized).toBeGreaterThanOrEqual(1);
      const anomaly = body.integrity.anomalies.find(
        (a: { attemptId: string }) => a.attemptId === attemptId,
      );
      expect(anomaly).toBeDefined();
      expect(anomaly.kind).toBe("submitted_not_terminalized");
      expect(anomaly.submittedAt).toBeTruthy();
      expect(anomaly.snapshotQuestions).toBe(1);
      expect(anomaly.gradingEntries).toBe(0);
    });

    it("detects submitted attempts with a missing workset (count mismatch)", async () => {
      const attemptId = await seedLegacyAttempt({
        gradingStatus: "pending_manual",
        withEntry: false,
      });

      const res = await ctx.app.inject({
        method: "GET",
        url: "/api/system/diagnostics",
        cookies: { "auth-token": ctx.adminToken },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.integrity.submittedWorksetMismatch).toBeGreaterThanOrEqual(1);
      const anomaly = body.integrity.anomalies.find(
        (a: { attemptId: string }) => a.attemptId === attemptId,
      );
      expect(anomaly).toBeDefined();
      expect(anomaly.kind).toBe("submitted_workset_mismatch");
      expect(anomaly.gradingEntries).toBe(0);
      expect(anomaly.snapshotQuestions).toBe(1);
    });

    it("does not flag a consistent workset (entry count == snapshot count)", async () => {
      const attemptId = await seedLegacyAttempt({
        gradingStatus: "pending_manual",
        withEntry: true,
      });

      const res = await ctx.app.inject({
        method: "GET",
        url: "/api/system/diagnostics",
        cookies: { "auth-token": ctx.adminToken },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      const anomalies = body.integrity.anomalies.filter(
        (a: { attemptId: string }) => a.attemptId === attemptId,
      );
      // With a matching workset the attempt must NOT be flagged as
      // workset-mismatch; a pending_manual submitted row is not a
      // submitted_not_terminalized anomaly either.
      expect(anomalies).toEqual([]);
    });

    it("does not flag current-runtime graded attempts", async () => {
      const attemptId = await seedLegacyAttempt({
        status: "graded",
        gradingStatus: "auto_graded",
        withEntry: true,
      });

      const res = await ctx.app.inject({
        method: "GET",
        url: "/api/system/diagnostics",
        cookies: { "auth-token": ctx.adminToken },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      const anomalies = body.integrity.anomalies.filter(
        (a: { attemptId: string }) => a.attemptId === attemptId,
      );
      expect(anomalies).toEqual([]);
    });

    // ── merge-review regressions ────────────────────────────────
    // The detector's anomaly predicates must run over the FULL candidate set
    // (counts are SQL totals, never derived from the bounded sample), and the
    // returned sample must be deterministic and capped at `limit`.

    /** GET diagnostics and return the integrity block (asserts HTTP 200). */
    async function fetchIntegrity(): Promise<{
      submittedNotTerminalized: number;
      submittedWorksetMismatch: number;
      anomalies: Array<{
        attemptId: string;
        kind: string;
        gradingStatus: string | null;
      }>;
    }> {
      const res = await ctx.app.inject({
        method: "GET",
        url: "/api/system/diagnostics",
        cookies: { "auth-token": ctx.adminToken },
      });
      expect(res.statusCode).toBe(200);
      return res.json().integrity;
    }

    /**
     * Bulk-seeds `count` submitted attempts sharing one exam/enrollment
     * (attemptNo 1..count satisfies the org+enrollment+attempt unique index).
     */
    async function seedSubmittedAttemptsBulk(
      count: number,
      opts: {
        gradingStatus: "auto_graded" | "pending_manual" | null;
        withEntry: boolean;
      },
    ): Promise<string[]> {
      const now = new Date();
      const orgId = ctx.org.id;
      const courseId = randomUUID();
      const examId = randomUUID();
      const candidateProfileId = randomUUID();
      const userId = randomUUID();
      seeded.courseIds.push(courseId);
      seeded.examIds.push(examId);
      seeded.candidateProfileIds.push(candidateProfileId);
      seeded.userIds.push(userId);

      await ctx.db.insert(schema.courses).values({
        id: courseId,
        organizationId: orgId,
        name: "Bulk",
        code: `BK-${randomUUID().slice(0, 6)}`,
        description: "",
        createdAt: now,
        updatedAt: now,
      });
      await ctx.db.insert(schema.exams).values({
        id: examId,
        organizationId: orgId,
        title: "Bulk exam",
        description: "",
        courseId,
        status: "closed",
        timingMode: "timed_window",
        durationMinutes: 60,
        openAt: now,
        closeAt: new Date(now.getTime() + 86400_000),
        passingScore: 60,
        totalScore: 100,
        questionSelectionMode: "manual",
        questionIds: [questionSnapshot[0]!.originalQuestionId],
        questionSnapshot,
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
        retakePolicy: "unlimited",
        scoreStrategy: "highest",
        maxAttempts: 1,
        interruptionTimePolicy: "operator_incident",
        createdAt: now,
        updatedAt: now,
      });
      await ctx.db.insert(schema.users).values({
        id: userId,
        organizationId: orgId,
        username: `bk-cand-${randomUUID().slice(0, 6)}`,
        passwordHash: "hash",
        name: "Bulk Candidate",
        role: "Candidate",
        isActive: true,
        createdAt: now,
        updatedAt: now,
      });
      await ctx.db.insert(schema.candidateProfiles).values({
        id: candidateProfileId,
        organizationId: orgId,
        userId,
        fields: {},
        createdAt: now,
        updatedAt: now,
      });
      const enrollmentId = randomUUID();
      seeded.enrollmentIds.push(enrollmentId);
      await ctx.db.insert(schema.examEnrollments).values({
        id: enrollmentId,
        organizationId: orgId,
        examId,
        candidateId: candidateProfileId,
        status: "completed",
        attemptCount: count,
        createdAt: now,
        updatedAt: now,
      });

      // Build all attempt + grading-entry rows first, then insert in two bulk
      // statements (N rows each) instead of N round-trips. Every generated ID
      // is tracked for the FK-ordered afterAll cleanup.
      const attemptRows: (typeof schema.examAttempts.$inferInsert)[] = [];
      const entryRows: (typeof schema.attemptGradingEntries.$inferInsert)[] =
        [];
      const attemptIds: string[] = [];
      for (let i = 0; i < count; i++) {
        const attemptId = randomUUID();
        attemptIds.push(attemptId);
        attemptRows.push({
          id: attemptId,
          organizationId: orgId,
          examId,
          enrollmentId,
          candidateId: candidateProfileId,
          attemptNo: i + 1,
          status: "submitted",
          gradingStatus: opts.gradingStatus,
          questionSnapshot,
          answers: [],
          submittedAnswers: { schemaVersion: 1, answers: [] },
          submittedAt: now,
          gradedAt: null,
          createdAt: now,
          updatedAt: now,
        });
        if (opts.withEntry) {
          const entryId = randomUUID();
          entryRows.push({
            id: entryId,
            organizationId: orgId,
            attemptId,
            questionId: questionSnapshot[0]!.originalQuestionId,
            gradingMode: "auto",
            status: "completed_auto",
            maxScore: 10,
            earnedScore: 10,
            candidateAnswer: "a",
            standardAnswer: "a",
            correct: true,
            comment: "",
            gradedBy: null,
            gradedAt: now,
            createdAt: now,
            updatedAt: now,
          });
        }
      }
      if (attemptRows.length > 0) {
        await ctx.db.insert(schema.examAttempts).values(attemptRows);
        seeded.attemptIds.push(...attemptIds);
      }
      if (entryRows.length > 0) {
        await ctx.db.insert(schema.attemptGradingEntries).values(entryRows);
        seeded.gradingEntryIds.push(...entryRows.map((r) => r.id!));
      }
      return attemptIds;
    }

    it("counts an anomaly beyond the first 100 submitted attempts (no sample false-negative)", async () => {
      const before = await fetchIntegrity();

      // 120 CLEAN submitted attempts (consistent workset) push the candidate
      // set past any naive 100-row sample; the anomaly is the 121st row. A
      // detector that samples candidate rows BEFORE applying the anomaly
      // predicate would report zero — the count must come from SQL totals.
      await seedSubmittedAttemptsBulk(120, {
        gradingStatus: "pending_manual",
        withEntry: true,
      });
      const [anomalyId] = await seedSubmittedAttemptsBulk(1, {
        gradingStatus: "pending_manual",
        withEntry: false,
      });

      const after = await fetchIntegrity();
      expect(after.submittedWorksetMismatch).toBe(
        before.submittedWorksetMismatch + 1,
      );
      // The 120 clean rows belong to neither anomaly family.
      expect(after.submittedNotTerminalized).toBe(
        before.submittedNotTerminalized,
      );
      // The 121st-row anomaly must appear in the returned sample.
      const anomaly = after.anomalies.find((a) => a.attemptId === anomalyId);
      expect(anomaly).toBeDefined();
      expect(anomaly?.kind).toBe("submitted_workset_mismatch");
      expect(anomaly?.gradingStatus).toBe("pending_manual");
    });

    it("reports exact totals above the sample cap (counts never derived from the sample)", async () => {
      const before = await fetchIntegrity();

      // 120 rows each carrying BOTH anomaly families: 120 not-terminalized +
      // 120 workset-mismatch, far above the 100-row sample budget.
      await seedSubmittedAttemptsBulk(120, {
        gradingStatus: "auto_graded",
        withEntry: false,
      });

      const after = await fetchIntegrity();
      expect(after.submittedNotTerminalized).toBe(
        before.submittedNotTerminalized + 120,
      );
      expect(after.submittedWorksetMismatch).toBe(
        before.submittedWorksetMismatch + 120,
      );
      // The SAMPLE stays bounded at 100 even when totals exceed it AND every
      // fetched row qualifies for BOTH anomaly kinds (the boundary row that
      // pushes 99→100→101 under a naive post-row cap). This is the per-push
      // cap contract: the returned array length can never exceed `limit`.
      expect(after.anomalies.length).toBeLessThanOrEqual(100);
    });

    it("reports legacy grading_status=NULL anomalies without failing response serialization", async () => {
      // `grading_status` has no NOT NULL constraint; a legacy submitted row
      // can carry NULL. The wire contract must accept it — otherwise the
      // diagnostics response 500s exactly when the most corrupt rows appear.
      // A deterministic lowest-sorting attempt id guarantees the row is in
      // the bounded 100-row sample even though the bulk tests above have
      // filled the tenant's anomaly set past the sample cap.
      const LOWEST_SORTING_ATTEMPT_ID = "00000000-0000-0000-0000-000000000000";
      const attemptId = await seedLegacyAttempt({
        gradingStatus: null,
        withEntry: false,
        attemptId: LOWEST_SORTING_ATTEMPT_ID,
      });

      const integrity = await fetchIntegrity();
      expect(integrity.submittedWorksetMismatch).toBeGreaterThanOrEqual(1);
      const anomaly = integrity.anomalies.find(
        (a) => a.attemptId === attemptId,
      );
      expect(anomaly).toBeDefined();
      expect(anomaly?.kind).toBe("submitted_workset_mismatch");
      // Faithful evidence, not a fabricated value.
      expect(anomaly?.gradingStatus).toBeNull();
    });
  });
});
