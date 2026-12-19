/**
 * Shared real-PostgreSQL fault-injection test infrastructure for the API
 * auth boundary (#1109 / #1110) — ONE log-capture stack, ONE hand-assembled
 * production app composition, ONE isolated-schema lifecycle. Extracted from
 * the in-file composition PR #1111 landed in authDbFailureSurface.test.ts
 * and extended for the remaining fault families; every auth-chain and
 * adjacent-gate fault suite must reuse THIS module, never fork a second app
 * assembler or schema lifecycle (AGENTS.md §3).
 *
 * Two compositions share one assembler:
 *   - {@link buildIsolatedDbApp}: an app against an ARBITRARY DB URL (dead
 *     DB, proxied URL, listener port) — the URL-addressed failure families.
 *     It is decoupled from `TEST_DB_ISOLATION=worker-database` by
 *     construction: it never routes through `buildTestApp`/the worker-slot
 *     adapter, whose fail-closed URL rule would reject these apps.
 *   - {@link buildFaultSchemaApp}: an app against a schema the test OWNS
 *     (migrated + seeded), plus an unbudgeted control handle for the
 *     destructive DDL / held-lock fault injections. OWNERSHIP
 *     (docs/standards/testing.md §2.8): the schema is created via
 *     `setupIsolatedTestDb` (test_*-prefixed, infra-lock-guarded), the
 *     schema content is production Drizzle migrations + `seed()` only, and
 *     `cleanup()` drops it CASCADE. Destructive DDL (DROP TABLE) is only
 *     ever issued inside this owned schema — never against `public` or a
 *     worker-slot database.
 */
import { Writable } from "node:stream";
import Fastify, { type FastifyInstance } from "fastify";
import fastifyCookie from "@fastify/cookie";
import fp from "fastify-plugin";
import { signJWT } from "@exam/auth/session";
import { hashPassword } from "@exam/auth/password";
import { seed as seedDb, type SeedResult } from "@exam/db/seed";
import { createDatabase, type DatabaseConnection } from "@exam/db/database";
import type { CreatePostgresDatabaseOptions } from "@exam/db/postgres";
import { migratePostgres } from "@exam/db/postgres";
import { resolveTestDbUrl } from "@exam/db/testDb";
import { setupIsolatedTestDb } from "@exam/db/testIsolation";
import type { Database } from "@exam/db/types";
import type { Role } from "@exam/domain";
import apiSurfacePlugin from "./apiSurface.js";
import authPlugin from "../plugins/auth.js";
import authzScopedPlugin from "../plugins/authz.js";
import nowPlugin from "../plugins/now.js";
import zodProviderPlugin from "../plugins/zodProvider.js";
import emailPlugin from "../plugins/email.js";
import auditLifecyclePlugin from "../plugins/auditLifecycle.js";
import admissionClearancePortPlugin from "../plugins/admissionClearancePort.js";
import { setupErrorHandler } from "../plugins/errors.js";
import setupSecurity from "../plugins/security.js";
import {
  getRuntimeConfig,
  resetRuntimeConfigForTest,
} from "../config/runtimeConfig.js";
import {
  REDACT_CONFIG,
  serializeErrorForLog,
  serializeReqForLog,
} from "../lib/logRedaction.js";

/** Captures every pino JSON line emitted by the app under test. */
export class LogCapture extends Writable {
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

/**
 * Production-shaped capturing logger options (mirrors server.ts). The `as
 * never` bridge is needed only because the options are extracted into a
 * factory return value: server.ts passes the identical literal inline, where
 * Fastify's constructor contextually widens `redact`/`serializers`; as a
 * standalone object the independently inferred shape no longer matches
 * Fastify's `logger` parameter type.
 */
export function prodLogger(stream: LogCapture) {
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
export function envelopeRequestIdOf(res: { json: () => unknown }): string {
  return (res.json() as { error: { requestId: string } }).error.requestId;
}

/**
 * A closed local port: every connect attempt fails with ECONNREFUSED —
 * the OS-coded, non-transient, ms-fast DB failure family.
 */
export const DEAD_DB_URL = "postgresql://exam:exam@127.0.0.1:1/exam_test";

/** Hand-minted structurally valid account session token. */
export function mintAccountToken(
  secret: string,
  claims: {
    actorId: string;
    role: Role;
    organizationId: string;
    authEpoch: number;
  },
): string {
  return signJWT(
    {
      actorId: claims.actorId,
      role: claims.role,
      organizationId: claims.organizationId,
      authEpoch: claims.authEpoch,
    },
    secret,
  );
}

/**
 * Hand-assembled full app against an arbitrary DB URL — the production
 * composition (mirrors finishBuildTestApp's plugin sequence minus migrate
 * and seed; postgres.js pools open lazily on first query, so boot must not
 * touch DB). Used by the dead-DB family (unreachable URL), the frozen
 * family (proxied URL + explicit budget) and the listener families; the
 * optional `schemaName` pins `search_path` to a test-owned isolated schema
 * (see {@link buildFaultSchemaApp}). `budget` defaults to the production
 * env-resolved budget (`dbBudgetOptions` semantics) — fault tests that need
 * a shrunken/expanded budget pass explicit values instead of stubbing env,
 * so the shared context's resolved config is never mutated behind another
 * test's back.
 */
export async function buildIsolatedDbApp(
  logs: LogCapture,
  dbUrl: string,
  budget?: CreatePostgresDatabaseOptions,
  schemaName?: string,
): Promise<{ app: FastifyInstance; conn: DatabaseConnection }> {
  process.env.RATE_LIMIT_DISABLED = "true";
  resetRuntimeConfigForTest();
  const conn = await createDatabase(dbUrl, schemaName, budget);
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

/** The dead-DB composition: an app against the ECONNREFUSED URL. */
export async function buildDeadDbApp(logs: LogCapture) {
  return buildIsolatedDbApp(logs, DEAD_DB_URL);
}

/** Handle returned by {@link buildFaultSchemaApp}. */
export interface FaultSchemaApp {
  app: FastifyInstance;
  /** The app's budgeted connection (search-path pinned to the owned schema). */
  conn: DatabaseConnection;
  /**
   * Unbudgeted search-path-pinned handle for the fault injections: destructive
   * DDL inside the owned schema and held locks (reserve() a session, BEGIN,
   * take the lock, ROLLBACK). Deliberately NOT under the app's budget — a
   * shrunken test budget must not cancel the fault holder itself.
   */
  control: DatabaseConnection;
  schemaName: string;
  seed: SeedResult;
  /** JWT minted for the seeded admin (epoch 0, current runtime secret). */
  adminToken: string;
  /** JWT minted for the seeded candidate user (epoch 0, current secret). */
  candidateToken: string;
  /** Closes the app + control pools, then drops the owned schema CASCADE. */
  cleanup: () => Promise<void>;
}

/**
 * Builds a fault-injection app over a schema THIS test owns: an isolated
 * `test_*` schema provisioned via `setupIsolatedTestDb`, migrated with the
 * production Drizzle migrations and seeded with `seed()` (org + admin +
 * candidate with primary role assignments), then the production app assembly
 * (via {@link buildIsolatedDbApp}) pinned to that schema. The setup runs on
 * an unbudgeted connection closed immediately after — the same
 * setup/runtime budget split `finishBuildTestApp` owns (an artificially tight
 * fault budget must not fail migrate/seed).
 *
 * OWNERSHIP: the schema name is unique per call and dropped CASCADE in
 * `cleanup()`; destructive DDL inside it (DROP TABLE …) can never reach
 * `public` or a worker-slot database. `dbUrl` defaults to the canonical
 * `resolveTestDbUrl()` — in worker-database mode that is the base test
 * database, NOT the worker slot, so this composition stays legal in every
 * isolation mode (the schema is the isolation boundary).
 */
export async function buildFaultSchemaApp(
  logs: LogCapture,
  namespace: string,
  opts?: {
    budget?: CreatePostgresDatabaseOptions;
    dbUrl?: string;
  },
): Promise<FaultSchemaApp> {
  const dbUrl = opts?.dbUrl ?? resolveTestDbUrl();
  const iso = await setupIsolatedTestDb({
    namespace,
    databaseUrl: dbUrl,
  });
  const { schemaName } = iso;
  // Pools created below MUST be released on a partial-setup failure — the
  // owned schema is dropped in the catch, but an app/conn/control pool left
  // open would outlive the failure and leak handles into the worker.
  let app: FastifyInstance | undefined;
  let conn: DatabaseConnection | undefined;
  let control: DatabaseConnection | undefined;
  let cleaned = false;
  const releasePools = async () => {
    await app?.close().catch(() => undefined);
    await conn?.sql.end({ timeout: 1 }).catch(() => undefined);
    await control?.sql.end({ timeout: 1 }).catch(() => undefined);
  };
  try {
    // Setup connection: unbudgeted, closed immediately after migrate+seed.
    const setupConn = await createDatabase(dbUrl, schemaName);
    let seedResult: SeedResult;
    try {
      await migratePostgres(setupConn.db, { migrationsSchema: schemaName });
      seedResult = await seedDb(setupConn.db, hashPassword);
    } finally {
      await setupConn.sql.end({ timeout: 1 }).catch(() => undefined);
    }
    ({ app, conn } = await buildIsolatedDbApp(
      logs,
      dbUrl,
      opts?.budget,
      schemaName,
    ));
    control = await createDatabase(dbUrl, schemaName);

    const { adminId, candidateId } = seedResult.users;
    const { jwtSecret } = getRuntimeConfig().authSecret;
    const mint = (actorId: string, role: Role) =>
      mintAccountToken(jwtSecret, {
        actorId,
        role,
        organizationId: seedResult.orgId,
        // Freshly seeded rows carry the DB default epoch (0).
        authEpoch: 0,
      });

    return {
      app,
      conn,
      control,
      schemaName,
      seed: seedResult,
      adminToken: mint(adminId, "Admin"),
      candidateToken: mint(candidateId, "Candidate"),
      cleanup: async () => {
        if (cleaned) return;
        cleaned = true;
        await app!.close().catch(() => undefined);
        await conn!.sql.end({ timeout: 1 }).catch(() => undefined);
        await control!.sql.end({ timeout: 1 }).catch(() => undefined);
        await iso.cleanup();
      },
    };
  } catch (err) {
    // Setup failed midway — release every created pool, still drop the owned
    // schema (idempotent), then surface the failure.
    await releasePools();
    await iso.cleanup().catch(() => undefined);
    throw err;
  }
}
