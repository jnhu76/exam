/**
 * Auth-boundary DB operational failure surface (#1109 / #1110) — real-PostgreSQL
 * owners for the unified classification contract.
 *
 * The authentication chain has multiple DB touchpoints (user lookup →
 * epoch check → assignment authority loader; admission session → continuity;
 * candidate profile; login credential resolution). Under a DB operational
 * failure (connection refused, SQLSTATE 42P01/57014, query deadline) EVERY
 * touchpoint now fails closed with the SAME 503 AUTHZ_UNAVAILABLE surface —
 * never 500 INTERNAL_ERROR (that stays reserved for non-DB internal defects)
 * and never a 401/403 masquerade. Every operational log line is emitted
 * through `request.log` (reqId binding + explicit requestId payload) with
 * the redacted `err` channel and a `failureCode` field naming the mapped
 * envelope code.
 *
 * Fault injections (all via the shared `dbFaultTestHelpers` composition —
 * ONE app assembler, ONE owned-schema lifecycle, no per-suite copies):
 *   - dead DB: an ECONNREFUSED URL (OS-coded, ms-fast failure — no retries)
 *   - frozen DB: in-process TCP pause proxy + a small query-deadline budget
 *   - accept+FIN: a live listener that code-less-closes every accepted
 *     connection during the initial connect (driver retries forever)
 *   - pool exhaustion: the pool's only connection reserved out of circulation
 *   - statement_timeout (57014): a real server-side cancel of a lock-blocked
 *     statement (lock holder + startup budget — no wall-clock sampling)
 *   - loader 42P01: user_role_assignments dropped in a test-owned isolated
 *     schema while users stays reachable (T1 passes, the loader query is the
 *     first statement to hit the missing relation)
 *   - candidate profile 42P01: candidate_profiles dropped after the account
 *     chain (users + assignments) resolves
 *   - logout revocation: the epoch CAS blocked on a row lock held through
 *     the control handle (auth resolves — MVCC reads never block — the
 *     durable write is what the deadline bounds)
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import { sql as drizzleSql } from "drizzle-orm";
import { schema } from "@exam/db/schema/pg";
import { createDatabase } from "@exam/db/database";
import type { CreatePostgresDatabaseOptions } from "@exam/db/postgres";
import { startTcpPauseProxy } from "@exam/db/testHelpers/tcpPauseProxy";
import { startAcceptFinListener } from "@exam/db/testHelpers/acceptFinListener";
import { resolveTestDbUrl } from "@exam/db/testDb";
import {
  buildTestApp,
  dbBudgetOptions,
  type TestContext,
} from "../routes/testHelpers.js";
import apiSurfacePlugin from "../routes/apiSurface.js";
import {
  getRuntimeConfig,
  resetRuntimeConfigForTest,
} from "../config/runtimeConfig.js";
import {
  LogCapture,
  prodLogger,
  envelopeRequestIdOf,
  mintAccountToken,
  buildDeadDbApp,
  buildIsolatedDbApp,
  buildFaultSchemaApp,
} from "../routes/dbFaultTestHelpers.js";

/**
 * Deadline budget for the bounded fault families — inside the #1110
 * 500ms–1000ms range. The deadline itself is what bounds each faulted
 * request; a regression where it never fires is caught by the vitest test
 * timeout, so the suites carry NO wall-clock elapsed assertions
 * (testing.md §3.1 forbids `Date.now()` elapsed checks — they flake on
 * loaded CI runners).
 */
const BUDGET_MS = 500;

/** One structured assertion block for the unified operational log line. */
function expectOperationalLogLine(
  logs: LogCapture,
  msg: string,
  expectedRequestId: string,
  expectedFailureCode: string,
): Record<string, unknown> {
  const lines = logs.find(msg);
  expect(lines.length, `expected log line "${msg}"`).toBeGreaterThanOrEqual(1);
  const line = lines.at(-1)!;
  expect(line.requestId).toBe(expectedRequestId);
  expect(line.reqId).toBe(expectedRequestId);
  expect(line.failureCode).toBe(expectedFailureCode);
  expect(line.err).toBeDefined();
  return line;
}

const apiRoutes: FastifyPluginAsync = async (fastify) => {
  await fastify.register(apiSurfacePlugin, { prefix: "/api" });
};

/**
 * Account session token minted with the `JWT_SECRET` stubbed in the file-level
 * beforeAll — valid ONLY for the apps built while that stub is live (the
 * shared dead-DB app and the frozen app, both used before the frozen test's
 * `vi.unstubAllEnvs()` finally). Tests running after any sibling's unstub
 * must call `tokenForCurrentConfig()` instead.
 */
function stubbedSecretToken(): string {
  return mintAccountToken("auth-db-failure-surface-secret", {
    actorId: "user-surface-1",
    role: "Admin",
    organizationId: "org-surface-1",
    authEpoch: 0,
  });
}

/**
 * Account session token minted with the secret the CURRENT runtime config
 * resolved — order-independent against `vi.unstubAllEnvs()` in sibling tests'
 * finally blocks. Must be called in the same test body, right after the app
 * under test was built (a pre-built app keeps the secret it resolved at
 * build time; the token must always match the app it is presented to, never
 * a file-level constant).
 */
function tokenForCurrentConfig(): string {
  return mintAccountToken(getRuntimeConfig().authSecret.jwtSecret, {
    actorId: "user-surface-1",
    role: "Admin",
    organizationId: "org-surface-1",
    authEpoch: 0,
  });
}

describe("auth-boundary DB operational failure surface (real PostgreSQL)", () => {
  let ctx: TestContext;
  let logs: LogCapture;
  let deadApp: Awaited<ReturnType<typeof buildIsolatedDbApp>>;
  let deadLogs: LogCapture;

  beforeAll(async () => {
    vi.stubEnv("JWT_SECRET", "auth-db-failure-surface-secret");
    vi.stubEnv("RATE_LIMIT_DISABLED", "true");
    logs = new LogCapture();
    ctx = await buildTestApp(apiRoutes, {
      prefix: "",
      logger: prodLogger(logs),
    });
  }, 120_000);

  beforeAll(async () => {
    deadLogs = new LogCapture();
    deadApp = await buildDeadDbApp(deadLogs);
  }, 60_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    await deadApp.conn.sql.end({ timeout: 1 }).catch(() => undefined);
    await deadApp.app.close().catch(() => undefined);
    await ctx.cleanup();
  }, 60_000);

  it("dead DB + valid account session → 503 AUTHZ_UNAVAILABLE with unified operational log line", async () => {
    const token = stubbedSecretToken();
    const res = await deadApp.app.inject({
      method: "GET",
      url: "/api/system/health",
      cookies: { "auth-token": token },
    });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({
      error: { code: "AUTHZ_UNAVAILABLE" },
    });
    const line = expectOperationalLogLine(
      deadLogs,
      "Database error during authentication",
      envelopeRequestIdOf(res),
      "AUTHZ_UNAVAILABLE",
    );
    expect(line.actorId).toBe("user-surface-1");
    const err = line.err as { type: string; message: string };
    expect(err.type).toBe("drizzle_query_error");
    expect(err.message).toBe("[redacted error message]");
  }, 60_000);

  it("dead DB + anonymous request → 401 AUTH_REQUIRED (pre-DB exit, no operational log)", async () => {
    // Scoped capture: this test shares the dead app with the previous one.
    deadLogs.lines.length = 0;
    const res = await deadApp.app.inject({
      method: "GET",
      url: "/api/system/health",
    });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ error: { code: "AUTH_REQUIRED" } });
    expect(deadLogs.find("Database error during authentication").length).toBe(
      0,
    );
  }, 60_000);

  it("dead DB + admission-session cookie → 503 AUTHZ_UNAVAILABLE (candidate boundary)", async () => {
    const res = await deadApp.app.inject({
      method: "GET",
      url: `/api/candidate/exams/${randomUUID()}`,
      cookies: { "admission-session": "any-opaque-token" },
    });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({
      error: { code: "AUTHZ_UNAVAILABLE" },
    });
    expectOperationalLogLine(
      deadLogs,
      "Database error during admission-session authentication",
      envelopeRequestIdOf(res),
      "AUTHZ_UNAVAILABLE",
    );
  }, 60_000);

  it("dead DB + POST /api/auth/login → 503 AUTHZ_UNAVAILABLE (credential resolution)", async () => {
    const res = await deadApp.app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { username: "anyone", password: "irrelevant" },
    });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({
      error: { code: "AUTHZ_UNAVAILABLE" },
    });
    expectOperationalLogLine(
      deadLogs,
      "Database error during login credential resolution",
      envelopeRequestIdOf(res),
      "AUTHZ_UNAVAILABLE",
    );
  }, 60_000);

  it("dead DB + POST /api/auth/logout → 503 AUTHZ_UNAVAILABLE (session principal resolution)", async () => {
    // Scoped capture: shared dead app.
    deadLogs.lines.length = 0;
    const token = stubbedSecretToken();
    const res = await deadApp.app.inject({
      method: "POST",
      url: "/api/auth/logout",
      cookies: { "auth-token": token },
    });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({
      error: { code: "AUTHZ_UNAVAILABLE" },
    });
  }, 60_000);

  // Division of labor for the loader/profile failure compositions: the E14
  // seam tests (auth.test.ts) pin the DESIGN INTENT with stub injection
  // (loader db_error/throw → 503, never a handler/fallback) and stay; the
  // @exam/db postgresBudget suite owns the classifier; THIS file owns the
  // real-PG end-to-end regressions below (42P01/lock faults inside
  // test-owned isolated schemas — never the shared worker slot).

  it("healthy DB baseline → 200 (the budget never answers healthy traffic)", async () => {
    const res = await ctx.app.inject({
      method: "GET",
      url: "/api/system/health",
      cookies: { "auth-token": ctx.adminToken },
    });
    expect(res.statusCode).toBe(200);
  }, 30_000);

  it("frozen DB (pause proxy) + query deadline budget → 503 within the budget with deadline-error log label", async () => {
    // Bounded budget for the app under test: stub the env leaf, then reset
    // the memoized runtime config so dbBudgetOptions() re-resolves with the
    // 400ms deadline (the shared ctx already resolved it at defaults).
    vi.stubEnv("DB_QUERY_DEADLINE_MS", "400");
    vi.stubEnv("RATE_LIMIT_DISABLED", "true");
    resetRuntimeConfigForTest();
    const dbUrl = resolveTestDbUrl();
    const u = new URL(dbUrl);
    const proxy = startTcpPauseProxy(u.hostname, Number(u.port || 5432));
    const port = await proxy.listen();
    const logs4 = new LogCapture();
    // Hand-assembled app against the proxied URL — NOT buildTestApp: its
    // worker-database branch rejects URL overrides fail-closed (worker
    // slots are provisioned from the environment), so URL-addressed
    // failure-injection apps must not ride it.
    // No migrate/seed: the frozen family proves the FAILURE side — the
    // deadline-error cause label below uniquely identifies the deadline
    // family (a dead proxy or missing table would classify differently) —
    // and the healthy side is owned by the @exam/db budget suite's
    // healthy-traffic test plus this file's shared-ctx 200 baseline above.
    const app4 = await buildIsolatedDbApp(
      logs4,
      dbUrl.replace(`@${u.host}`, `@127.0.0.1:${port}`),
      dbBudgetOptions(),
    );
    try {
      proxy.freeze();
      const token = stubbedSecretToken();
      const res = await app4.app.inject({
        method: "GET",
        url: "/api/system/health",
        cookies: { "auth-token": token },
      });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({
        error: { code: "AUTHZ_UNAVAILABLE" },
      });
      const line = expectOperationalLogLine(
        logs4,
        "Database error during authentication",
        envelopeRequestIdOf(res),
        "AUTHZ_UNAVAILABLE",
      );
      // Drizzle wraps every driver error in DrizzleQueryError; the deadline
      // identity rides the redacted cause chain.
      const err = line.err as { type: string; cause?: { type: string } };
      expect(err.type).toBe("drizzle_query_error");
      expect(err.cause?.type).toBe("db_query_deadline_error");
    } finally {
      vi.unstubAllEnvs();
      resetRuntimeConfigForTest();
      proxy.resume();
      await app4.conn.sql.end({ timeout: 1 }).catch(() => undefined);
      await app4.app.close().catch(() => undefined);
      proxy.close();
    }
  }, 60_000);

  it("accept+FIN listener + query deadline budget → 503 within the budget (code-less initial-close family)", async () => {
    // A live listener that accepts and immediately FINs keeps the driver in
    // its silent initial-connect retry loop (no error ever surfaces to the
    // waiting query); only the client-side deadline can bound the family.
    const fin = startAcceptFinListener();
    const port = await fin.listen();
    const logsFin = new LogCapture();
    const appFin = await buildIsolatedDbApp(
      logsFin,
      `postgresql://exam:exam@127.0.0.1:${port}/exam_test`,
      { queryDeadlineMs: BUDGET_MS },
    );
    try {
      const token = tokenForCurrentConfig();
      const res = await appFin.app.inject({
        method: "GET",
        url: "/api/system/health",
        cookies: { "auth-token": token },
      });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({
        error: { code: "AUTHZ_UNAVAILABLE" },
      });
      const line = expectOperationalLogLine(
        logsFin,
        "Database error during authentication",
        envelopeRequestIdOf(res),
        "AUTHZ_UNAVAILABLE",
      );
      // Structurally the deadline family: only the client-side deadline can
      // end this code-less close family.
      const err = line.err as { type: string; cause?: { type: string } };
      expect(err.cause?.type).toBe("db_query_deadline_error");
    } finally {
      await appFin.conn.sql.end({ timeout: 1 }).catch(() => undefined);
      await appFin.app.close().catch(() => undefined);
      fin.close();
    }
  }, 60_000);

  it("pool exhaustion (max:1 connection reserved) + query deadline budget → 503, connection released afterwards", async () => {
    // Deterministic pool-exhaustion barrier: the pool's ONLY connection is
    // taken out of circulation via reserve() (a deadline-unbounded
    // passthrough), so the auth query queues indefinitely — no pg_sleep, no
    // wall-clock race (same primitive as the @exam/db budget suite's pool
    // case). No migrate/seed: the queued statement never executes.
    const logsPool = new LogCapture();
    const appPool = await buildIsolatedDbApp(logsPool, resolveTestDbUrl(), {
      max: 1,
      queryDeadlineMs: BUDGET_MS,
    });
    try {
      // Warm the pool first so the reservation holds a live connection.
      await appPool.conn.sql`SELECT 1`;
      const reserved = await appPool.conn.sql.reserve();
      try {
        const token = tokenForCurrentConfig();
        const res = await appPool.app.inject({
          method: "GET",
          url: "/api/system/health",
          cookies: { "auth-token": token },
        });
        expect(res.statusCode).toBe(503);
        expect(res.json()).toMatchObject({
          error: { code: "AUTHZ_UNAVAILABLE" },
        });
        const line = expectOperationalLogLine(
          logsPool,
          "Database error during authentication",
          envelopeRequestIdOf(res),
          "AUTHZ_UNAVAILABLE",
        );
        // Structurally the deadline family: the reserved-out pool leaves the
        // query queued forever; only the deadline can end it.
        const err = line.err as { type: string; cause?: { type: string } };
        expect(err.cause?.type).toBe("db_query_deadline_error");
      } finally {
        reserved.release();
      }
      // No connection leak: the released connection serves traffic again.
      await appPool.conn.sql`SELECT 1`;
    } finally {
      await appPool.conn.sql.end({ timeout: 1 }).catch(() => undefined);
      await appPool.app.close().catch(() => undefined);
    }
  }, 60_000);

  it("real statement_timeout (57014) cancels a lock-blocked auth query → 503 AUTHZ_UNAVAILABLE (server-side cancel, not the deadline)", async () => {
    const logs57 = new LogCapture();
    // Server-side per-statement budget BELOW the client deadline: whatever
    // ends the request structurally cannot be the deadline family.
    const budget: CreatePostgresDatabaseOptions = {
      statementTimeoutMs: BUDGET_MS,
      queryDeadlineMs: 10 * BUDGET_MS,
    };
    const faultApp = await buildFaultSchemaApp(logs57, "apifault57014", {
      budget,
    });
    try {
      // Deterministic fault: an ACCESS EXCLUSIVE lock on users blocks every
      // auth-chain read (MVCC gives readers no lock immunity against this
      // mode). Held from the control session — an explicit lifecycle
      // signal, no wall-clock sampling.
      const held = await faultApp.control.sql.reserve();
      let probe: Awaited<ReturnType<typeof createDatabase>> | undefined;
      try {
        await held`BEGIN`;
        await held`LOCK TABLE users IN ACCESS EXCLUSIVE MODE`;
        // Real-SQLSTATE witness (the @exam/db postgresBudget 42P01 witness
        // pattern): a direct same-budget connection runs the same blocked
        // statement and surfaces the driver's raw code — the family IS a
        // genuine server-side 57014.
        probe = await createDatabase(
          resolveTestDbUrl(),
          faultApp.schemaName,
          budget,
        );
        await expect(
          probe.sql`SELECT * FROM users LIMIT 1`,
        ).rejects.toMatchObject({ code: "57014" });

        const res = await faultApp.app.inject({
          method: "GET",
          url: "/api/system/health",
          cookies: { "auth-token": faultApp.adminToken },
        });
        expect(res.statusCode).toBe(503);
        expect(res.json()).toMatchObject({
          error: { code: "AUTHZ_UNAVAILABLE" },
        });
        const line = expectOperationalLogLine(
          logs57,
          "Database error during authentication",
          envelopeRequestIdOf(res),
          "AUTHZ_UNAVAILABLE",
        );
        // App-side family discriminator: the server cancel passed through
        // the deadline wrapper UNwrapped, so the redacted cause chain ends
        // at the raw driver error — never the deadline family's own error
        // label. A budget regression that drops the app's statement_timeout
        // would hang to the 10x-later deadline and turn this Red.
        // INVARIANT: the positive 57014 witness stays on the probe
        // connection above — logRedaction's safeCodeOf echoes only the
        // closed SQLSTATE set (23505/40001/23503/42P01; unlisted codes are
        // structurally absent from the log line), so no app-side `code`
        // assertion exists unless that production whitelist is widened
        // (owner decision, candidate follow-up).
        const err57 = line.err as { cause?: { type?: string } };
        expect(err57.cause?.type).not.toBe("db_query_deadline_error");
      } finally {
        await held`ROLLBACK`;
        await held.release();
        await probe?.sql.end({ timeout: 1 }).catch(() => undefined);
      }
      // No connection leak: the app pool serves traffic again once the
      // lock holder rolled back.
      await faultApp.conn.sql`SELECT 1`;
    } finally {
      await faultApp.cleanup();
    }
  }, 120_000);

  it("loader 42P01 (user_role_assignments dropped in the owned schema, users intact) → 503 with reason db_error, never a 401 deny-login masquerade", async () => {
    const logsLoader = new LogCapture();
    const faultApp = await buildFaultSchemaApp(logsLoader, "apifaultloader");
    try {
      // Real PG 42P01 inside the test-owned schema: T1 (user lookup) passes,
      // the authority loader query is the first statement to hit the
      // missing relation — the W2 witness composition (#1110) made a suite
      // regression pin.
      await faultApp.control.db.execute(
        drizzleSql`DROP TABLE ${schema.userRoleAssignments}`,
      );
      const res = await faultApp.app.inject({
        method: "GET",
        url: "/api/system/health",
        cookies: { "auth-token": faultApp.adminToken },
      });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({
        error: { code: "AUTHZ_UNAVAILABLE" },
      });
      const requestId = envelopeRequestIdOf(res);
      const lines = logsLoader.find(
        "authenticate: assignment authority resolution failed — fail closed",
      );
      expect(lines.length).toBe(1);
      const line = lines[0]!;
      expect(line.requestId).toBe(requestId);
      expect(line.reqId).toBe(requestId);
      expect(line.reason).toBe("db_error");
      expect(line.failureCode).toBe("AUTHZ_UNAVAILABLE");
      expect(line.actorId).toBe(faultApp.seed.users.adminId);
      // The 401 branch is for a genuinely unauthorized actor; an
      // operational failure must never masquerade as one.
      expect(
        logsLoader.find(
          "authenticate: no active assignment authority — deny login",
        ).length,
      ).toBe(0);
    } finally {
      await faultApp.cleanup();
    }
  }, 120_000);

  it("candidate-profile 42P01 (candidate_profiles dropped after the account chain resolves) → 503 AUTHZ_UNAVAILABLE", async () => {
    const logsProfile = new LogCapture();
    const faultApp = await buildFaultSchemaApp(logsProfile, "apifaultprofile");
    try {
      // CASCADE drops only the dependent FK constraints (attempts,
      // enrollments, admissions… reference the profile table); inside the
      // test-owned schema this is safe — teardown drops the whole schema.
      await faultApp.control.db.execute(
        drizzleSql`DROP TABLE ${schema.candidateProfiles} CASCADE`,
      );
      // authenticateCandidateRuntime with an account cookie: the FULL
      // account chain (users + assignments) resolves, then the candidate
      // profile lookup hits the missing relation.
      const res = await faultApp.app.inject({
        method: "GET",
        url: `/api/candidate/exams/${randomUUID()}`,
        cookies: { "auth-token": faultApp.adminToken },
      });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({
        error: { code: "AUTHZ_UNAVAILABLE" },
      });
      const line = expectOperationalLogLine(
        logsProfile,
        "Database error during candidate profile resolution",
        envelopeRequestIdOf(res),
        "AUTHZ_UNAVAILABLE",
      );
      // The real SQLSTATE rides the redacted cause chain (42P01 is in the
      // serializer's recognized set).
      const err = line.err as { cause?: { code?: string } };
      expect(err.cause?.code).toBe("42P01");
    } finally {
      await faultApp.cleanup();
    }
  }, 120_000);

  it("logout epoch revocation blocked by a real row lock → 503, cookies NOT cleared (#1079 revoke-first invariant)", async () => {
    const logsOut = new LogCapture();
    const faultApp = await buildFaultSchemaApp(logsOut, "apifaultlogout", {
      // Production-shaped budget with a shrunken deadline so the blocked
      // CAS is bounded deterministically.
      budget: { queryDeadlineMs: BUDGET_MS },
    });
    try {
      // Deterministic fault: the seeded admin's row lock is held from the
      // control session. MVCC readers never block, so the logout
      // preHandler (resolveSessionPrincipal: user + assignment reads)
      // resolves normally — the FIRST blocked statement is the epoch CAS
      // UPDATE inside the handler, exactly the R8 revocation stage the
      // db.update shadow approximated.
      const held = await faultApp.control.sql.reserve();
      try {
        await held`BEGIN`;
        await held`SELECT id FROM users WHERE id = ${faultApp.seed.users.adminId} FOR UPDATE`;
        const res = await faultApp.app.inject({
          method: "POST",
          url: "/api/auth/logout",
          cookies: { "auth-token": faultApp.adminToken },
        });
        expect(res.statusCode).toBe(503);
        expect(res.json()).toMatchObject({
          error: { code: "AUTHZ_UNAVAILABLE" },
        });
        // #1079 revoke-first: the durable revocation could not be written,
        // so NO cookie may be cleared (the credential is honestly still
        // live — claiming success would paper over a live session).
        expect(res.headers["set-cookie"]).toBeUndefined();
        const requestId = envelopeRequestIdOf(res);
        const lines = logsOut.find(
          "logout: epoch revocation failed — failing closed with 503",
        );
        expect(lines.length).toBe(1);
        const line = lines[0]!;
        expect(line.requestId).toBe(requestId);
        expect(line.reqId).toBe(requestId);
        expect(line.event).toBe("logout.revocation_failed");
        expect(line.failureCode).toBe("AUTHZ_UNAVAILABLE");
        expect(line.actorId).toBe(faultApp.seed.users.adminId);
        // Structurally the deadline family: the budget carries no
        // statement_timeout, so the row-locked CAS can only be ended by the
        // client-side query deadline.
        const err = line.err as { type: string; cause?: { type: string } };
        expect(err.cause?.type).toBe("db_query_deadline_error");
      } finally {
        await held`ROLLBACK`;
        await held.release();
      }
      // No connection leak: after the lock holder rolled back, the
      // deadline-rejected CAS completes server-side (the documented
      // accepted residual of the deadline) and the app pool serves
      // traffic again.
      await faultApp.conn.sql`SELECT 1`;
    } finally {
      await faultApp.cleanup();
    }
  }, 120_000);
});
