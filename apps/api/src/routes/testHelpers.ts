import { randomUUID } from "node:crypto";
import Fastify, { type FastifyLoggerOptions } from "fastify";
import fastifyCookie from "@fastify/cookie";
import fp from "fastify-plugin";
import type { FastifyPluginAsync } from "fastify";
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
import { createDatabase } from "@exam/db/database";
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
} from "@exam/db/testIsolation";
import { truncateBusinessTables } from "@exam/db/testWorkerDatabase";
import {
  setupApiTestDatabaseFromEnv,
  isWorkerDatabaseMode,
  type ApiTestDatabaseHandle,
} from "./testDatabase.js";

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
  cleanup: () => Promise<void>;
  org: TestOrganization;
  admin: TestUser;
  candidate: TestUser;
  adminToken: string;
  candidateToken: string;
  setNow: (now: Date | null) => void;
  drainAuditWrites: () => Promise<AuditDrainResult>;
  drainAuditWritesStrict: () => Promise<void>;
}

const TEST_DB_URL = resolveTestDbUrl();

/**
 * Builds a fully configured Fastify test application with a fresh Postgres
 * database, seeded data, auth/tenant/rateLimit plugins, and the provided
 * route plugin. Returns a TestContext with tokens and cleanup.
 *
 * When `opts.schemaName` is provided, the database connection runs against
 * the specified PostgreSQL schema (test isolation). Otherwise the default
 * shared schema (`public`) is used.

 */
export async function buildTestApp(
  routePlugin: FastifyPluginAsync,
  opts?: {
    prefix?: string;
    rateLimit?: boolean;
    databaseUrl?: string;
    schemaName?: string;
    /**
     * Fastify logger config. Default: logging stays DISABLED (historical
     * behavior). Tests that assert structured log lines pass a capturing
     * stream here (#861).
     */
    logger?: FastifyLoggerOptions;
  },
): Promise<TestContext> {
  const dbUrl = opts?.databaseUrl ?? TEST_DB_URL;

  let resolvedSchemaName = opts?.schemaName;
  let isolatedCleanup: (() => Promise<void>) | undefined;

  // When the caller did not pass an explicit schemaName AND the environment
  // selected worker-database mode, use the per-worker database adapter instead
  // of per-file schema isolation. The worker DB is already migrated by
  // the adapter (Drizzle tracks applied migrations in
  // `drizzle.__drizzle_migrations`, so re-running is a no-op).
  //
  // RESET BOUNDARY: we do NOT call adapter.resetPostgres() on every buildTestApp
  // call. Several API test files (e.g. auth.test.ts, user.test.ts) build the
  // app MORE THAN ONCE per file — a shared `ctx` in beforeAll plus additional
  // buildTestApp() calls inside individual `it` blocks — and reuse `ctx.org`
  // across those builds. If we truncated on every build, a later in-file
  // build would wipe the org that the shared ctx still references, causing FK
  // violations (organizations row gone).
  //
  // However, worker databases persist across test RUNS. The seed() function
  // upserts on org slug ("default"), so the same organization is reused
  // across runs. Without a reset, business data accumulates indefinitely
  // (e.g. grading queue entries), eventually causing tests that rely on
  // pagination to fail when accumulated rows exceed the default page size.
  //
  // Reset contract: the FIRST buildTestApp of every test file truncates
  // business tables — clearing the previous file's rows on this shared slot
  // database plus rows from previous runs. Later buildTestApp calls inside
  // the same file skip truncation (preserving the multi-build pattern above).
  if (!resolvedSchemaName && isWorkerDatabaseMode()) {
    const adapter: ApiTestDatabaseHandle = await setupApiTestDatabaseFromEnv({
      namespace: "api",
      ...(opts?.databaseUrl ? { databaseUrl: opts.databaseUrl } : {}),
    });
    // Per-file reset boundary (see the flag doclet): first build of THIS
    // file resets; subsequent builds in the same file must not truncate.
    if (!fileBusinessDataReset) {
      await adapter.resetPostgres();
      fileBusinessDataReset = true;
    }
    // In worker mode there is no per-file schemaName; business tables live in
    // the worker DB's default `public` schema.
    resolvedSchemaName = undefined;
    const workerUrl = adapter.databaseUrl;
    isolatedCleanup = async () => {
      await adapter.close();
    };
    // No migratePostgres() here: the adapter already migrated the worker DB
    // (see setupWorkerTestDatabase). Migration state persists in the DB, so
    // conn.db sees it and a re-run would just be a redundant no-op per build.
    const conn = await createDatabase(workerUrl, undefined, dbBudgetOptions());
    return finishBuildTestApp({
      routePlugin,
      conn,
      databaseUrl: workerUrl,
      // The worker adapter owns that database's migrations (see the
      // no-migratePostgres note above) — this tail must not re-run them.
      runMigrations: false,
      ...(opts ? { opts } : {}),
      customCleanup: isolatedCleanup,
    });
  }

  if (!resolvedSchemaName && isTestDbIsolationEnabled()) {
    const baseUrl = opts?.databaseUrl ?? TEST_DB_URL;
    const iso = await setupIsolatedTestDb({
      namespace: "api",
      databaseUrl: baseUrl,
    });
    resolvedSchemaName = iso.schemaName;
    isolatedCleanup = iso.cleanup;
  }

  const conn = await createDatabase(
    dbUrl,
    resolvedSchemaName,
    dbBudgetOptions(),
  );
  return finishBuildTestApp({
    routePlugin,
    conn,
    databaseUrl: dbUrl,
    searchPath: resolvedSchemaName,
    // File-schema and legacy shared-public paths: migrations belong to this
    // tail (the legacy path has no schema name yet still needs it before
    // seed — nothing else migrates a fresh self-provisioned DB).
    runMigrations: true,
    ...(opts ? { opts } : {}),
    ...(isolatedCleanup ? { customCleanup: isolatedCleanup } : {}),
  });
}

/**
 * Shared tail of {@link buildTestApp}: seeds the DB, builds the Fastify app,
 * registers plugins, mints auth tokens, and returns the TestContext. Split
 * out so the worker-DB and file-schema code paths share identical app assembly.
 */
async function finishBuildTestApp(args: {
  routePlugin: FastifyPluginAsync;
  conn: Awaited<ReturnType<typeof createDatabase>>;
  /** The URL the caller's `conn` was built from — reused for the raw setup connection. */
  databaseUrl: string;
  /** Schema isolation searchPath, when the caller's conn pins one. */
  searchPath?: string | undefined;
  /**
   * Whether THIS setup block owns migrations. True for the file-schema and
   * legacy shared-public paths — the legacy no-isolation path has no schema
   * name but still needs the migrate step before seed (nothing else would
   * migrate a fresh self-provisioned DB). False for the worker-DB path,
   * whose database the worker adapter already migrated (OWNERSHIP: the
   * adapter, not this harness tail).
   */
  runMigrations: boolean;
  opts?: {
    prefix?: string;
    rateLimit?: boolean;
    databaseUrl?: string;
    schemaName?: string;
    logger?: FastifyLoggerOptions;
  };
  customCleanup?: () => Promise<void>;
}): Promise<TestContext> {
  const { conn, opts, customCleanup } = args;
  const { routePlugin } = args;
  const db = conn.db;

  // #1109: setup (migrate + seed) is HARNESS infrastructure and runs on a
  // raw connection, closed immediately after. The runtime budget
  // (dbBudgetOptions) belongs to the app's queries — production mirrors the
  // split (seed/migrate scripts own unbudgeted connections; the API pool
  // only serves runtime queries), and an artificially-tight test budget
  // (e.g. a deadline probe) must not fail schema setup or seeding.
  const setupConn = await createDatabase(args.databaseUrl, args.searchPath);
  let seedResult: Awaited<ReturnType<typeof seed>>;
  try {
    if (args.runMigrations) {
      await migratePostgres(
        setupConn.db,
        args.searchPath ? { migrationsSchema: args.searchPath } : undefined,
      );
    }
    seedResult = await seed(setupConn.db, hashTestPasswordCached);
  } finally {
    await setupConn.sql.end();
  }

  // Rate limiting is part of the /api surface (apiSurface registers the
  // limiter internally). Whole-app
  // builds therefore opt OUT of the limiter unless the caller explicitly
  // opts in with `rateLimit: true` (which registers the limiter at root for
  // route-level probes and must observe it active).
  if (opts?.rateLimit) {
    delete process.env.RATE_LIMIT_DISABLED;
  } else {
    process.env.RATE_LIMIT_DISABLED = "true";
  }
  resetRuntimeConfigForTest();

  const app =
    opts?.logger !== undefined ? Fastify({ logger: opts.logger }) : Fastify();
  setupSecurity(app);
  setupErrorHandler(app);
  await app.register(zodProviderPlugin);
  await app.register(fastifyCookie);
  await app.register(createDbPlugin(db));
  await app.register(auditLifecyclePlugin);
  await app.register(nowPlugin);
  await app.register(authPlugin);
  await app.register(authzScopedPlugin);
  // Email sender is built from runtime config. Tests that need to drive
  // transport selection stub env + resetRuntimeConfigForTest before building.
  await app.register(emailPlugin);
  if (opts?.rateLimit) {
    await app.register(rateLimitPlugin);
  }
  // The ADR-031 D2.5/R7 clearance port: production wires it in apiSurface
  // BEFORE any route module; the test assembly mirrors that order so test
  // apps never hand-register composition-layer ports themselves.
  await app.register(admissionClearancePortPlugin);
  await app.register(routePlugin, { prefix: opts?.prefix ?? "/api" });
  await app.ready();

  const orgRows = await db
    .select()
    .from(schema.organizations)
    .where(eq(schema.organizations.id, seedResult.orgId));
  const org = orgRows[0]!;

  const adminRows = await db
    .select()
    .from(schema.users)
    .where(eq(schema.users.id, seedResult.users.adminId));
  const admin = adminRows[0]!;

  const candidateRows = await db
    .select()
    .from(schema.users)
    .where(eq(schema.users.id, seedResult.users.candidateId));
  const candidate = candidateRows[0]!;

  const { jwtSecret } = getRuntimeConfig().authSecret;
  const adminToken = signJWT(
    {
      actorId: admin.id,
      role: admin.role as Role,
      organizationId: admin.organizationId,
      // Mint against the CURRENT durable epoch (the shared seeded admin row
      // may already have been advanced by earlier revocation tests).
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

  return {
    app,
    db,
    conn,
    cleanup: async () => {
      await app.close();
      await conn.sql.end();
      if (customCleanup) {
        await customCleanup();
      }
    },
    org,
    admin,
    candidate,
    adminToken,
    candidateToken,
    setNow: (now: Date | null) => {
      app.setNowOverride(now ? () => now : null);
    },
    drainAuditWrites: () => app.drainAuditWrites(),
    drainAuditWritesStrict: () => app.drainAuditWritesStrict(),
  };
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
 * Does NOT re-seed and does NOT close on ctx.cleanup() — the test must
 * `await app.close()` it when done.
 */
export async function rebuildAppOnSameDb(
  ctx: TestContext,
  routePlugin: FastifyPluginAsync,
  opts?: { prefix?: string },
): Promise<FastifyInstance> {
  const app = Fastify();
  setupSecurity(app);
  setupErrorHandler(app);
  await app.register(zodProviderPlugin);
  await app.register(fastifyCookie);
  await app.register(createDbPlugin(ctx.conn.db));
  await app.register(auditLifecyclePlugin);
  await app.register(nowPlugin);
  await app.register(authPlugin);
  await app.register(authzScopedPlugin);
  await app.register(emailPlugin);
  await app.register(routePlugin, { prefix: opts?.prefix ?? "/api" });
  await app.ready();
  return app;
}
