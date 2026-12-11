import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { hashToken } from "@exam/auth/tokens";
import { schema } from "@exam/db/schema/pg";
import { createPostgresDatabase } from "@exam/db/postgres";
import { setupIsolatedTestDb } from "@exam/db/testIsolation";
import { resolveTestDbUrl } from "@exam/db/testDb";
import { executeInTransaction } from "@exam/db/types";
import { createExamRosterRepo } from "@exam/db/repository/examRosterRepo";
import type { RequestContext } from "@exam/domain";
import { resetRuntimeConfigForTest } from "../../config/runtimeConfig.js";
import { resetResolvedProductConfigurationForTest } from "../../product/compositionRoot.js";
import type { TestContext } from "../testHelpers.js";
import { buildTestApp } from "../testHelpers.js";
import { createDeferred } from "../../testing/barrier.js";
import admissionRosterRoutes from "../admissionRoster.js";
import admissionRedemptionRoutes from "../admissionRedemption.js";

/**
 * Redemption × roster-entry revocation (ADR-030 D3 anti-enumeration, #645).
 *
 * The redemption route promises ONE 409 shape for every failure, including
 * "the roster entry was revoked". Its pre-transaction read cannot keep that
 * promise alone: a revocation may commit while the redemption is in flight.
 * The in-transaction state must decide, so the race below is forced with a
 * real schedule — the redemption transaction is parked on its FIRST statement
 * (its REPEATABLE READ snapshot is already taken) while the staff revocation
 * commits, then released:
 *
 *   gate:  hold the credential row                  (redemption parks on consume)
 *   staff: the roster repo's single-statement revocation CAS   (commits)
 *   gate:  release                                   (redemption resumes)
 *
 * A plain read inside the transaction still sees the pre-revocation snapshot
 * and would mint a session for a revoked entry; the route must re-verify the
 * entry under a lock, so a snapshot that predates the revocation makes the
 * transaction retry and then refuse.
 *
 * The app pool pins one connection (schema-isolated), so the gate and the
 * observer each run on their own dedicated connection to the same schema.
 */

const ORIGINAL_PRESET = process.env.PRODUCT_PRESET;
const ORIGINAL_APPEND = process.env.PRODUCT_CAPABILITIES_APPEND;

type PgConn = Awaited<ReturnType<typeof createPostgresDatabase>>;

let iso: Awaited<ReturnType<typeof setupIsolatedTestDb>>;
let ctx: TestContext;
let courseId: string;
let questionId: string;
let adminCtx: RequestContext;
// Dedicated connections, closed in afterAll.
let gate: PgConn;
let observer: PgConn;

function usePairAppended(): void {
  process.env.PRODUCT_CAPABILITIES_APPEND =
    "admission.roster,attempt.single_device";
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
}

async function seedCourseAndQuestion(): Promise<void> {
  const now = new Date();
  courseId = randomUUID();
  await ctx.db.insert(schema.courses).values({
    id: courseId,
    organizationId: ctx.org.id,
    name: "Revocation Race Course",
    code: `RV-${courseId.slice(0, 4)}`,
    description: "",
    createdAt: now,
    updatedAt: now,
  });
  questionId = randomUUID();
  await ctx.db.insert(schema.questions).values({
    id: questionId,
    organizationId: ctx.org.id,
    courseId,
    type: "true_false",
    content: "1+1=2",
    contentDocument: null,
    answerMode: null,
    options: [],
    standardAnswer: "true",
    attachments: [],
    score: 50,
    difficulty: 1,
    tags: [],
    gradingRule: {
      multiSelectScoring: "all_correct_full",
      fillBlankMatchMode: "exact",
    },
    rubric: null,
    createdAt: now,
    updatedAt: now,
  } as never);
}

async function seedRosterExam(): Promise<string> {
  const now = new Date();
  const id = randomUUID();
  await ctx.db.insert(schema.exams).values({
    id,
    organizationId: ctx.org.id,
    title: `Revocation Race Exam ${id.slice(0, 4)}`,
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
    questionIds: [questionId],
    questionSnapshot: [
      {
        originalQuestionId: questionId,
        type: "true_false",
        content: "1+1=2",
        contentDocument: null,
        answerMode: null,
        attachments: [],
        options: [],
        standardAnswer: "true",
        score: 50,
        gradingRule: {
          multiSelectScoring: "all_correct_full",
          fillBlankMatchMode: "exact",
        },
        order: 0,
        rubric: null,
      },
    ],
    controlFlags: {
      shuffleQuestions: false,
      shuffleOptions: false,
      detectTabSwitch: false,
      disableCopyPaste: false,
      requireQueue: false,
      requireRosterAdmission: true,
      requireSingleActiveDevice: false,
      restrictIp: false,
      requireLockdown: false,
      showResultImmediately: true,
    },
    retakePolicy: "unlimited",
    scoreStrategy: "highest",
    maxAttempts: 1,
    latestStartOffsetMinutes: null,
    minSubmitAfterStartMinutes: null,
    resultPublicationMode: "immediate",
    resultsPublishedAt: null,
    interruptionTimePolicy: "strict",
    interruptionGracePerIncidentSeconds: null,
    interruptionGracePerAttemptSeconds: null,
    syncStartedAt: null,
    createdAt: now,
    updatedAt: now,
  } as never);
  return id;
}

async function registerEntry(examId: string, key: string): Promise<string> {
  const res = await ctx.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/roster`,
    payload: {
      registrationKey: key,
      snapshot: { name: "Revocation Race 考生" },
    },
    cookies: { "auth-token": ctx.adminToken },
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().id as string;
}

async function issueCredential(
  examId: string,
  rosterEntryId: string,
): Promise<string> {
  const res = await ctx.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/admission-credentials`,
    payload: {
      rosterEntryId,
      operationId: `op-${randomUUID()}`,
      ttlSeconds: 3_600,
    },
    cookies: { "auth-token": ctx.adminToken },
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().token as string;
}

function redeem(token: string) {
  return ctx.app.inject({
    method: "POST",
    url: "/api/admission-sessions/redeem",
    payload: { token },
  });
}

function errorWithoutRequestId(body: string): Record<string, unknown> {
  const parsed = JSON.parse(body) as { error: Record<string, unknown> };
  delete parsed.error.requestId;
  return parsed.error;
}

/**
 * Parks a transaction on the gate connection holding the credential row until
 * `release()` is called (it commits nothing — the row is only locked).
 * `held` resolves once the lock is in place.
 */
function holdCredentialRow(tokenDigest: string): {
  held: Promise<void>;
  release: () => Promise<void>;
} {
  const locked = createDeferred<void>("credential row locked");
  const unlock = createDeferred<void>("credential row release", 60_000);
  const done = executeInTransaction(gate.db, async (tx) => {
    await tx.execute(
      sql`select "id" from "admission_credentials" where "token_digest" = ${tokenDigest} for update`,
    );
    locked.resolve();
    await unlock.promise;
  });
  return {
    held: locked.promise,
    release: async () => {
      unlock.resolve();
      await done;
    },
  };
}

/**
 * Liveness predicate with a hard timeout: resolves once a backend waits on a
 * row lock inside the credential table — the parked redemption. `pg_stat_activity`
 * is observed rather than `pg_locks`: the ungranted entry of a blocked row lock
 * is the holder's transaction id, which carries no relation.
 */
async function waitForParkedRedemption(timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const rows = (await observer.sql`
      SELECT count(*)::int AS n
      FROM pg_stat_activity
      WHERE datname = current_database()
        AND backend_type = 'client backend'
        AND state = 'active'
        AND wait_event_type = 'Lock'
        AND query ILIKE '%admission_credentials%'
    `) as Array<{ n: number }>;
    if ((rows[0]?.n ?? 0) > 0) return;
    if (Date.now() > deadline) {
      throw new Error(
        "liveness miss: the redemption never parked on the credential row",
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

beforeAll(async () => {
  usePairAppended();
  iso = await setupIsolatedTestDb({
    namespace: "redeem-revoke",
    databaseUrl: resolveTestDbUrl(),
  });
  ctx = await buildTestApp(
    async (fastify) => {
      await fastify.register(admissionRosterRoutes);
      await fastify.register(admissionRedemptionRoutes);
    },
    { schemaName: iso.schemaName },
  );
  adminCtx = {
    kind: "user",
    actorId: ctx.admin.id,
    organizationId: ctx.org.id,
    targetOrganizationId: ctx.org.id,
    role: "Admin",
    permissions: [],
    sessionId: "redemption-revocation-race",
  };
  gate = await createPostgresDatabase(iso.databaseUrl, iso.schemaName);
  observer = await createPostgresDatabase(iso.databaseUrl, iso.schemaName);
  await seedCourseAndQuestion();
}, 180_000);

afterAll(async () => {
  // Every step runs even if an earlier one fails; failures are reported together.
  const errors: unknown[] = [];
  for (const step of [
    async () => gate?.sql.end(),
    async () => observer?.sql.end(),
    async () => ctx?.cleanup(),
    async () => iso?.cleanup(),
  ]) {
    try {
      await step();
    } catch (err) {
      errors.push(err);
    }
  }
  if (ORIGINAL_PRESET === undefined) {
    delete process.env.PRODUCT_PRESET;
  } else {
    process.env.PRODUCT_PRESET = ORIGINAL_PRESET;
  }
  if (ORIGINAL_APPEND === undefined) {
    delete process.env.PRODUCT_CAPABILITIES_APPEND;
  } else {
    process.env.PRODUCT_CAPABILITIES_APPEND = ORIGINAL_APPEND;
  }
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
  if (errors.length > 0) {
    throw new AggregateError(errors, "teardown failed");
  }
}, 60_000);

describe("redemption racing a roster-entry revocation", () => {
  it("answers the uniform 409 and mints nothing when the revocation commits while the redemption is in flight", async () => {
    const examId = await seedRosterExam();
    const entryId = await registerEntry(examId, "revoke-race");
    const token = await issueCredential(examId, entryId);
    const tokenDigest = hashToken(token);

    const row = holdCredentialRow(tokenDigest);
    await row.held;
    const pending = redeem(token);
    let response: Awaited<typeof pending>;
    try {
      await waitForParkedRedemption();

      // The staff revocation — the roster repo's single-statement CAS that
      // DELETE /exams/:examId/roster/:entryId runs inside its transaction —
      // commits while the redemption is parked.
      const revoked = await createExamRosterRepo(observer.db).revokeEntry(
        adminCtx,
        entryId,
        new Date(),
      );
      expect(revoked?.status).toBe("revoked");
    } finally {
      await row.release();
    }
    response = await pending;

    // The refusal is byte-identical (minus the request id) to an unknown
    // credential's — never a 500, never a distinguishable oracle.
    const unknown = await redeem(`unknown-${randomUUID()}`);
    expect(unknown.statusCode).toBe(409);
    expect(response.statusCode, response.body).toBe(409);
    expect(errorWithoutRequestId(response.body)).toEqual(
      errorWithoutRequestId(unknown.body),
    );
    expect(response.headers["set-cookie"]).toBeUndefined();

    // Registration materializes the profile (ADR-030 D3: "at registration
    // or first redemption, whichever is earlier"), so the only "nothing
    // minted" facts below are the credential and the session.
    const [entry] = await ctx.db
      .select({ status: schema.examRosterEntries.status })
      .from(schema.examRosterEntries)
      .where(eq(schema.examRosterEntries.id, entryId));
    expect(entry?.status).toBe("revoked");

    const [credential] = await ctx.db
      .select({ consumedAt: schema.admissionCredentials.consumedAt })
      .from(schema.admissionCredentials)
      .where(eq(schema.admissionCredentials.tokenDigest, tokenDigest));
    expect(credential?.consumedAt).toBeNull();

    const sessions = await ctx.db
      .select({ id: schema.admissionSessions.id })
      .from(schema.admissionSessions)
      .where(eq(schema.admissionSessions.rosterEntryId, entryId));
    expect(sessions).toEqual([]);
  }, 30_000);
});
