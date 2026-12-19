/**
 * Auth-boundary DB operational failure surface (#1109) — real-PostgreSQL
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
 * Fault injections:
 *   - dead DB: an ECONNREFUSED URL (OS-coded, ms-fast failure — no retries)
 *   - loader-only failure: isolated schema with user_role_assignments
 *     dropped (42P01) while users stays reachable
 *   - profile-only failure: candidates dropped (42P01) after the user row
 *     resolves
 *   - frozen DB: in-process TCP pause proxy + a small DB_QUERY_DEADLINE_MS
 *     budget (the deadline error family end-to-end)
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import Fastify, { type FastifyInstance } from "fastify";
import fastifyCookie from "@fastify/cookie";
import fp from "fastify-plugin";
import type { FastifyPluginAsync } from "fastify";
import { signJWT } from "@exam/auth/session";
import {
  buildTestApp,
  dbBudgetOptions,
  type TestContext,
} from "../routes/testHelpers.js";
import apiSurfacePlugin from "../routes/apiSurface.js";
import authPlugin from "../plugins/auth.js";
import authzScopedPlugin from "../plugins/authz.js";
import nowPlugin from "../plugins/now.js";
import zodProviderPlugin from "../plugins/zodProvider.js";
import emailPlugin from "../plugins/email.js";
import auditLifecyclePlugin from "../plugins/auditLifecycle.js";
import admissionClearancePortPlugin from "../plugins/admissionClearancePort.js";
import { setupErrorHandler } from "../plugins/errors.js";
import setupSecurity from "../plugins/security.js";
import { resetRuntimeConfigForTest } from "../config/runtimeConfig.js";
import {
  REDACT_CONFIG,
  serializeErrorForLog,
  serializeReqForLog,
} from "../lib/logRedaction.js";
import { createDatabase } from "@exam/db/database";
import type { CreatePostgresDatabaseOptions } from "@exam/db/postgres";
import { startTcpPauseProxy } from "@exam/db/testHelpers/tcpPauseProxy";
import { resolveTestDbUrl } from "@exam/db/testDb";
import type { Database } from "@exam/db/types";

/** Captures every pino JSON line emitted by the app under test. */
class LogCapture extends Writable {
  lines: string[] = [];
  override _write(
    chunk: unknown,
    _enc: BufferEncoding,
    cb: (err?: Error | null) => void,
  ) {
    this.lines.push(String(chunk));
    cb();
  }
  json(): Record<string, unknown>[] {
    const out: Record<string, unknown>[] = [];
    for (const l of this.lines) {
      try {
        out.push(JSON.parse(l) as Record<string, unknown>);
      } catch {
        /* non-JSON line */
      }
    }
    return out;
  }
  find(msg: string): Record<string, unknown>[] {
    return this.json().filter((e) => e.msg === msg);
  }
}

/** Production-shaped capturing logger options (mirrors server.ts). */
function prodLogger(stream: LogCapture) {
  return {
    level: "info",
    redact: REDACT_CONFIG,
    serializers: {
      req: serializeReqForLog,
      err: serializeErrorForLog,
    },
    stream,
  } as never;
}

/** The envelope requestId a client received. */
function envelopeRequestIdOf(res: { json: () => unknown }): string {
  return (res.json() as { error: { requestId: string } }).error.requestId;
}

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

/**
 * A closed local port: every connect attempt fails with ECONNREFUSED —
 * the OS-coded, non-transient, ms-fast DB failure family.
 */
const DEAD_DB_URL = "postgresql://exam:exam@127.0.0.1:1/exam_test";

const apiRoutes: FastifyPluginAsync = async (fastify) => {
  await fastify.register(apiSurfacePlugin, { prefix: "/api" });
};

/**
 * Hand-assembled full app against an arbitrary DB URL — the production
 * composition (mirrors finishBuildTestApp's plugin sequence minus migrate
 * and seed; postgres.js pools open lazily on first query, so boot must not
 * touch DB). Used by the dead-DB family (unreachable URL) and the frozen
 * family (proxied URL + explicit budget): buildTestApp's worker-database
 * branch provisions its database from the environment and cannot honor a
 * URL override, so URL-addressed failure-injection apps must not ride it.
 */
async function buildIsolatedDbApp(
  logs: LogCapture,
  dbUrl: string,
  budget?: CreatePostgresDatabaseOptions,
) {
  process.env.RATE_LIMIT_DISABLED = "true";
  resetRuntimeConfigForTest();
  const conn = await createDatabase(dbUrl, undefined, budget);
  const dbPlugin = fp(async (fastify: FastifyInstance) => {
    fastify.decorate<Database>("db", conn.db);
  });
  const app = Fastify({ logger: prodLogger(logs) });
  setupSecurity(app);
  setupErrorHandler(app);
  await app.register(zodProviderPlugin);
  await app.register(fastifyCookie);
  await app.register(dbPlugin);
  await app.register(auditLifecyclePlugin);
  await app.register(nowPlugin);
  await app.register(authPlugin);
  await app.register(authzScopedPlugin);
  await app.register(emailPlugin);
  await app.register(admissionClearancePortPlugin);
  await app.register(apiSurfacePlugin, { prefix: "/api" });
  await app.ready();
  return { app, conn };
}

/** Hand-minted structurally valid account session token. */
function mintAccountToken(secret: string): string {
  return signJWT(
    {
      actorId: "user-surface-1",
      role: "Admin",
      organizationId: "org-surface-1",
      authEpoch: 0,
    },
    secret,
  );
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
    deadApp = await buildIsolatedDbApp(deadLogs, DEAD_DB_URL);
  }, 60_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    await deadApp.conn.sql.end({ timeout: 1 }).catch(() => undefined);
    await deadApp.app.close().catch(() => undefined);
    await ctx.cleanup();
  }, 60_000);

  it("dead DB + valid account session → 503 AUTHZ_UNAVAILABLE with unified operational log line", async () => {
    const token = mintAccountToken("auth-db-failure-surface-secret");
    const t0 = Date.now();
    const res = await deadApp.app.inject({
      method: "GET",
      url: "/api/system/health",
      cookies: { "auth-token": token },
    });
    const durMs = Date.now() - t0;
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({
      error: { code: "AUTHZ_UNAVAILABLE" },
    });
    // OS-coded ECONNREFUSED is non-transient: the failure is ms-fast.
    expect(durMs).toBeLessThan(2000);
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

  it("dead DB + anonymous request → fast 401 AUTH_REQUIRED (pre-DB exit, no operational log)", async () => {
    // Scoped capture: this test shares the dead app with the previous one.
    deadLogs.lines.length = 0;
    const t0 = Date.now();
    const res = await deadApp.app.inject({
      method: "GET",
      url: "/api/system/health",
    });
    expect(Date.now() - t0).toBeLessThan(2000);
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
    const token = mintAccountToken("auth-db-failure-surface-secret");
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

  // The loader-only (42P01) and profile-only failure compositions are owned
  // by the E14 seam tests (loader db_error/throw → 503 with requestId/reqId
  // assertions) and by the real-driver 42P01 classification test in
  // @exam/db's postgresBudget suite; dropping tables in the shared worker
  // slot here would poison the slot for subsequent files.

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
      const token = mintAccountToken("auth-db-failure-surface-secret");
      const t0 = Date.now();
      const res = await app4.app.inject({
        method: "GET",
        url: "/api/system/health",
        cookies: { "auth-token": token },
      });
      const elapsed = Date.now() - t0;
      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({
        error: { code: "AUTHZ_UNAVAILABLE" },
      });
      // The API budget, not the gateway, ended the request.
      expect(elapsed).toBeLessThan(2000);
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
});
