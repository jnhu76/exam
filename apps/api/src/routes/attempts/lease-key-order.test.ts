import { randomUUID } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PostgresDatabaseConnection } from "@exam/db/postgres";
import { createPostgresDatabase } from "@exam/db/postgres";
import { setupIsolatedTestDb } from "@exam/db/testIsolation";
import { resolveTestDbUrl } from "@exam/db/testDb";
import { schema } from "@exam/db/schema/pg";
import { signJWT } from "@exam/auth/session";
import {
  getRuntimeConfig,
  resetRuntimeConfigForTest,
} from "../../config/runtimeConfig.js";
import { resetResolvedProductConfigurationForTest } from "../../product/compositionRoot.js";
import { scanDatabaseForExpiredAttempts } from "../../plugins/deadlineScanner.js";
import { createDeferred } from "../../testing/barrier.js";
import { buildTestApp } from "../testHelpers.js";
import type { TestContext } from "../testHelpers.js";
import courseRoutes from "../course.js";
import questionRoutes from "../question.js";
import examRoutes from "../exam.js";
import attemptRoutes from "../attempts.js";
import {
  DEFAULT_CONTROL_FLAGS,
  buildExamPayload,
  ensureCandidateProfile,
  enrollCandidateForExam,
} from "./__tests__/attempts.testHelpers.js";

/**
 * W4-a (#645 / ADR-030 D8 interleaving matrix) — KEY-ORDER terminal state on
 * real PostgreSQL. Each case pins one matrix cell with an explicit
 * synchronization story (sequential calls or an external enrollment-row gate +
 * `pg_locks` witness) and asserts the four EV-DB categories:
 *
 *   1. exam_attempts
 *   2. exam_answer_save_receipts
 *   3. attempt_grading_entries
 *   4. attempt_command_receipts + attempt_leases + attempt_lease_handoffs
 *
 * Covered cells that W3 already proves are deliberately NOT duplicated here:
 *   - A-06 two takeover instructions on one old generation:
 *     `lease-concurrency.test.ts` ("A-06 — two takeover instructions …").
 *   - A-01/A-02 accepted-save replay + old-end stop: `lease-entry-enforcement.test.ts`
 *     ("save — A-01/A-02 persistence-boundary proof").
 *   - A-07 deadline interleavings, A-09/A-10 disrupted/zero-grant and
 *     lastActivityAt: `lease-entry-enforcement.test.ts` (A-07…A-10 cases).
 *
 * The gaps filled here are:
 *   - takeover-first: the old end's new-clientSeq save and submit write
 *     NOTHING (four-category snapshot equality) and the new holder sees the
 *     pre-takeover answer/deadline verbatim;
 *   - the SAME operationId replayed on a SECOND connection while the first
 *     commits: one durable effect, one receipt, one handoff, identical stored
 *     fact on both responses;
 *   - manual submit × deadline scan × takeover as a true three-way overlap:
 *     at most one terminal transition, exactly one grading set, no answer
 *     loss, lease/handoff/receipt facts consistent with the terminal state.
 */

const ORIGINAL_PRESET = process.env.PRODUCT_PRESET;
const ORIGINAL_APPEND = process.env.PRODUCT_CAPABILITIES_APPEND;

let iso: Awaited<ReturnType<typeof setupIsolatedTestDb>>;
let ctx: TestContext;
/**
 * Additional app instances over the SAME isolated schema. Each app pins its DB
 * handle to a single connection (search-path isolation), so true overlap needs
 * one app per concurrent backend. All apps share the schema, seeded users, JWT
 * secret and tokens.
 */
let secondApp: TestContext;
let thirdApp: TestContext;
let courseId: string;
let questionId: string;
let candidateProfileId: string;

function usePairAppended(): void {
  process.env.PRODUCT_CAPABILITIES_APPEND =
    "admission.roster,attempt.single_device";
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
}

const routePlugin: FastifyPluginAsync = async (fastify) => {
  await fastify.register(courseRoutes);
  await fastify.register(questionRoutes);
  await fastify.register(examRoutes, { prefix: "" });
  await fastify.register(attemptRoutes);
};

function adminCookies() {
  return { cookies: { "auth-token": ctx.adminToken } };
}

function leaseCookieFrom(response: {
  headers: Record<string, unknown>;
}): string {
  const setCookie = response.headers["set-cookie"] as unknown;
  const lines = Array.isArray(setCookie) ? setCookie : [setCookie];
  const line = lines.find((entry) =>
    String(entry).startsWith("attempt-lease."),
  ) as string | undefined;
  if (!line) throw new Error("attempt-lease cookie missing from response");
  return line.split(";")[0]!.split("=").slice(1).join("=");
}

function leaseCookie(attemptId: string, token: string): Record<string, string> {
  return { [`attempt-lease.${attemptId}`]: token };
}

function candidateSessionToken(): string {
  return signJWT(
    {
      actorId: ctx.candidate.id,
      role: "Candidate",
      organizationId: ctx.org.id,
      authEpoch: 0,
    },
    getRuntimeConfig().authSecret.jwtSecret,
    { jwtid: `w4a-${randomUUID()}` },
  );
}

interface Started {
  examId: string;
  attemptId: string;
  enrollmentId: string;
  leaseToken: string;
}

async function startAttempt(): Promise<Started> {
  const exam = await ctx.app.inject({
    method: "POST",
    url: "/api/exams",
    payload: buildExamPayload({
      title: `Key Order ${randomUUID().slice(0, 8)}`,
      courseId,
      questionIds: [questionId],
      totalScore: 50,
      passingScore: 0,
      controlFlags: {
        ...DEFAULT_CONTROL_FLAGS,
        requireSingleActiveDevice: true,
      },
    }),
    ...adminCookies(),
  });
  expect(exam.statusCode, exam.body).toBe(201);
  const examId = exam.json().id as string;
  const publish = await ctx.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/publish`,
    ...adminCookies(),
  });
  expect(publish.statusCode, publish.body).toBe(200);
  await enrollCandidateForExam(ctx, candidateProfileId, examId);
  const start = await ctx.app.inject({
    method: "POST",
    url: `/api/attempts/${examId}/start`,
    ...candidateCookies(),
  });
  expect(start.statusCode, start.body).toBe(201);
  const attemptId = start.json().id as string;
  const rows = await ctx.db
    .select()
    .from(schema.examAttempts)
    .where(eq(schema.examAttempts.id, attemptId));
  return {
    examId,
    attemptId,
    enrollmentId: rows[0]!.enrollmentId,
    leaseToken: leaseCookieFrom(start),
  };
}

function candidateCookies(token = ctx.candidateToken) {
  return { cookies: { "auth-token": token } };
}

async function takeoverRequest(
  attemptId: string,
  token: string,
): Promise<{ requestId: string; token: string }> {
  const res = await ctx.app.inject({
    method: "POST",
    url: `/api/attempts/${attemptId}/lease/takeover-request`,
    ...candidateCookies(token),
  });
  expect(res.statusCode, res.body).toBe(200);
  return { requestId: res.json().requestId as string, token };
}

function staffTakeover(
  app: TestContext,
  attemptId: string,
  input: {
    requestId: string;
    operationId: string;
    expectedGeneration: number;
  },
) {
  return app.app.inject({
    method: "POST",
    url: `/api/attempts/${attemptId}/lease/takeover`,
    payload: {
      operationId: input.operationId,
      mode: "handoff",
      expectedGeneration: input.expectedGeneration,
      requestId: input.requestId,
      basis: "verified device replacement",
    },
    ...adminCookies(),
  });
}

async function claim(attemptId: string, requestId: string, token: string) {
  return ctx.app.inject({
    method: "POST",
    url: `/api/attempts/${attemptId}/lease/claim`,
    payload: { requestId },
    ...candidateCookies(token),
  });
}

/** Takeover + one-time claim, returning the new holder's lease/session. */
async function takeoverAndClaim(attemptId: string) {
  const target = await takeoverRequest(attemptId, candidateSessionToken());
  const takeover = await staffTakeover(ctx, attemptId, {
    requestId: target.requestId,
    operationId: randomUUID(),
    expectedGeneration: 0,
  });
  expect(takeover.statusCode, takeover.body).toBe(200);
  const claimed = await claim(attemptId, target.requestId, target.token);
  expect(claimed.statusCode, claimed.body).toBe(200);
  return {
    requestId: target.requestId,
    leaseToken: leaseCookieFrom(claimed),
    sessionToken: target.token,
  };
}

function save(
  app: TestContext,
  attemptId: string,
  cookies: Record<string, string>,
  body: { answer: unknown; clientSeq: number; baseVersion: number },
) {
  return app.app.inject({
    method: "POST",
    url: `/api/attempts/${attemptId}/answers/${questionId}`,
    payload: {
      attemptId,
      questionId,
      answer: body.answer,
      clientSeq: body.clientSeq,
      clientSavedAt: new Date().toISOString(),
      baseVersion: body.baseVersion,
    },
    cookies,
  });
}

function submit(
  app: TestContext,
  attemptId: string,
  cookies: Record<string, string>,
) {
  return app.app.inject({
    method: "POST",
    url: `/api/attempts/${attemptId}/submit`,
    cookies,
  });
}

async function attemptRow(attemptId: string) {
  const rows = await ctx.db
    .select()
    .from(schema.examAttempts)
    .where(eq(schema.examAttempts.id, attemptId));
  return rows[0]!;
}

async function saveReceipts(attemptId: string) {
  return ctx.db
    .select()
    .from(schema.examAnswerSaveReceipts)
    .where(eq(schema.examAnswerSaveReceipts.attemptId, attemptId));
}

async function gradingEntries(attemptId: string) {
  return ctx.db
    .select()
    .from(schema.attemptGradingEntries)
    .where(eq(schema.attemptGradingEntries.attemptId, attemptId));
}

async function commandReceipts(attemptId: string) {
  return ctx.db
    .select()
    .from(schema.attemptCommandReceipts)
    .where(eq(schema.attemptCommandReceipts.attemptId, attemptId));
}

async function leaseRows(attemptId: string) {
  return ctx.db
    .select()
    .from(schema.attemptLeases)
    .where(eq(schema.attemptLeases.attemptId, attemptId));
}

async function handoffRows(attemptId: string) {
  return ctx.db
    .select()
    .from(schema.attemptLeaseHandoffs)
    .where(eq(schema.attemptLeaseHandoffs.attemptId, attemptId));
}

/**
 * EV-DB four-category snapshot used to prove "zero new writes": the exact
 * selected columns of exam_attempts + every save receipt / grading entry /
 * command receipt / lease / handoff row. `updatedAt` is excluded only because
 * unrelated reads do not promise to leave it untouched; no business fact is.
 */
async function fourCategorySnapshot(attemptId: string) {
  const row = await attemptRow(attemptId);
  const saveRows = await saveReceipts(attemptId);
  const gradingRows = await gradingEntries(attemptId);
  const commandRows = await commandReceipts(attemptId);
  const leases = await leaseRows(attemptId);
  const handoffs = await handoffRows(attemptId);
  return {
    attempt: {
      status: row.status,
      answers: row.answers,
      submittedAnswers: row.submittedAnswers,
      submittedAt: row.submittedAt,
      submissionReason: row.submissionReason,
      deadlineAt: row.deadlineAt,
      lastActivityAt: row.lastActivityAt,
      leaseGeneration: row.leaseGeneration,
    },
    saveReceipts: saveRows
      .map((r) => ({
        questionId: r.questionId,
        clientSeq: r.clientSeq,
        acceptedVersion: r.acceptedVersion,
        answerIdentity: r.answerIdentity,
        savedAt: r.savedAt,
      }))
      .sort((a, b) => a.clientSeq - b.clientSeq),
    gradingEntries: gradingRows
      .map((r) => ({
        id: r.id,
        questionId: r.questionId,
        status: r.status,
        earnedScore: r.earnedScore,
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    commandReceipts: commandRows
      .map((r) => ({
        id: r.id,
        operationId: r.operationId,
        commandType: r.commandType,
        outcome: r.outcome,
        resultPayload: r.resultPayload,
        createdAt: r.createdAt,
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    leases: leases
      .map((r) => ({
        id: r.id,
        generation: r.generation,
        revokedAt: r.revokedAt,
        supersededAt: r.supersededAt,
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    handoffs: handoffs
      .map((r) => ({
        id: r.id,
        requestId: r.requestId,
        generation: r.generation,
        consumedAt: r.consumedAt,
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  };
}

/**
 * Bounded wait for N distinct backends waiting on THE gate transaction's
 * enrollment row lock.
 *
 * INVARIANT: `pg_locks` is CLUSTER-wide, not database-scoped. Under the
 * worker-database parallel lanes (verify/CI run 4 API workers against ONE
 * PostgreSQL instance) another worker's unrelated lock waiters are visible
 * here, so counting "any ungranted lock" would satisfy the barrier before
 * our own contenders queued — silently breaking the enqueueOrder proof.
 * A heap row-lock waiter is reported in exactly one of two shapes (both
 * observed): a `transactionid` lock on the gate transaction's XID, or a
 * `tuple` lock on this database's `exam_enrollments` relation. Only those
 * two shapes belong to this gate; everything else is another worker's lock
 * traffic and must not count.
 */
async function waitForEnrollmentLockWaiters(
  gate: EnrollmentGate,
  count: number,
  timeoutMs = 8_000,
): Promise<number[]> {
  const deadline = Date.now() + timeoutMs;
  const dbOidRows = (await gate.sql.unsafe(
    `SELECT oid::text AS oid FROM pg_database WHERE datname = current_database()`,
  )) as Array<{ oid: string }>;
  const dbOid = dbOidRows[0]!.oid;
  let pids: number[] = [];
  let allWaiting: unknown[] = [];
  while (Date.now() < deadline) {
    allWaiting = await gate.sql.unsafe(
      `SELECT pid, locktype, relation::regclass::text AS relation_name,
              mode, granted, transactionid::text AS holder_xid,
              database::text AS database_oid
         FROM pg_locks
        WHERE NOT granted AND pid <> pg_backend_pid()`,
    );
    pids = [
      ...new Set(
        (
          allWaiting as Array<{
            pid: number;
            locktype: string;
            holder_xid: string | null;
            relation_name: string | null;
            database_oid: string | null;
          }>
        )
          .filter(
            (r) =>
              (r.locktype === "transactionid" && r.holder_xid === gate.xid) ||
              (r.locktype === "tuple" &&
                r.relation_name === "exam_enrollments" &&
                r.database_oid === dbOid),
          )
          .map((r) => Number(r.pid))
          .filter((pid) => pid > 0),
      ),
    ];
    if (pids.length >= count) return pids;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(
    `expected ${count} lock waiters behind the enrollment gate (xid ${gate.xid}), observed ${pids.length}: ${pids.join(",")}; all waiting locks: ${JSON.stringify(allWaiting)}`,
  );
}

interface EnrollmentGate {
  sql: PostgresDatabaseConnection["sql"];
  /** The gate transaction's XID — the ONLY lock-wait identity we accept. */
  xid: string;
  release: () => Promise<void>;
  dispose: () => Promise<void>;
}

/**
 * Holds the Enrollment row with an EXTERNAL connection (canonical lock order
 * E→A→Exam). Every attempt command that calls `lockEnrollmentAndAttempt`
 * blocks here before it can reach the Attempt row, so all contenders snapshot
 * BEFORE any of them can mutate.
 */
async function holdEnrollmentGate(
  enrollmentId: string,
): Promise<EnrollmentGate> {
  const gate = await createPostgresDatabase(iso.databaseUrl, iso.schemaName);
  const observer = await createPostgresDatabase(
    iso.databaseUrl,
    iso.schemaName,
  );
  const held = createDeferred<void>("w4a-gate-held");
  const releaseSignal = createDeferred<void>("w4a-release-gate");
  const gateXid = createDeferred<string>("w4a-gate-xid");
  const tx = gate.sql.begin(async (inner) => {
    await inner.unsafe(
      `SELECT 1 FROM "exam_enrollments" WHERE "id" = $1 FOR UPDATE`,
      [enrollmentId],
    );
    const xidRows = (await inner.unsafe(
      `SELECT txid_current()::text AS xid`,
    )) as Array<{ xid: string }>;
    gateXid.resolve(xidRows[0]!.xid);
    held.resolve();
    await releaseSignal.promise;
  });
  await held.promise;
  const xid = await gateXid.promise;
  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    releaseSignal.resolve();
    await tx;
  };
  return {
    sql: observer.sql,
    xid,
    release,
    dispose: async () => {
      await release().catch(() => undefined);
      await gate.sql.end();
      await observer.sql.end();
    },
  };
}

beforeAll(async () => {
  usePairAppended();
  iso = await setupIsolatedTestDb({
    namespace: "lease-key-order",
    databaseUrl: resolveTestDbUrl(),
  });
  const opts = { databaseUrl: iso.databaseUrl, schemaName: iso.schemaName };
  ctx = await buildTestApp(routePlugin, opts);
  secondApp = await buildTestApp(routePlugin, opts);
  thirdApp = await buildTestApp(routePlugin, opts);

  const now = new Date();
  courseId = randomUUID();
  await ctx.db.insert(schema.courses).values({
    id: courseId,
    organizationId: ctx.org.id,
    name: "Key Order Course",
    code: `KO-${courseId.slice(0, 4)}`,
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
  candidateProfileId = await ensureCandidateProfile(ctx);
}, 240_000);

afterAll(async () => {
  ctx.setNow(null);
  secondApp.setNow(null);
  thirdApp.setNow(null);
  await thirdApp.cleanup();
  await secondApp.cleanup();
  await ctx.cleanup();
  await iso.cleanup();
  if (ORIGINAL_PRESET === undefined) delete process.env.PRODUCT_PRESET;
  else process.env.PRODUCT_PRESET = ORIGINAL_PRESET;
  if (ORIGINAL_APPEND === undefined) {
    delete process.env.PRODUCT_CAPABILITIES_APPEND;
  } else {
    process.env.PRODUCT_CAPABILITIES_APPEND = ORIGINAL_APPEND;
  }
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
}, 30_000);

describe("D8 matrix — takeover before the old end's writes", () => {
  it("rejects the old end's new save and submit with zero writes; the new holder sees the pre-takeover answer and deadline", async () => {
    const started = await startAttempt();
    const oldCookies = {
      "auth-token": ctx.candidateToken,
      ...leaseCookie(started.attemptId, started.leaseToken),
    };

    // Reference fact: the old end's last accepted save is durable before the
    // operator's takeover transaction starts.
    const s1 = await save(ctx, started.attemptId, oldCookies, {
      answer: true,
      clientSeq: 1,
      baseVersion: 0,
    });
    expect(s1.statusCode, s1.body).toBe(200);
    expect(s1.json()).toMatchObject({ accepted: true, serverVersion: 1 });
    const preTakeover = await attemptRow(started.attemptId);
    expect(preTakeover.deadlineAt).not.toBeNull();

    const {
      leaseToken: newLease,
      sessionToken: newSession,
      requestId,
    } = await takeoverAndClaim(started.attemptId);
    const newCookies = {
      "auth-token": newSession,
      ...leaseCookie(started.attemptId, newLease),
    };

    // Sanity on the takeover facts this case is built on.
    const takeoverReceipts = (await commandReceipts(started.attemptId)).filter(
      (r) => r.commandType === "lease_takeover",
    );
    expect(takeoverReceipts).toHaveLength(1);
    expect(takeoverReceipts[0]!.outcome).toBe("applied");
    expect((await attemptRow(started.attemptId)).leaseGeneration).toBe(1);
    const handoffsAfterTakeover = await handoffRows(started.attemptId);
    expect(handoffsAfterTakeover).toHaveLength(1);
    expect(handoffsAfterTakeover[0]!.requestId).toBe(requestId);
    expect(handoffsAfterTakeover[0]!.consumedAt).not.toBeNull();

    const frozen = await fourCategorySnapshot(started.attemptId);

    // Cell: takeover commits FIRST; a new clientSeq from the old end is
    // rejected on the 200 reason channel and must leave every category intact.
    const oldNewSave = await save(ctx, started.attemptId, oldCookies, {
      answer: false,
      clientSeq: 2,
      baseVersion: 1,
    });
    expect(oldNewSave.statusCode, oldNewSave.body).toBe(200);
    expect(oldNewSave.json()).toMatchObject({
      accepted: false,
      reason: "LEASE_REVOKED",
    });
    expect(await fourCategorySnapshot(started.attemptId)).toEqual(frozen);

    // Cell: the old end's submit is a 409 LEASE_REVOKED with zero state change
    // (not a crash-recovery grading write).
    const oldSubmit = await submit(ctx, started.attemptId, oldCookies);
    expect(oldSubmit.statusCode, oldSubmit.body).toBe(409);
    expect(oldSubmit.json().error.code).toBe("LEASE_REVOKED");
    expect(await fourCategorySnapshot(started.attemptId)).toEqual(frozen);

    // The new holder reads the old end's last answer and the SAME deadline the
    // attempt had when the takeover committed.
    const newTake = await ctx.app.inject({
      method: "GET",
      url: `/api/candidate/attempts/${started.attemptId}/take`,
      cookies: {
        "auth-token": newSession,
        ...leaseCookie(started.attemptId, newLease),
      },
    });
    expect(newTake.statusCode, newTake.body).toBe(200);
    const takenQuestion = (
      newTake.json().questions as Array<Record<string, unknown>>
    ).find((q) => q.id === questionId)!;
    expect(takenQuestion.answerValue).toBe(true);
    expect(newTake.json().effectiveDeadline).toBe(
      preTakeover.deadlineAt!.toISOString(),
    );

    // The new holder can still write; the rejected old-end clientSeq never
    // claimed a receipt slot.
    const newSave = await save(ctx, started.attemptId, newCookies, {
      answer: false,
      clientSeq: 2,
      baseVersion: 1,
    });
    expect(newSave.statusCode, newSave.body).toBe(200);
    expect(newSave.json()).toMatchObject({ accepted: true, serverVersion: 2 });

    const finalRow = await attemptRow(started.attemptId);
    expect(finalRow.status).toBe("in_progress");
    expect(finalRow.submittedAt).toBeNull();
    expect(finalRow.submittedAnswers).toBeNull();
    expect(finalRow.leaseGeneration).toBe(1);
    expect(
      (await saveReceipts(started.attemptId))
        .map((r) => r.clientSeq)
        .sort((a, b) => a - b),
    ).toEqual([1, 2]);
    expect(await gradingEntries(started.attemptId)).toHaveLength(0);
  }, 30_000);
});

describe("D8 matrix — same operationId on a second connection", () => {
  it("returns the stored receipt and applies the takeover exactly once", async () => {
    const started = await startAttempt();
    const target = await takeoverRequest(
      started.attemptId,
      candidateSessionToken(),
    );
    const operationId = randomUUID();
    const preTakeover = await attemptRow(started.attemptId);

    const gate = await holdEnrollmentGate(started.enrollmentId);
    try {
      const first = staffTakeover(ctx, started.attemptId, {
        requestId: target.requestId,
        operationId,
        expectedGeneration: 0,
      });
      const second = staffTakeover(secondApp, started.attemptId, {
        requestId: target.requestId,
        operationId,
        expectedGeneration: 0,
      });
      // Both transactions already read "no receipt" and are now blocked on the
      // enrollment row: the replay below is a genuine two-connection race.
      const waiters = await waitForEnrollmentLockWaiters(gate, 2);
      expect(waiters.length).toBeGreaterThanOrEqual(2);
      await gate.release();
      const [a, b] = await Promise.all([first, second]);

      expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
      const applied = [a, b].filter((r) => r.json().disposition === "applied");
      const replayed = [a, b].filter(
        (r) => r.json().disposition === "idempotent_replay",
      );
      expect(applied).toHaveLength(1);
      expect(replayed).toHaveLength(1);
      const appliedBody = applied[0]!.json();
      const replayBody = replayed[0]!.json();
      expect(replayBody.outcome).toBe("applied");
      expect(replayBody.operationId).toBe(operationId);
      // The replay is the STORED immutable fact, not a re-derived projection.
      expect(replayBody.createdAt).toBe(appliedBody.createdAt);
      expect(replayBody.resultPayload).toEqual(appliedBody.resultPayload);
      expect(replayBody.resultPayload.handoffId).toBeTruthy();

      // One durable effect before the claim: generation 1, one handoff, no
      // active lease, one applied receipt.
      expect((await attemptRow(started.attemptId)).leaseGeneration).toBe(1);
      const receipts = (await commandReceipts(started.attemptId)).filter(
        (r) => r.commandType === "lease_takeover",
      );
      expect(receipts).toHaveLength(1);
      expect(receipts[0]!.outcome).toBe("applied");
      expect(receipts[0]!.operationId).toBe(operationId);
      const handoffs = await handoffRows(started.attemptId);
      expect(handoffs).toHaveLength(1);
      expect(handoffs[0]!.generation).toBe(1);
      expect(handoffs[0]!.operationId).toBe(operationId);
      expect(handoffs[0]!.consumedAt).toBeNull();
      const leasesBeforeClaim = await leaseRows(started.attemptId);
      expect(leasesBeforeClaim).toHaveLength(1);
      expect(leasesBeforeClaim[0]!.generation).toBe(0);
      expect(leasesBeforeClaim[0]!.supersededAt).not.toBeNull();

      // The one-time handoff is still consumable exactly once; the replay did
      // not mint a second one.
      const claimed = await claim(
        started.attemptId,
        target.requestId,
        target.token,
      );
      expect(claimed.statusCode, claimed.body).toBe(200);
      expect(claimed.json()).toMatchObject({ claimed: true, generation: 1 });
      const newLeaseToken = leaseCookieFrom(claimed);

      const handoffsAfterClaim = await handoffRows(started.attemptId);
      expect(handoffsAfterClaim).toHaveLength(1);
      expect(handoffsAfterClaim[0]!.consumedAt).not.toBeNull();
      const leasesAfterClaim = await leaseRows(started.attemptId);
      const active = leasesAfterClaim.filter(
        (l) => l.revokedAt === null && l.supersededAt === null,
      );
      expect(active).toHaveLength(1);
      expect(active[0]!.generation).toBe(1);

      await ctx.drainAuditWrites();
      const audits = await ctx.db
        .select()
        .from(schema.auditLogs)
        .where(eq(schema.auditLogs.targetId, started.attemptId));
      expect(
        audits.filter((a) => a.action === "attempt.lease.takeover"),
      ).toHaveLength(1);

      // The new holder resumes with the claimed lease (no second effect).
      const take = await ctx.app.inject({
        method: "GET",
        url: `/api/candidate/attempts/${started.attemptId}/take`,
        cookies: {
          "auth-token": target.token,
          ...leaseCookie(started.attemptId, newLeaseToken),
        },
      });
      expect(take.statusCode, take.body).toBe(200);
      const liveRow = await attemptRow(started.attemptId);
      expect(liveRow.status).toBe("in_progress");
      expect(liveRow.submittedAt).toBeNull();
      expect(liveRow.submittedAnswers).toBeNull();
      expect(liveRow.answers).toEqual([]);
      expect(liveRow.deadlineAt).toEqual(preTakeover.deadlineAt);
      expect(liveRow.lastActivityAt!.getTime()).toBeGreaterThanOrEqual(
        preTakeover.lastActivityAt!.getTime(),
      );
      expect(await saveReceipts(started.attemptId)).toHaveLength(0);
      expect(await gradingEntries(started.attemptId)).toHaveLength(0);
    } finally {
      await gate.dispose();
    }
  }, 30_000);
});

type ThreeWayContender = "submit" | "takeover" | "scan";

interface ThreeWayCase {
  name: string;
  enqueueOrder: [ThreeWayContender, ThreeWayContender, ThreeWayContender];
  submitPhase: "before" | "after";
  takeoverPhase: "before" | "after";
  scanPhase: "before" | "after";
  /**
   * The deadline scan can commit the graded terminal before the submit
   * transaction reads the attempt; the submit then returns the documented
   * idempotent graded replay (200) instead of LEASE_REVOKED. When true,
   * accept either status and pin the 200 body to the final terminal row.
   */
  allowTerminalReplay?: boolean;
  expected: {
    submissionReason: "manual" | "deadline";
    generation: 0 | 1;
    submitStatus: 200 | 409;
    takeoverDisposition: "applied" | "no_change";
    scanSubmitted: number;
  };
}

/**
 * Runs one ordering of the three contenders behind the enrollment gate. The
 * launch (and therefore lock-queue) order is the matrix cell; every request
 * samples its own server clock before it blocks, so a submit/takeover sampled
 * before the deadline and a scan sampled after it are a real reachable
 * interleaving, not a fabricated one.
 */
async function runThreeWayRace(spec: ThreeWayCase): Promise<void> {
  const started = await startAttempt();
  const oldCookies = {
    "auth-token": ctx.candidateToken,
    ...leaseCookie(started.attemptId, started.leaseToken),
  };
  const s1 = await save(ctx, started.attemptId, oldCookies, {
    answer: true,
    clientSeq: 1,
    baseVersion: 0,
  });
  expect(s1.statusCode, s1.body).toBe(200);
  expect(s1.json()).toMatchObject({ accepted: true, serverVersion: 1 });

  const deadlineAt = new Date(Date.now() + 60_000);
  await ctx.db
    .update(schema.examAttempts)
    .set({ deadlineAt })
    .where(eq(schema.examAttempts.id, started.attemptId));
  const phaseNow = (phase: "before" | "after") =>
    new Date(deadlineAt.getTime() + (phase === "before" ? -1_000 : 1_000));
  const preRace = await attemptRow(started.attemptId);

  ctx.setNow(phaseNow(spec.submitPhase));
  secondApp.setNow(phaseNow(spec.takeoverPhase));
  const target = await takeoverRequest(
    started.attemptId,
    candidateSessionToken(),
  );
  const operationId = randomUUID();

  const gate = await holdEnrollmentGate(started.enrollmentId);
  let submitPromise: ReturnType<typeof submit> | null = null;
  let takeoverPromise: ReturnType<typeof staffTakeover> | null = null;
  let scanPromise: ReturnType<typeof scanDatabaseForExpiredAttempts> | null =
    null;
  try {
    let launched = 0;
    for (const contender of spec.enqueueOrder) {
      if (contender === "submit") {
        submitPromise = submit(ctx, started.attemptId, oldCookies);
      } else if (contender === "takeover") {
        takeoverPromise = staffTakeover(secondApp, started.attemptId, {
          requestId: target.requestId,
          operationId,
          expectedGeneration: 0,
        });
      } else {
        scanPromise = scanDatabaseForExpiredAttempts(thirdApp.app, () =>
          phaseNow(spec.scanPhase),
        );
      }
      launched += 1;
      // Each contender is proven to be parked on the gate BEFORE the next one
      // is launched, so the lock queue order is exactly `enqueueOrder`.
      await waitForEnrollmentLockWaiters(gate, launched);
    }

    await gate.release();
    const [submitRes, takeoverRes, scanResult] = await Promise.all([
      submitPromise!,
      takeoverPromise!,
      scanPromise!,
    ]);

    // At most one terminal transition: whichever contender won the Attempt
    // lock, exactly one submission fact exists and grading ran once.
    const row = await attemptRow(started.attemptId);
    expect(row.submittedAt, spec.name).not.toBeNull();
    expect(["submitted", "graded"]).toContain(row.status);
    expect(row.submissionReason).toBe(spec.expected.submissionReason);
    expect(row.leaseGeneration).toBe(spec.expected.generation);
    expect(await gradingEntries(started.attemptId)).toHaveLength(1);
    // EV-DB: the pre-race accepted save is one receipt, the frozen deadline is
    // unchanged, and the terminal path never rewinds the activity high-water.
    const saveReceiptRows = await saveReceipts(started.attemptId);
    expect(saveReceiptRows).toHaveLength(1);
    expect(saveReceiptRows[0]!.clientSeq).toBe(1);
    expect(row.deadlineAt).toEqual(preRace.deadlineAt);
    expect(row.lastActivityAt!.getTime()).toBeGreaterThanOrEqual(
      preRace.lastActivityAt!.getTime(),
    );

    // No answer loss: the pre-race accepted save is in the frozen snapshot.
    const frozenAnswers = row.submittedAnswers as {
      answers: Array<{ questionId: string; value: unknown }>;
    } | null;
    expect(
      frozenAnswers?.answers.find((a) => a.questionId === questionId)?.value,
    ).toBe(true);
    const draftAnswers = row.answers as Array<{
      questionId: string;
      answer: unknown;
    }>;
    expect(draftAnswers.find((a) => a.questionId === questionId)?.answer).toBe(
      true,
    );

    // One lease/command fact set, consistent with the observed generation.
    const leases = await leaseRows(started.attemptId);
    const active = leases.filter(
      (l) => l.revokedAt === null && l.supersededAt === null,
    );
    const handoffs = await handoffRows(started.attemptId);
    const takeoverReceipts = (await commandReceipts(started.attemptId)).filter(
      (r) => r.commandType === "lease_takeover",
    );
    expect(takeoverReceipts).toHaveLength(1);
    expect(takeoverReceipts[0]!.operationId).toBe(operationId);

    await ctx.drainAuditWrites();
    const audits = (
      await ctx.db
        .select()
        .from(schema.auditLogs)
        .where(eq(schema.auditLogs.targetId, started.attemptId))
    ).filter((a) => a.action === "attempt.lease.takeover");

    expect(takeoverRes.statusCode, takeoverRes.body).toBe(200);
    expect(takeoverRes.json().disposition).toBe(
      spec.expected.takeoverDisposition,
    );
    if (spec.expected.generation === 0) {
      // The terminal transition won: the takeover reconciled first and
      // returned terminal without advancing the generation or a handoff.
      expect(takeoverRes.json().resultPayload.terminal).toBe(true);
      expect(takeoverReceipts[0]!.outcome).toBe("no_change");
      expect(
        (takeoverReceipts[0]!.resultPayload as Record<string, unknown>)
          .terminal,
      ).toBe(true);
      expect(handoffs).toHaveLength(0);
      expect(leases).toHaveLength(1);
      expect(active).toHaveLength(1);
      expect(active[0]!.generation).toBe(0);
      expect(audits).toHaveLength(0);
    } else {
      // The takeover won: generation 1 exactly, one unconsumed handoff, the
      // old lease superseded and one applied receipt + audit — even though the
      // deadline scan then froze the attempt terminal.
      expect(takeoverRes.json().resultPayload.terminal).toBe(false);
      expect(takeoverReceipts[0]!.outcome).toBe("applied");
      expect(
        (takeoverReceipts[0]!.resultPayload as Record<string, unknown>)
          .generation,
      ).toBe(1);
      expect(leases).toHaveLength(1);
      expect(leases[0]!.supersededAt).not.toBeNull();
      expect(active).toHaveLength(0);
      expect(handoffs).toHaveLength(1);
      expect(handoffs[0]!.consumedAt).toBeNull();
      expect(audits).toHaveLength(1);
    }

    const allowedSubmitStatuses: number[] = spec.allowTerminalReplay
      ? [200, 409]
      : [spec.expected.submitStatus];
    expect(allowedSubmitStatuses).toContain(submitRes.statusCode);
    if (submitRes.statusCode === 409) {
      expect(submitRes.json().error.code).toBe("LEASE_REVOKED");
    } else if (spec.allowTerminalReplay) {
      // The graded early return skips the lease proof by design (A-07b/A-07c).
      // A 200 is valid only as the terminal snapshot of the final graded row.
      expect(row.status).toBe("graded");
      expect(submitRes.json().status).toBe(row.status);
      expect(new Date(submitRes.json().submittedAt).getTime()).toBe(
        row.submittedAt?.getTime(),
      );
    }
    expect(scanResult.discoveredCount).toBeGreaterThanOrEqual(1);
    expect(scanResult.submittedCount).toBe(spec.expected.scanSubmitted);
    expect(scanResult.failedCount).toBe(0);
  } finally {
    ctx.setNow(null);
    secondApp.setNow(null);
    await gate.dispose();
  }
}

describe("D8 matrix — manual submit × deadline scan × takeover", () => {
  it("manual submit queued first: manual terminal, takeover terminal, scan no-op", async () => {
    await runThreeWayRace({
      name: "submit-first",
      enqueueOrder: ["submit", "takeover", "scan"],
      submitPhase: "before",
      takeoverPhase: "after",
      scanPhase: "after",
      expected: {
        submissionReason: "manual",
        generation: 0,
        submitStatus: 200,
        takeoverDisposition: "no_change",
        scanSubmitted: 0,
      },
    });
  }, 60_000);

  it("takeover queued first before the deadline: generation 1, then the deadline scan freezes once", async () => {
    await runThreeWayRace({
      name: "takeover-first",
      enqueueOrder: ["takeover", "submit", "scan"],
      submitPhase: "before",
      takeoverPhase: "before",
      scanPhase: "after",
      // The scan may terminalize before submit reads the row; both the
      // terminal replay (200) and LEASE_REVOKED (409) are valid here.
      allowTerminalReplay: true,
      expected: {
        submissionReason: "deadline",
        generation: 1,
        submitStatus: 409,
        takeoverDisposition: "applied",
        scanSubmitted: 1,
      },
    });
  }, 60_000);

  it("deadline scan queued first: deadline terminal, takeover terminal, submit idempotent", async () => {
    await runThreeWayRace({
      name: "scan-first",
      enqueueOrder: ["scan", "submit", "takeover"],
      submitPhase: "before",
      takeoverPhase: "after",
      scanPhase: "after",
      expected: {
        submissionReason: "deadline",
        generation: 0,
        submitStatus: 200,
        takeoverDisposition: "no_change",
        scanSubmitted: 1,
      },
    });
  }, 60_000);
});
