import { randomUUID } from "node:crypto";
import Fastify, {
  type FastifyLoggerOptions,
  type FastifyPluginAsync,
} from "fastify";
import fastifyCookie from "@fastify/cookie";
import fp from "fastify-plugin";
import { drizzle } from "drizzle-orm/postgres-js";
import authPlugin from "../plugins/auth.js";
import authzScopedPlugin from "../plugins/authz.js";
import rateLimitPlugin from "../plugins/rateLimit.js";
import nowPlugin from "../plugins/now.js";
import zodProviderPlugin from "../plugins/zodProvider.js";
import emailPlugin from "../plugins/email.js";
import auditLifecyclePlugin from "../plugins/auditLifecycle.js";
import type { AuditDrainResult } from "../plugins/auditLifecycle.js";
import { setupErrorHandler } from "../plugins/errors.js";
import setupSecurity from "../plugins/security.js";
import admissionClearancePortPlugin from "../plugins/admissionClearancePort.js";
import { hashPassword } from "@exam/auth/password";
import { createDatabase, type DatabaseConnection } from "@exam/db/database";
import type { CreatePostgresDatabaseOptions } from "@exam/db/postgres";
import { migratePostgres } from "@exam/db/postgres";
import { schema, type AssignableRole } from "@exam/db/schema/pg";
import { sql } from "drizzle-orm";
import { resolveTestDbUrl } from "@exam/db/testDb";
import { signJWT } from "@exam/auth/session";
import {
  getRuntimeConfig,
  resetRuntimeConfigForTest,
} from "../config/runtimeConfig.js";
import { seed } from "@exam/db/seed";
import type { Database } from "@exam/db/types";
import { createUserRepo } from "@exam/db/repository/userRepo";
import { eq } from "drizzle-orm";
import type { Role } from "@exam/domain";
import { createCandidateFieldRepo } from "@exam/db/repository/candidateFieldRepo";
import {
  setupIsolatedTestDb,
  isTestDbIsolationEnabled,
  type IsolatedTestDb,
} from "@exam/db/testIsolation";
import { cleanupOrganizationTestData as cleanupOrganizationTree } from "@exam/db/testCleanup";
import { truncateBusinessTables } from "@exam/db/testWorkerDatabase";
import {
  setupApiTestDatabaseFromEnv,
  isWorkerDatabaseMode,
  type ApiTestDatabaseHandle,
} from "./testDatabase.js";
import {
  FixtureLifecycle,
  FixtureLifecycleError,
  FixtureQuiescenceBlockedError,
  FixtureReleaseBlockedError,
  FixtureResourceRegistry,
  summarizeResourceRelease,
  type QuiescenceProof,
  type ReleaseOutcome,
  type ResourceReleaseRecord,
} from "../testing/fixtureLifecycle.js";
import { wrapSqlClientForLifecycle } from "../testing/fixtureSqlTracking.js";
import {
  createFixtureAppPlugin,
  createFixtureAppTracker,
  type FixtureAppTracker,
} from "../testing/fixtureAppPlugin.js";
import {
  getAbandonedLoopWork,
  subscribeLoopWorkChanges,
} from "../lib/loopShutdown.js";
import {
  getFixturePreparationCounters,
  recordFixturePreparationStep,
  traceFixtureEvent,
} from "../testing/fixtureInstrumentation.js";

/**
 * The DB connection budget the test harness composes with — the SAME values
 * the production `dbPlugin` passes (#1109), read from runtime config so env
 * overrides (e.g. a shrunken `DB_QUERY_DEADLINE_MS` for deadline tests)
 * reach the harness connection exactly as they reach the server. The test
 * harness is the production composition, not a second database layer.
 * Exported so failure-injection tests that hand-assemble an app against an
 * isolated URL can wire the identical budget.
 */
export function dbBudgetOptions(): CreatePostgresDatabaseOptions {
  const { database } = getRuntimeConfig();
  return {
    connectTimeoutMs: database.connectTimeoutMs,
    statementTimeoutMs: database.statementTimeoutMs,
    queryDeadlineMs: database.queryDeadlineMs,
  };
}

/**
 * Module-level flag: has the business-data reset for the CURRENT test file
 * already run?
 *
 * Lifetime is PER FILE by construction: Vitest `isolate: true` resets this
 * module registry after every test file, so the first buildTestApp of each
 * file in worker-database mode performs `resetPostgres()` and later builds
 * inside the same file skip it. That is the required contract, not an
 * accident:
 *
 * - Sequential files share one worker-slot database (the worker-DB bootstrap
 *   has slot lifetime — see the @exam/db testWorkerDatabase bootstrap
 *   registry), so each file must clear the business rows its predecessor
 *   left on the slot, plus rows left by previous runs (`seed()` upserts on
 *   the org slug; unbounded accumulation eventually breaks pagination
 *   assertions).
 * - Multi-build files (a shared beforeAll ctx plus in-test rebuilds) must NOT
 *   truncate between builds: a later build would wipe ctx.org out from under
 *   the still-referenced context (FK violations).
 *
 * INVARIANT: do NOT give this flag worker-global (slot) lifetime — the
 * per-file business-data reset IS the cross-file isolation boundary on a
 * shared slot database. Only the bootstrap fact has slot lifetime.
 */
let fileBusinessDataReset = false;

/**
 * Roles that are not assignable through the role-assignment surface. Used for
 * negative fixtures that prove users.role is not authority.
 */
export const UNSUPPORTED_ROLES = [
  "SuperAdmin",
  "ContentManager",
  "ResultViewer",
] as const;
/** Union type of unsupported role string literals. */
export type UnsupportedRole = (typeof UNSUPPORTED_ROLES)[number];

let _counter = 0;
/**
 * Generates a unique string prefix using the current timestamp and an
 * incrementing counter, useful for creating non-colliding test data.
 */
export function uniquePrefix(): string {
  _counter++;
  return `${Date.now().toString(36)}-${_counter}`;
}

// WHY module scope is enough: vitest runs every test file in its own OS
// process (probe-verified for both the serial file-schema lane and the
// worker-database lane), so this Map is never shared across files and its
// lifetime is exactly one test-file process.
const passwordHashCache = new Map<string, Promise<string>>();

/**
 * `hashPassword` for fixture users: one Argon2id computation per plaintext
 * per test-file process.
 *
 * INVARIANT: every caller receives a real Argon2id hash of `password` that
 * `verifyPassword` accepts; concurrent callers share one computation; a
 * rejected computation is evicted, never served again.
 *
 * WHY: the fixtures hash the same few fixed passwords for every seeded user,
 * org and role user, and Argon2id is deliberately slow — a fresh salt per
 * fixture row buys nothing, the hash only has to verify.
 */
export function hashTestPasswordCached(password: string): Promise<string> {
  const cached = passwordHashCache.get(password);
  if (cached) {
    return cached;
  }
  const hash = hashPassword(password);
  passwordHashCache.set(password, hash);
  void hash.catch(() => passwordHashCache.delete(password));
  return hash;
}

/**
 * Fastify plugin that decorates the instance with a database connection.
 */
function createDbPlugin(db: Database) {
  return fp(async (fastify) => {
    fastify.decorate("db", db);
  });
}

type TestUser = typeof schema.users.$inferSelect;

type TestOrganization = typeof schema.organizations.$inferSelect;

/**
 * Context returned by buildTestApp, containing the Fastify instance,
 * database, cleanup function, seeded org/users, auth tokens, and
 * a time-override helper for deterministic test scenarios.
 */
export interface TestContext {
  app: ReturnType<typeof Fastify>;
  db: Database;
  conn: Awaited<ReturnType<typeof createDatabase>>;
  cleanup: (options?: { timeoutMs?: number }) => Promise<void>;
  org: TestOrganization;
  admin: TestUser;
  candidate: TestUser;
  adminToken: string;
  candidateToken: string;
  setNow: (now: Date | null) => void;
  drainAuditWrites: () => Promise<AuditDrainResult>;
  drainAuditWritesStrict: () => Promise<void>;
  /** Fixture topology selected for this context. */
  topology: FixtureTopology;
  /** Owned isolated schema name (undefined in worker/shared topology). */
  schemaName: string | undefined;
  /** Lifecycle authority owning admission, work tracking and quiescence. */
  lifecycle: FixtureLifecycle;
  /** Close admission and wait for a quiescence proof (bounded). */
  quiesce: (options?: { timeoutMs?: number }) => Promise<QuiescenceProof>;
  /**
   * Run a destructive reset only after proving quiescence. The callback
   * receives the fixture-owned raw database capability; the capability is not
   * reachable outside a quiescence-gated reset.
   */
  withQuiescentReset: <T>(
    label: string,
    operation: (reset: {
      db: Database;
      proof: QuiescenceProof;
    }) => Promise<T> | T,
    options?: { timeoutMs?: number },
  ) => Promise<T>;
  /** Quiescence-gated organization tree cleanup (FK-safe, org-isolated). */
  cleanupOrganizationData: (
    orgId: string,
    options?: { timeoutMs?: number },
  ) => Promise<void>;
}

type SeedResult = Awaited<ReturnType<typeof seed>>;
type FixtureTopology = "file-schema" | "worker-database" | "shared";

const DEFAULT_FIXTURE_WAIT_TIMEOUT_MS = 10_000;

export class FixtureInitializationError extends Error {
  readonly code = "FIXTURE_INITIALIZATION";
  readonly cleanupOutcome: ReleaseOutcome;
  constructor(primary: unknown, cleanupOutcome: ReleaseOutcome) {
    const cleanupText = cleanupOutcome.error
      ? `; cleanup failures: ${cleanupOutcome.error.message}`
      : "";
    super(
      `fixture initialization failed: ${describeError(primary)}${cleanupText}`,
    );
    this.name = "FixtureInitializationError";
    this.cause = primary;
    this.cleanupOutcome = cleanupOutcome;
  }
  get releaseRecords(): readonly ResourceReleaseRecord[] {
    return this.cleanupOutcome.records;
  }
}

function describeError(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  return String(err);
}

export interface FixtureSeededIdentity {
  org: TestOrganization;
  admin: TestUser;
  candidate: TestUser;
  adminToken: string;
  candidateToken: string;
}

/**
 * Injectable runtime boundary for fixture assembly. Production test helpers
 * use {@link apiFixtureRuntime}; fault-injection tests wrap individual
 * operations to exercise init/cleanup failure paths without duplicating the
 * fixture implementation.
 */
export interface ApiFixtureRuntime {
  setupIsolatedSchema(options: {
    namespace: string;
    databaseUrl: string;
  }): Promise<IsolatedTestDb>;
  setupWorkerAdapter(options: {
    namespace: string;
    databaseUrl?: string;
  }): Promise<ApiTestDatabaseHandle>;
  createDatabase(
    databaseUrl?: string,
    searchPath?: string,
    options?: CreatePostgresDatabaseOptions,
  ): Promise<DatabaseConnection>;
  migratePostgres(
    db: Database,
    options?: { migrationsSchema?: string },
  ): Promise<void>;
  seed(
    db: Database,
    hashFn: (password: string) => Promise<string>,
  ): Promise<SeedResult>;
  ready(app: FastifyInstance): Promise<void>;
  closeApp(app: FastifyInstance): Promise<void>;
  prepareSeededIdentity(args: {
    db: Database;
    seedResult: SeedResult;
    jwtSecret: string;
  }): Promise<FixtureSeededIdentity>;
}

export const apiFixtureRuntime: ApiFixtureRuntime = {
  setupIsolatedSchema(options) {
    return setupIsolatedTestDb(options);
  },
  setupWorkerAdapter(options) {
    return setupApiTestDatabaseFromEnv(options);
  },
  createDatabase(databaseUrl, searchPath, options) {
    return createDatabase(databaseUrl, searchPath, options);
  },
  async migratePostgres(db, options) {
    recordFixturePreparationStep("migrate");
    await migratePostgres(db, options);
  },
  async seed(db, hashFn) {
    recordFixturePreparationStep("seed");
    return seed(db, hashFn);
  },
  ready(app) {
    return app.ready();
  },
  closeApp(app) {
    return app.close();
  },
  async prepareSeededIdentity({ db, seedResult, jwtSecret }) {
    const orgRows = await db
      .select()
      .from(schema.organizations)
      .where(eq(schema.organizations.id, seedResult.orgId));
    const org = orgRows[0];
    if (!org) {
      throw new Error(`seed identity missing organization ${seedResult.orgId}`);
    }
    const adminRows = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.id, seedResult.users.adminId));
    const admin = adminRows[0];
    if (!admin) {
      throw new Error(
        `seed identity missing admin ${seedResult.users.adminId}`,
      );
    }
    const candidateRows = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.id, seedResult.users.candidateId));
    const candidate = candidateRows[0];
    if (!candidate) {
      throw new Error(
        `seed identity missing candidate ${seedResult.users.candidateId}`,
      );
    }
    const adminToken = signJWT(
      {
        actorId: admin.id,
        role: admin.role as Role,
        organizationId: admin.organizationId,
        authEpoch: admin.authEpoch,
      },
      jwtSecret,
    );
    const candidateToken = signJWT(
      {
        actorId: candidate.id,
        role: candidate.role as Role,
        organizationId: candidate.organizationId,
        authEpoch: candidate.authEpoch,
      },
      jwtSecret,
    );
    return { org, admin, candidate, adminToken, candidateToken };
  },
};

export type PreparedSchemaTopology = FixtureTopology;

/**
 * Explicit preparation result for a schema/database prepared once per suite.
 * Only a handle carrying the positive `prepared-test-schema` brand and the
 * `preparation` facts lets buildTestApp skip migrate/seed; passing a plain
 * schemaName never skips preparation.
 */
export interface PreparedTestSchema {
  readonly kind: "prepared-test-schema";
  readonly topology: PreparedSchemaTopology;
  readonly databaseUrl: string;
  readonly schemaName: string | undefined;
  readonly seedResult: SeedResult;
  readonly preparation: {
    readonly migrated: true;
    readonly seeded: true;
    readonly createdAtMonotonicMs: number;
  };
  /** Strict, shared-outcome release of fixture-owned preparation resources. */
  dispose(): Promise<void>;
}

function assertPreparedSchema(value: PreparedTestSchema): void {
  if (
    value.kind !== "prepared-test-schema" ||
    value.preparation?.migrated !== true ||
    value.preparation?.seeded !== true
  ) {
    throw new FixtureLifecycleError(
      "buildTestApp requires an explicit PreparedTestSchema handle to skip migration/seeding",
    );
  }
}

async function abortPreparedInitialization(
  primary: unknown,
  resources: FixtureResourceRegistry,
): Promise<never> {
  const records = await resources.releaseAll();
  const outcome = summarizeResourceRelease(records);
  traceFixtureEvent({
    event: "prepare-failed",
    error: describeError(primary),
    releases: records.map((r) => ({ name: r.name, status: r.status })),
  });
  throw new FixtureInitializationError(primary, outcome);
}

/**
 * Prepare (create schema, migrate, seed) a shared database once for a suite.
 * The returned handle owns the prepared facts and its strict disposal; every
 * buildTestApp built from it performs no migrate/seed/reset work.
 */
export async function prepareSharedTestSchema(options: {
  namespace: string;
  databaseUrl?: string;
}): Promise<PreparedTestSchema> {
  const createdAt = performance.now();
  const baseUrl = options.databaseUrl ?? TEST_DB_URL;
  const resources = new FixtureResourceRegistry();

  if (isWorkerDatabaseMode()) {
    const adapter = await apiFixtureRuntime.setupWorkerAdapter({
      namespace: options.namespace,
      ...(options.databaseUrl ? { databaseUrl: options.databaseUrl } : {}),
    });
    resources.register("worker-adapter", { release: () => adapter.close() });
    try {
      recordFixturePreparationStep("resetPostgres");
      await adapter.resetPostgres();
    } catch (err) {
      return abortPreparedInitialization(err, resources);
    }
    fileBusinessDataReset = true;
    let setupConn: DatabaseConnection;
    try {
      setupConn = await apiFixtureRuntime.createDatabase(adapter.databaseUrl);
    } catch (err) {
      return abortPreparedInitialization(err, resources);
    }
    resources.register("setup-connection", {
      release: () => setupConn.sql.end(),
    });
    let seedResult: SeedResult;
    try {
      seedResult = await apiFixtureRuntime.seed(
        setupConn.db,
        hashTestPasswordCached,
      );
    } catch (err) {
      return abortPreparedInitialization(err, resources);
    }
    const release = await resources.releaseOne("setup-connection");
    if (release.status !== "released") {
      return abortPreparedInitialization(
        new FixtureLifecycleError(
          "prepared schema setup connection release failed",
          release.error ?? release.reason,
        ),
        resources,
      );
    }
    const adapterRelease = await resources.releaseOne("worker-adapter");
    if (adapterRelease.status !== "released") {
      return abortPreparedInitialization(
        new FixtureLifecycleError(
          "prepared schema worker adapter release failed",
          adapterRelease.error ?? adapterRelease.reason,
        ),
        resources,
      );
    }
    let disposed: Promise<void> | undefined;
    const handle: PreparedTestSchema = {
      kind: "prepared-test-schema",
      topology: "worker-database",
      databaseUrl: adapter.databaseUrl,
      schemaName: undefined,
      seedResult,
      preparation: {
        migrated: true,
        seeded: true,
        createdAtMonotonicMs: createdAt,
      },
      dispose() {
        disposed ??= Promise.resolve();
        return disposed;
      },
    };
    traceFixtureEvent({
      event: "prepare",
      topology: handle.topology,
      schema: null,
      seedRows: 1,
    });
    return handle;
  }

  if (isTestDbIsolationEnabled()) {
    const iso = await apiFixtureRuntime.setupIsolatedSchema({
      namespace: options.namespace,
      databaseUrl: baseUrl,
    });
    recordFixturePreparationStep("createSchema");
    resources.register("prepared-schema", {
      dependsOn: ["setup-connection"],
      release: async () => {
        recordFixturePreparationStep("dropSchema");
        await iso.cleanupStrict();
      },
    });
    let setupConn: DatabaseConnection;
    try {
      setupConn = await apiFixtureRuntime.createDatabase(
        baseUrl,
        iso.schemaName,
      );
    } catch (err) {
      return abortPreparedInitialization(err, resources);
    }
    resources.register("setup-connection", {
      release: () => setupConn.sql.end(),
    });
    let seedResult: SeedResult;
    try {
      await apiFixtureRuntime.migratePostgres(setupConn.db, {
        migrationsSchema: iso.schemaName,
      });
      seedResult = await apiFixtureRuntime.seed(
        setupConn.db,
        hashTestPasswordCached,
      );
    } catch (err) {
      return abortPreparedInitialization(err, resources);
    }
    const release = await resources.releaseOne("setup-connection");
    if (release.status !== "released") {
      return abortPreparedInitialization(
        new FixtureLifecycleError(
          "prepared schema setup connection release failed",
          release.error ?? release.reason,
        ),
        resources,
      );
    }
    resources.claim("prepared-schema");
    let disposed: Promise<void> | undefined;
    const handle: PreparedTestSchema = {
      kind: "prepared-test-schema",
      topology: "file-schema",
      databaseUrl: baseUrl,
      schemaName: iso.schemaName,
      seedResult,
      preparation: {
        migrated: true,
        seeded: true,
        createdAtMonotonicMs: createdAt,
      },
      dispose() {
        disposed ??= (async () => {
          recordFixturePreparationStep("dropSchema");
          await iso.cleanupStrict();
        })();
        return disposed;
      },
    };
    traceFixtureEvent({
      event: "prepare",
      topology: handle.topology,
      schema: iso.schemaName,
    });
    return handle;
  }

  // Legacy shared-public path (TEST_DB_ISOLATION=0): preparation is still run
  // once; there is no owned schema to drop.
  let setupConn: DatabaseConnection;
  try {
    setupConn = await apiFixtureRuntime.createDatabase(baseUrl);
  } catch (err) {
    return abortPreparedInitialization(err, resources);
  }
  resources.register("setup-connection", {
    release: () => setupConn.sql.end(),
  });
  let seedResult: SeedResult;
  try {
    await apiFixtureRuntime.migratePostgres(setupConn.db);
    seedResult = await apiFixtureRuntime.seed(
      setupConn.db,
      hashTestPasswordCached,
    );
  } catch (err) {
    return abortPreparedInitialization(err, resources);
  }
  const release = await resources.releaseOne("setup-connection");
  if (release.status !== "released") {
    return abortPreparedInitialization(
      new FixtureLifecycleError(
        "prepared schema setup connection release failed",
        release.error ?? release.reason,
      ),
      resources,
    );
  }
  let disposed: Promise<void> | undefined;
  const handle: PreparedTestSchema = {
    kind: "prepared-test-schema",
    topology: "shared",
    databaseUrl: baseUrl,
    schemaName: undefined,
    seedResult,
    preparation: {
      migrated: true,
      seeded: true,
      createdAtMonotonicMs: createdAt,
    },
    dispose() {
      disposed ??= Promise.resolve();
      return disposed;
    },
  };
  return handle;
}

const TEST_DB_URL = resolveTestDbUrl();

interface FixtureAppEntry {
  app: FastifyInstance;
  resourceName: string;
}

interface FixtureInternalState {
  lifecycle: FixtureLifecycle;
  resources: FixtureResourceRegistry;
  rawDb: Database;
  trackedDb: Database;
  runtime: ApiFixtureRuntime;
  tracker: FixtureAppTracker;
  apps: FixtureAppEntry[];
  secondaryAppCounter: number;
  schemaExtraDeps: Set<string>;
  topology: FixtureTopology;
  schemaName: string | undefined;
  cleanupTimeoutMs: number;
  unregisterLoopSource: () => void;
}

const fixtureInternals = new WeakMap<TestContext, FixtureInternalState>();

function abandonedLoopWorkCount(state: FixtureInternalState): number {
  let count = 0;
  for (const entry of state.apps) {
    count += getAbandonedLoopWork(entry.app).length;
  }
  return count;
}

async function waitForAbandonedLoopWork(
  state: FixtureInternalState,
  timeoutMs: number,
): Promise<void> {
  const lifecycle = state.lifecycle;
  const deadline = lifecycle.now() + timeoutMs;
  while (abandonedLoopWorkCount(state) > 0) {
    const remaining = deadline - lifecycle.now();
    if (remaining <= 0) {
      const pending = abandonedLoopWorkCount(state);
      throw new FixtureQuiescenceBlockedError({
        generation: lifecycle.generation,
        timeoutMs,
        pendingWork: lifecycle.pendingWorkDescriptors(),
        pendingSources: [{ label: "abandoned-loop-work", pending }],
      });
    }
    await new Promise<void>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let unsubscribe: (() => void) | undefined;
      const wake = () => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        unsubscribe?.();
        resolve();
      };
      unsubscribe = subscribeLoopWorkChanges(wake);
      timer = setTimeout(wake, Math.max(1, Math.ceil(remaining)));
      timer.unref?.();
    });
  }
}

async function closeRuntimeApp(
  app: FastifyInstance,
  runtime: ApiFixtureRuntime,
  tracker: FixtureAppTracker,
): Promise<void> {
  if (tracker.isClosed(app)) return;
  await runtime.closeApp(app);
  tracker.markClosed(app);
}

async function abortFixtureInitialization(
  primary: unknown,
  lifecycle: FixtureLifecycle,
  resources: FixtureResourceRegistry,
): Promise<never> {
  const records = await resources.releaseAll();
  const outcome = summarizeResourceRelease(records);
  const error =
    primary instanceof FixtureInitializationError
      ? primary
      : new FixtureInitializationError(primary, outcome);
  try {
    lifecycle.markInitializationFailed(error);
  } catch {
    // The lifecycle may already be failed; keep the primary error.
  }
  traceFixtureEvent({
    event: "init-failed",
    error: describeError(primary),
    releases: records.map((r) => ({
      name: r.name,
      status: r.status,
      error: r.error === undefined ? undefined : describeError(r.error),
    })),
  });
  throw error;
}

/**
 * Builds a fully configured Fastify test application with fixture-owned
 * PostgreSQL resources, exception-safe acquisition/release, admission-gated
 * request tracking and quiescence proof. Production test suites call
 * {@link buildTestApp}; fault-injection tests call this with a wrapped runtime.
 */
export async function buildTestAppWithRuntime(
  routePlugin: FastifyPluginAsync,
  opts:
    | {
        prefix?: string;
        rateLimit?: boolean;
        databaseUrl?: string;
        schemaName?: string;
        logger?: FastifyLoggerOptions;
        preparedSchema?: PreparedTestSchema;
      }
    | undefined,
  runtime: ApiFixtureRuntime,
): Promise<TestContext> {
  const lifecycle = new FixtureLifecycle();
  const resources = new FixtureResourceRegistry({
    clock: () => lifecycle.now(),
  });
  const { tracker } = createFixtureAppTracker();
  const initStartedAt = lifecycle.now();
  const stateRef: FixtureInternalState = {
    lifecycle,
    resources,
    rawDb: undefined as unknown as Database,
    trackedDb: undefined as unknown as Database,
    runtime,
    tracker,
    apps: [],
    secondaryAppCounter: 0,
    schemaExtraDeps: new Set<string>(),
    topology: "shared",
    schemaName: undefined,
    cleanupTimeoutMs: DEFAULT_FIXTURE_WAIT_TIMEOUT_MS,
    unregisterLoopSource: () => {},
  };
  stateRef.unregisterLoopSource = lifecycle.addPendingSource({
    label: "abandoned-loop-work",
    pending: () => abandonedLoopWorkCount(stateRef),
    subscribe: (listener) => subscribeLoopWorkChanges(listener),
  });

  const prepared = opts?.preparedSchema;
  if (prepared) {
    assertPreparedSchema(prepared);
    if (
      opts?.schemaName !== undefined &&
      opts.schemaName !== prepared.schemaName
    ) {
      throw new FixtureLifecycleError(
        `explicit schemaName ${opts.schemaName} conflicts with prepared schema ${String(prepared.schemaName)}`,
      );
    }
    if (
      opts?.databaseUrl !== undefined &&
      opts.databaseUrl !== prepared.databaseUrl
    ) {
      throw new FixtureLifecycleError(
        `explicit databaseUrl conflicts with prepared schema databaseUrl`,
      );
    }
  }

  let seedResult: SeedResult | undefined;
  let poolUrl: string;
  let poolSearchPath: string | undefined;
  let setupUrl: string | undefined;
  let setupSearchPath: string | undefined;
  let needSetupConnection = true;
  let runMigrations = true;
  let runSeed = true;
  let ownedSchema: IsolatedTestDb | undefined;

  if (prepared) {
    seedResult = prepared.seedResult;
    poolUrl = prepared.databaseUrl;
    poolSearchPath = prepared.schemaName;
    needSetupConnection = false;
    runMigrations = false;
    runSeed = false;
    stateRef.topology = prepared.topology;
    stateRef.schemaName = prepared.schemaName;
  } else if (opts?.schemaName !== undefined) {
    // Explicit caller-owned schema: preparation runs on every build (schemaName
    // alone is NOT proof of preparation), and the schema is never dropped here.
    const baseUrl = opts.databaseUrl ?? TEST_DB_URL;
    poolUrl = baseUrl;
    poolSearchPath = opts.schemaName;
    setupUrl = baseUrl;
    setupSearchPath = opts.schemaName;
    runMigrations = true;
    runSeed = true;
    stateRef.topology = "file-schema";
    stateRef.schemaName = opts.schemaName;
  } else if (isWorkerDatabaseMode()) {
    let adapter: ApiTestDatabaseHandle;
    try {
      adapter = await runtime.setupWorkerAdapter({
        namespace: "api",
        ...(opts?.databaseUrl ? { databaseUrl: opts.databaseUrl } : {}),
      });
    } catch (err) {
      throw new FixtureInitializationError(err, summarizeResourceRelease([]));
    }
    resources.register("worker-adapter", { release: () => adapter.close() });
    if (!fileBusinessDataReset) {
      try {
        recordFixturePreparationStep("resetPostgres");
        await adapter.resetPostgres();
      } catch (err) {
        return await abortFixtureInitialization(err, lifecycle, resources);
      }
      fileBusinessDataReset = true;
    }
    poolUrl = adapter.databaseUrl;
    poolSearchPath = undefined;
    setupUrl = adapter.databaseUrl;
    setupSearchPath = undefined;
    runMigrations = false;
    runSeed = true;
    stateRef.topology = "worker-database";
    stateRef.schemaName = undefined;
  } else if (isTestDbIsolationEnabled()) {
    const baseUrl = opts?.databaseUrl ?? TEST_DB_URL;
    let iso: IsolatedTestDb;
    try {
      iso = await runtime.setupIsolatedSchema({
        namespace: "api",
        databaseUrl: baseUrl,
      });
    } catch (err) {
      throw new FixtureInitializationError(err, summarizeResourceRelease([]));
    }
    recordFixturePreparationStep("createSchema");
    ownedSchema = iso;
    const schemaName = iso.schemaName;
    resources.register("schema", {
      dependsOn: () => [
        ...stateRef.apps.map((entry) => entry.resourceName),
        ...[...stateRef.schemaExtraDeps].filter((name) => resources.has(name)),
      ],
      release: async () => {
        recordFixturePreparationStep("dropSchema");
        await iso.cleanupStrict();
      },
    });
    poolUrl = baseUrl;
    poolSearchPath = schemaName;
    setupUrl = baseUrl;
    setupSearchPath = schemaName;
    runMigrations = true;
    runSeed = true;
    stateRef.topology = "file-schema";
    stateRef.schemaName = schemaName;
  } else {
    // Legacy shared-public path (isolation explicitly disabled).
    const baseUrl = opts?.databaseUrl ?? TEST_DB_URL;
    poolUrl = baseUrl;
    poolSearchPath = undefined;
    setupUrl = baseUrl;
    setupSearchPath = undefined;
    runMigrations = true;
    runSeed = true;
    stateRef.topology = "shared";
    stateRef.schemaName = undefined;
  }

  if (needSetupConnection) {
    let setupConn: DatabaseConnection;
    try {
      setupConn = await runtime.createDatabase(setupUrl!, setupSearchPath);
    } catch (err) {
      return await abortFixtureInitialization(err, lifecycle, resources);
    }
    resources.register("setup-connection", {
      release: () => setupConn.sql.end(),
    });
    stateRef.schemaExtraDeps.add("setup-connection");
    let setupError: unknown;
    try {
      if (runMigrations) {
        await runtime.migratePostgres(
          setupConn.db,
          setupSearchPath ? { migrationsSchema: setupSearchPath } : undefined,
        );
      }
      if (runSeed) {
        seedResult = await runtime.seed(setupConn.db, hashTestPasswordCached);
      }
    } catch (err) {
      setupError = err;
    }
    const release = await resources.releaseOne("setup-connection");
    if (setupError !== undefined) {
      return await abortFixtureInitialization(setupError, lifecycle, resources);
    }
    if (release.status !== "released") {
      return await abortFixtureInitialization(
        new FixtureLifecycleError(
          "setup connection release failed during fixture initialization",
          release.error ?? release.reason,
        ),
        lifecycle,
        resources,
      );
    }
  }
  if (!seedResult) {
    return await abortFixtureInitialization(
      new FixtureLifecycleError("fixture seed result was not produced"),
      lifecycle,
      resources,
    );
  }
  const resolvedSeedResult: SeedResult = seedResult;

  let rawConn: DatabaseConnection;
  try {
    rawConn = await runtime.createDatabase(
      poolUrl,
      poolSearchPath,
      dbBudgetOptions(),
    );
  } catch (err) {
    return await abortFixtureInitialization(err, lifecycle, resources);
  }
  stateRef.rawDb = rawConn.db;
  const rawSqlClose = rawConn.sql;
  resources.register("runtime-pool", {
    dependsOn: () => stateRef.apps.map((entry) => entry.resourceName),
    release: async () => {
      await waitForAbandonedLoopWork(stateRef, stateRef.cleanupTimeoutMs);
      await rawSqlClose.end();
    },
  });
  stateRef.schemaExtraDeps.add("runtime-pool");

  const trackedSql = wrapSqlClientForLifecycle(rawConn.sql, lifecycle);
  const trackedDb = drizzle(trackedSql, { schema }) as unknown as Database;
  stateRef.trackedDb = trackedDb;

  let app: FastifyInstance | undefined;
  let identity: FixtureSeededIdentity | undefined;
  try {
    if (opts?.rateLimit) {
      delete process.env.RATE_LIMIT_DISABLED;
    } else {
      process.env.RATE_LIMIT_DISABLED = "true";
    }
    resetRuntimeConfigForTest();

    app =
      opts?.logger !== undefined ? Fastify({ logger: opts.logger }) : Fastify();
    const appResourceName = "app:primary";
    resources.register(appResourceName, {
      release: () => closeRuntimeApp(app!, runtime, tracker),
    });
    stateRef.apps.push({ app, resourceName: appResourceName });
    stateRef.schemaExtraDeps.add(appResourceName);

    setupSecurity(app);
    setupErrorHandler(app);
    await app.register(zodProviderPlugin);
    await app.register(fastifyCookie);
    await app.register(createDbPlugin(trackedDb));
    await app.register(auditLifecyclePlugin);
    await app.register(createFixtureAppPlugin(lifecycle, tracker));
    await app.register(nowPlugin);
    await app.register(authPlugin);
    await app.register(authzScopedPlugin);
    await app.register(emailPlugin);
    if (opts?.rateLimit) {
      await app.register(rateLimitPlugin);
    }
    await app.register(admissionClearancePortPlugin);
    await app.register(routePlugin, { prefix: opts?.prefix ?? "/api" });
    await runtime.ready(app);

    const { jwtSecret } = getRuntimeConfig().authSecret;
    identity = await runtime.prepareSeededIdentity({
      db: trackedDb,
      seedResult: resolvedSeedResult,
      jwtSecret,
    });
  } catch (err) {
    return await abortFixtureInitialization(err, lifecycle, resources);
  }
  if (!app || !identity) {
    throw new Error("unreachable: fixture app/identity not initialized");
  }
  const builtApp = app;
  const builtIdentity = identity;

  lifecycle.activate();
  const internalState = stateRef;
  const initMs = lifecycle.now() - initStartedAt;
  traceFixtureEvent({
    event: "build",
    topology: internalState.topology,
    schema: internalState.schemaName ?? null,
    initMs,
    generation: lifecycle.generation,
    counters: getFixturePreparationCounters(),
  });

  const cleanup = (cleanupOptions?: { timeoutMs?: number }): Promise<void> => {
    const timeoutMs =
      cleanupOptions?.timeoutMs ?? DEFAULT_FIXTURE_WAIT_TIMEOUT_MS;
    internalState.cleanupTimeoutMs = timeoutMs;
    return lifecycle.dispose(
      async () => {
        const records = await resources.releaseAll();
        const outcome = summarizeResourceRelease(records);
        if (outcome.blockedError && outcome.failures.length === 0) {
          throw new FixtureReleaseBlockedError(
            "fixture cleanup blocked: pending work has not settled",
            outcome.blockedError,
          );
        }
        if (outcome.error) throw outcome.error;
      },
      { timeoutMs, label: "cleanup" },
    );
  };

  const withQuiescentReset = <T>(
    label: string,
    operation: (reset: {
      db: Database;
      proof: QuiescenceProof;
    }) => Promise<T> | T,
    resetOptions?: { timeoutMs?: number },
  ): Promise<T> =>
    lifecycle.reset(
      async (proof) => await operation({ db: internalState.rawDb, proof }),
      {
        ...(resetOptions?.timeoutMs !== undefined
          ? { timeoutMs: resetOptions.timeoutMs }
          : {}),
        label,
      },
    );

  const ctx: TestContext = {
    app: builtApp,
    db: trackedDb,
    conn: { sql: trackedSql, db: trackedDb },
    cleanup,
    org: builtIdentity.org,
    admin: builtIdentity.admin,
    candidate: builtIdentity.candidate,
    adminToken: builtIdentity.adminToken,
    candidateToken: builtIdentity.candidateToken,
    setNow: (now: Date | null) => {
      builtApp.setNowOverride(now ? () => now : null);
    },
    drainAuditWrites: () => builtApp.drainAuditWrites(),
    drainAuditWritesStrict: () => builtApp.drainAuditWritesStrict(),
    topology: internalState.topology,
    schemaName: internalState.schemaName,
    lifecycle,
    quiesce: (quiesceOptions) => lifecycle.quiesce(quiesceOptions),
    withQuiescentReset,
    cleanupOrganizationData: (orgId, resetOptions) =>
      withQuiescentReset(
        "cleanupOrganizationTestData",
        ({ db }) => cleanupOrganizationTree(db, orgId),
        resetOptions,
      ),
  };
  fixtureInternals.set(ctx, internalState);
  return ctx;
}

export async function buildTestApp(
  routePlugin: FastifyPluginAsync,
  opts?: {
    prefix?: string;
    rateLimit?: boolean;
    databaseUrl?: string;
    schemaName?: string;
    logger?: FastifyLoggerOptions;
    preparedSchema?: PreparedTestSchema;
  },
): Promise<TestContext> {
  return buildTestAppWithRuntime(routePlugin, opts, apiFixtureRuntime);
}

/**
 * Creates a user WITH a primary active role assignment for testing
 * role-gated endpoints (union-of-assignments authority). Post-flip, every authenticated request
 * resolves authority from ACTIVE user_role_assignments, so a user without an
 * assignment is locked out (E10). This helper is the canonical way to build a
 * login-capable test user. Returns the user row and a signed JWT token.
 *
 * The JWT role claim is the compatibility projection; it never authorizes
 * (authenticate re-resolves from assignments).
 *
 * Options:
 *   - isPrimary (default true): whether the assignment is the primary.
 *   - isActive  (default true): whether the assignment is active. Pass false
 *     to build an inactive-assignment user (E7 / revocation-without-relogin
 *     fixtures) — such a user's token authenticates but has no authority.
 */
export async function createAssignedUserForTest(
  db: Database,
  orgId: string,
  role: AssignableRole,
  usernamePrefix: string,
  options: { isPrimary?: boolean; isActive?: boolean } = {},
): Promise<{ user: TestUser; token: string }> {
  const now = new Date();
  const passwordHash = await hashTestPasswordCached("password123");
  const isPrimary = options.isPrimary ?? true;
  const isActive = options.isActive ?? true;
  const userId = randomUUID();
  await db.insert(schema.users).values({
    id: userId,
    organizationId: orgId,
    username: `${usernamePrefix}-${uniquePrefix()}`,
    passwordHash,
    name: `${role} Test User`,
    role,
    isActive: true,
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(schema.userRoleAssignments).values({
    id: randomUUID(),
    organizationId: orgId,
    userId,
    role,
    isPrimary,
    isActive,
    createdAt: now,
    updatedAt: now,
  });
  const userRows = await db
    .select()
    .from(schema.users)
    .where(eq(schema.users.id, userId));
  const user = userRows[0]!;
  const token = signJWT(
    {
      actorId: user.id,
      role: user.role as Role,
      organizationId: user.organizationId,
      // Mint with the row's current credential epoch (#325).
      authEpoch: user.authEpoch,
    },
    getRuntimeConfig().authSecret.jwtSecret,
  );
  return { user, token };
}

/**
 * Creates a user row with an assignable role but WITHOUT any role assignment.
 * Use this for "no active assignment" tests where the compatibility
 * projection itself is a legitimate assignable role.
 */
export async function createUnassignedAssignableUserForTest(
  db: Database,
  orgId: string,
  role: AssignableRole,
  usernamePrefix: string,
): Promise<{ user: TestUser; token: string }> {
  const now = new Date();
  const passwordHash = await hashTestPasswordCached("password123");
  const userRows = await db
    .insert(schema.users)
    .values({
      id: randomUUID(),
      organizationId: orgId,
      username: `${usernamePrefix}-${uniquePrefix()}`,
      passwordHash,
      name: `${role} Test User`,
      role,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  const user = userRows[0]!;
  const token = signJWT(
    {
      actorId: user.id,
      role: user.role as Role,
      organizationId: user.organizationId,
      // Mint with the row's current credential epoch (#325).
      authEpoch: user.authEpoch,
    },
    getRuntimeConfig().authSecret.jwtSecret,
  );
  return { user, token };
}

/**
 * Creates a user row with an unsupported role and NO assignment. The canonical
 * negative fixture proving users.role is not authority.
 */
export async function createUnsupportedRoleUserForTest(
  db: Database,
  orgId: string,
  role: UnsupportedRole,
  usernamePrefix: string,
): Promise<{ user: TestUser; token: string }> {
  const now = new Date();
  const passwordHash = await hashTestPasswordCached("password123");
  const userRows = await db
    .insert(schema.users)
    .values({
      id: randomUUID(),
      organizationId: orgId,
      username: `${usernamePrefix}-${uniquePrefix()}`,
      passwordHash,
      name: `${role} Test User`,
      role,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  const user = userRows[0]!;
  const token = signJWT(
    {
      actorId: user.id,
      role: user.role as Role,
      organizationId: user.organizationId,
      // Mint with the row's current credential epoch (#325).
      authEpoch: user.authEpoch,
    },
    getRuntimeConfig().authSecret.jwtSecret,
  );
  return { user, token };
}

/**
 * @deprecated Use {@link createUnassignedAssignableUserForTest} for assignable
 * roles or {@link createUnsupportedRoleUserForTest} for unsupported roles.
 */
export async function createUnassignedUserForTest(
  db: Database,
  orgId: string,
  role: AssignableRole | UnsupportedRole,
  usernamePrefix: string,
): Promise<{ user: TestUser; token: string }> {
  if (
    role === "SuperAdmin" ||
    role === "ContentManager" ||
    role === "ResultViewer"
  ) {
    return createUnsupportedRoleUserForTest(db, orgId, role, usernamePrefix);
  }
  return createUnassignedAssignableUserForTest(db, orgId, role, usernamePrefix);
}

/**
 * Creates an assignment-complete user, then corrupts the `users.role`
 * compatibility projection with a stale/unsupported value via raw SQL.
 * Use this to prove that runtime authority comes from assignments, not from
 * the users.role cache.
 */
export async function corruptUsersRoleProjectionForTest(
  db: Database,
  orgId: string,
  assignmentRole: AssignableRole,
  projectedRole: string,
  usernamePrefix: string,
): Promise<{ user: TestUser; token: string }> {
  const { user, token } = await createAssignedUserForTest(
    db,
    orgId,
    assignmentRole,
    usernamePrefix,
  );
  await db.execute(
    sql`UPDATE ${schema.users} SET role = ${projectedRole} WHERE ${schema.users.id} = ${user.id}`,
  );
  const rows = await db
    .select()
    .from(schema.users)
    .where(eq(schema.users.id, user.id));
  return { user: rows[0]!, token };
}

/**
 * Creates a candidate via the POST /api/candidates API endpoint using
 * an admin token. Populates required candidate fields from the org's
 * CandidateField config. Returns the candidate profile ID, user ID,
 * and a signed candidate JWT token.
 */
export async function createCandidateViaApi(
  app: TestContext["app"],
  adminToken: string,
  username: string,
  orgId: string,
) {
  const fieldRepo = createCandidateFieldRepo(
    (app as any).db ?? (app as any).decorator?.db,
  );
  let fields: Record<string, unknown> = {};
  try {
    const ctx = { organizationId: orgId, targetOrganizationId: orgId } as any;
    const configured = await fieldRepo.list(ctx);
    for (const f of configured) {
      if (f.required) {
        fields[f.name] = `${username}-${f.name}`;
      }
    }
  } catch {
    fields = {};
  }

  const res = await app.inject({
    method: "POST",
    url: "/api/candidates",
    payload: {
      username,
      password: "password123",
      name: `Candidate ${username}`,
      fields,
    },
    cookies: { "auth-token": adminToken },
  });
  if (res.statusCode !== 201) {
    throw new Error(
      `createCandidateViaApi failed: ${res.statusCode} ${res.body}`,
    );
  }
  const body = res.json() as {
    id: string;
    userId: string;
    fields: Record<string, unknown>;
  };
  const token = signJWT(
    {
      actorId: body.userId,
      role: "Candidate",
      organizationId: orgId,
      // Freshly created user: DB default epoch is 0.
      authEpoch: 0,
    },
    getRuntimeConfig().authSecret.jwtSecret,
  );
  return {
    candidateProfileId: body.id,
    userId: body.userId,
    token,
  };
}

type FastifyInstance = TestContext["app"];

/**
 * Creates a complete exam via the API: course, question, and exam entities.
 * Returns the created exam ID. All entities are created with unique prefixed
 * course codes to avoid collisions in parallel tests.
 */
export async function createExamViaApi(
  app: FastifyInstance,
  adminToken: string,
  opts: {
    examTitle: string;
    courseCode: string;
    courseName: string;
    questionContent: string;
    questionAnswer: boolean;
    questionScore: number;
    durationMinutes: number;
    passingScore: number;
    totalScore: number;
  },
): Promise<string> {
  const courseCode = `${opts.courseCode}-${uniquePrefix()}`;
  const courseRes = await app.inject({
    method: "POST",
    url: "/api/courses",
    payload: {
      name: opts.courseName,
      code: courseCode,
      description: "",
    },
    cookies: { "auth-token": adminToken },
  });
  if (courseRes.statusCode !== 201) {
    throw new Error(
      `createExamViaApi course failed: ${courseRes.statusCode} ${courseRes.body}`,
    );
  }
  const courseId = courseRes.json().id;

  const qRes = await app.inject({
    method: "POST",
    url: "/api/questions",
    payload: {
      courseId,
      type: "true_false",
      content: opts.questionContent,
      standardAnswer: opts.questionAnswer,
      score: opts.questionScore,
    },
    cookies: { "auth-token": adminToken },
  });
  if (qRes.statusCode !== 201) {
    throw new Error(
      `createExamViaApi question failed: ${qRes.statusCode} ${qRes.body}`,
    );
  }
  const questionId = qRes.json().id;

  const examRes = await app.inject({
    method: "POST",
    url: "/api/exams",
    payload: {
      title: opts.examTitle,
      courseId,
      durationMinutes: opts.durationMinutes,
      openAt: new Date().toISOString(),
      closeAt: new Date(Date.now() + 86400000).toISOString(),
      passingScore: opts.passingScore,
      totalScore: opts.totalScore,
      questionIds: [questionId],
    },
    cookies: { "auth-token": adminToken },
  });
  if (examRes.statusCode !== 201) {
    throw new Error(
      `createExamViaApi exam failed: ${examRes.statusCode} ${examRes.body}`,
    );
  }
  return examRes.json().id;
}

/**
 * Publishes an exam via the POST /api/exams/:id/publish endpoint.
 * Returns the API response body.
 */
export async function publishExamViaApi(
  app: FastifyInstance,
  adminToken: string,
  examId: string,
) {
  const res = await app.inject({
    method: "POST",
    url: `/api/exams/${examId}/publish`,
    cookies: { "auth-token": adminToken },
  });
  if (res.statusCode !== 200) {
    throw new Error(`publishExamViaApi failed: ${res.statusCode} ${res.body}`);
  }
  return res.json();
}

/**
 * Publishes exam results through the production command. The staff score
 * DELIVERY export is publication-gated on ROSTER exams (ADR-030 D6 /
 * corrected ADR-005 2026-11-29 amendment — the frozen exam-row
 * `controlFlags.requireRosterAdmission`), so a test that expects a
 * successful CSV export of an ended ROSTER exam must first publish results;
 * ordinary account exams export on the ADR-005 conditions alone, and the
 * admin score list and grading surfaces stay available before publication.
 */
export async function publishResultsViaApi(
  app: FastifyInstance,
  adminToken: string,
  examId: string,
) {
  const res = await app.inject({
    method: "POST",
    url: `/api/exams/${examId}/publish-results`,
    cookies: { "auth-token": adminToken },
  });
  if (res.statusCode !== 200) {
    throw new Error(
      `publishResultsViaApi failed: ${res.statusCode} ${res.body}`,
    );
  }
  return res.json();
}

/**
 * End-to-end helper that creates a candidate, enrolls them in an exam,
 * starts an attempt, saves an answer, and submits. Returns the submitted
 * attempt response. Useful for integration/E2E tests requiring a completed
 * exam cycle.
 */
export async function submitExamAsCandidate(
  app: FastifyInstance,
  adminToken: string,
  orgId: string,
  examId: string,
  username: string,
) {
  const candidate = await createCandidateViaApi(
    app,
    adminToken,
    username,
    orgId,
  );

  const enrollRes = await app.inject({
    method: "POST",
    url: `/api/exams/${examId}/enrollments`,
    payload: { candidateIds: [candidate.candidateProfileId] },
    cookies: { "auth-token": adminToken },
  });
  if (enrollRes.statusCode !== 200) {
    throw new Error(
      `submitExamAsCandidate enroll failed: ${enrollRes.statusCode} ${enrollRes.body}`,
    );
  }

  const startRes = await app.inject({
    method: "POST",
    url: `/api/attempts/${examId}/start`,
    cookies: { "auth-token": candidate.token },
  });
  if (startRes.statusCode !== 201) {
    throw new Error(
      `submitExamAsCandidate start failed: ${startRes.statusCode} ${startRes.body}`,
    );
  }
  const attempt = startRes.json();
  const attemptId = attempt.id;

  const examDetailRes = await app.inject({
    method: "GET",
    url: `/api/exams/${examId}`,
    cookies: { "auth-token": adminToken },
  });
  const examDetail = examDetailRes.json();
  const questionId = examDetail.questionIds[0];

  await app.inject({
    method: "POST",
    url: `/api/attempts/${attemptId}/answers/${questionId}`,
    payload: {
      attemptId,
      questionId,
      answer: true,
      clientSeq: 1,
      clientSavedAt: new Date().toISOString(),
      baseVersion: 0,
    },
    cookies: { "auth-token": candidate.token },
  });

  const submitRes = await app.inject({
    method: "POST",
    url: `/api/attempts/${attemptId}/submit`,
    cookies: { "auth-token": candidate.token },
  });
  if (submitRes.statusCode !== 200) {
    throw new Error(
      `submitExamAsCandidate submit failed: ${submitRes.statusCode} ${submitRes.body}`,
    );
  }
  return submitRes.json();
}

/**
 * Exports exam results as CSV via the GET /api/exams/:id/export/scores
 * endpoint using an admin token. Returns response headers and body.
 */
export async function exportResultsCsvAsAdmin(
  app: FastifyInstance,
  adminToken: string,
  examId: string,
) {
  const res = await app.inject({
    method: "GET",
    url: `/api/exams/${examId}/export/scores`,
    cookies: { "auth-token": adminToken },
  });
  if (res.statusCode !== 200) {
    throw new Error(
      `exportResultsCsvAsAdmin failed: ${res.statusCode} ${res.body}`,
    );
  }
  return {
    headers: res.headers,
    body: typeof res.body === "string" ? res.body : res.body.toString(),
  };
}

/**
 * #325 R2: builds a SECOND Fastify app instance against the SAME database
 * connection as an existing {@link TestContext}, with the production plugin
 * assembly (security, error handler, db, audit lifecycle, auth...). The
 * original instance is intentionally left untouched; tests use the rebuilt
 * instance to prove durable epoch revocation is not in-memory state.
 *
 * OWNERSHIP: the secondary app is registered on the fixture lifecycle and on
 * the shared resource plan. Its requests are admitted/tracked like the primary
 * app's; ctx.cleanup() quiesces across BOTH apps and closes any secondary app
 * the test did not close itself. If the secondary app holds pending work, the
 * primary cleanup is blocked instead of releasing the shared pool/schema.
 */
export async function rebuildAppOnSameDb(
  ctx: TestContext,
  routePlugin: FastifyPluginAsync,
  opts?: { prefix?: string },
): Promise<FastifyInstance> {
  const state = fixtureInternals.get(ctx);
  if (!state) {
    throw new FixtureLifecycleError(
      "rebuildAppOnSameDb requires a TestContext built by buildTestApp",
    );
  }
  return state.lifecycle.run("rebuild-app", async () => {
    const app = Fastify();
    try {
      setupSecurity(app);
      setupErrorHandler(app);
      await app.register(zodProviderPlugin);
      await app.register(fastifyCookie);
      await app.register(createDbPlugin(state.trackedDb));
      await app.register(auditLifecyclePlugin);
      await app.register(
        createFixtureAppPlugin(state.lifecycle, state.tracker),
      );
      await app.register(nowPlugin);
      await app.register(authPlugin);
      await app.register(authzScopedPlugin);
      await app.register(emailPlugin);
      await app.register(routePlugin, { prefix: opts?.prefix ?? "/api" });
      await state.runtime.ready(app);
    } catch (err) {
      await state.runtime.closeApp(app).catch(() => {});
      state.tracker.markClosed(app);
      throw err;
    }
    const resourceName = `app:secondary:${++state.secondaryAppCounter}`;
    state.resources.register(resourceName, {
      release: () => closeRuntimeApp(app, state.runtime, state.tracker),
    });
    state.apps.push({ app, resourceName });
    return app;
  });
}
