import { randomUUID } from "node:crypto";
import type { LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { schema } from "@exam/db/schema/pg";
import {
  buildTestApp,
  createAssignedUserForTest,
  type TestContext,
} from "../testHelpers.js";
import {
  getRuntimeConfig,
  resetRuntimeConfigForTest,
} from "../../config/runtimeConfig.js";
import { resetResolvedProductConfigurationForTest } from "../../product/compositionRoot.js";
import courseRoutes from "../course.js";
import questionRoutes from "../question.js";
import examRoutes from "../exam.js";
import attemptRoutes from "../attempts.js";
import {
  DEFAULT_CONTROL_FLAGS,
  buildExamPayload,
  disruptAttempt,
  enrollCandidateForExam,
  ensureCandidateProfile,
} from "./__tests__/attempts.testHelpers.js";

/**
 * An exam whose frozen flags do not require single-device answering is
 * outside the answer-lease regime (ADR-030 D8: the lease is a per-exam
 * policy). Such an exam must pay nothing for it:
 *   - the three read entries open no attempt/lease snapshot transaction and
 *     issue no statement against lease storage;
 *   - the write entries issue no lease statement either.
 * With the policy ON the single-snapshot read stays: attempt content and the
 * holder decision are read in ONE transaction.
 *
 * Evidence is the statement stream the app's connection pool actually sends
 * to PostgreSQL — BEGIN/COMMIT included — captured per request.
 */

const ORIGINAL_PRESET = process.env.PRODUCT_PRESET;
const ORIGINAL_APPEND = process.env.PRODUCT_CAPABILITIES_APPEND;

interface Candidate {
  candidateProfileId: string;
  token: string;
}

interface Started {
  examId: string;
  attemptId: string;
}

let ctx: TestContext;
let courseId: string;
let questionId: string;
let ordinary: Candidate;
/** A separate candidate, so the policy-off list never mixes in a lease exam. */
let singleDevice: Candidate;

function usePairAppended(): void {
  process.env.PRODUCT_CAPABILITIES_APPEND =
    "admission.roster,attempt.single_device";
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
}

function cookies(
  candidate: Candidate,
  leaseToken?: string,
  attemptId?: string,
) {
  return {
    cookies: {
      "auth-token": candidate.token,
      ...(leaseToken && attemptId
        ? { [`attempt-lease.${attemptId}`]: leaseToken }
        : {}),
    },
  };
}

function adminCookies() {
  return { cookies: { "auth-token": ctx.adminToken } };
}

function leaseCookieFrom(response: {
  headers: Record<string, unknown>;
}): string | null {
  const setCookie = response.headers["set-cookie"] as unknown;
  const lines = Array.isArray(setCookie) ? setCookie : [setCookie];
  const line = lines.find((entry) =>
    String(entry).startsWith("attempt-lease."),
  ) as string | undefined;
  return line ? line.split(";")[0]!.split("=").slice(1).join("=") : null;
}

async function createExam(
  candidate: Candidate,
  singleDevicePolicy: boolean,
): Promise<string> {
  const res = await ctx.app.inject({
    method: "POST",
    url: "/api/exams",
    payload: buildExamPayload({
      title: `Lease policy ${randomUUID().slice(0, 8)}`,
      courseId,
      questionIds: [questionId],
      totalScore: 50,
      passingScore: 0,
      controlFlags: {
        ...DEFAULT_CONTROL_FLAGS,
        requireSingleActiveDevice: singleDevicePolicy,
      },
    }),
    ...adminCookies(),
  });
  expect(res.statusCode, res.body).toBe(201);
  const examId = res.json().id as string;
  const publish = await ctx.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/publish`,
    ...adminCookies(),
  });
  expect(publish.statusCode, publish.body).toBe(200);
  await enrollCandidateForExam(ctx, candidate.candidateProfileId, examId);
  return examId;
}

async function startAttempt(
  candidate: Candidate,
  singleDevicePolicy: boolean,
): Promise<Started & { leaseToken: string | null }> {
  const examId = await createExam(candidate, singleDevicePolicy);
  const start = await ctx.app.inject({
    method: "POST",
    url: `/api/attempts/${examId}/start`,
    ...cookies(candidate),
  });
  expect(start.statusCode, start.body).toBe(201);
  return {
    examId,
    attemptId: start.json().id as string,
    leaseToken: leaseCookieFrom(start),
  };
}

// ── Statement capture ─────────────────────────────────────────────────────

interface StatementLog {
  /** Statements inside explicit transactions, one entry per transaction. */
  transactions: string[][];
  /** Statements issued outside any explicit transaction. */
  autocommit: string[];
}

/** One statement as seen by the debug hook, pinned to its connection. */
interface CapturedStatement {
  connection: unknown;
  text: string;
}

/**
 * Runs one HTTP request and returns everything the pool sent to PostgreSQL
 * while it ran. postgres.js consults its `debug` option per statement — on
 * every pooled connection, transaction statements included — so installing
 * it for exactly the measured request observes real driver traffic without
 * replacing any function. The connection id is captured too: transactions
 * from concurrent exams interleave in one flat stream, and only a
 * per-connection stream has unambiguous begin/commit boundaries.
 */
async function recordRequest(
  request: () => Promise<LightMyRequestResponse>,
): Promise<{ result: LightMyRequestResponse; log: StatementLog }> {
  // Audit writes scheduled by fixture setup must not bleed into the window.
  await ctx.drainAuditWritesStrict();
  const options = ctx.conn.sql.options;
  const previous = options.debug;
  const statements: CapturedStatement[] = [];
  options.debug = (connection, text) => {
    statements.push({ connection, text });
  };
  try {
    const result = await request();
    return { result, log: splitIntoTransactions(statements) };
  } finally {
    options.debug = previous;
  }
}

function splitIntoTransactions(captured: CapturedStatement[]): StatementLog {
  // INVARIANT: one pooled connection runs at most one transaction at a time,
  // so begin/commit boundaries are only unambiguous per connection. The
  // candidate exam list processes its exams inside Promise.all, and a flat
  // single-pass split over interleaved transactions would merge and drop
  // groups nondeterministically (CI observed 2 groups where 3 exams each ran
  // one snapshot transaction).
  const streams = new Map<unknown, string[]>();
  for (const { connection, text } of captured) {
    const stream = streams.get(connection);
    if (stream === undefined) streams.set(connection, [text]);
    else stream.push(text);
  }
  const log: StatementLog = { transactions: [], autocommit: [] };
  for (const stream of streams.values()) {
    let open: string[] | null = null;
    for (const text of stream) {
      const verb = text.trimStart().split(/\s/, 1)[0]!.toLowerCase();
      if (verb === "begin") {
        open = [];
      } else if (verb === "commit" || verb === "rollback") {
        log.transactions.push(open ?? []);
        open = null;
      } else {
        (open ?? log.autocommit).push(text);
      }
    }
    if (open !== null) log.transactions.push(open);
  }
  return log;
}

function everyStatement(log: StatementLog): string[] {
  return [...log.autocommit, ...log.transactions.flat()];
}

function transactionsTouchingAttempts(log: StatementLog): string[][] {
  return log.transactions.filter((tx) => tx.some(touchesAttemptRows));
}

// Lease bookkeeping: the lease tables, or the generation-only projection of
// `exam_attempts` (an ordinary row read selects the whole attempt row and
// never matches this).
function isLeaseStatement(text: string): boolean {
  return (
    /"attempt_lease\w*"/.test(text) ||
    /^select\s+"lease_generation"\s+from\s+"exam_attempts"/i.test(text)
  );
}

function touchesAttemptRows(text: string): boolean {
  return /from "exam_attempts"/.test(text);
}

function touchesExamRows(text: string): boolean {
  return /from "exams"/.test(text);
}

function expectNoLeaseStatement(log: StatementLog): void {
  expect(everyStatement(log).filter(isLeaseStatement)).toEqual([]);
}

// ── Suite ─────────────────────────────────────────────────────────────────

beforeAll(async () => {
  usePairAppended();
  ctx = await buildTestApp(async (fastify) => {
    await fastify.register(courseRoutes);
    await fastify.register(questionRoutes);
    await fastify.register(examRoutes, { prefix: "" });
    await fastify.register(attemptRoutes);
  });

  const now = new Date();
  courseId = randomUUID();
  await ctx.db.insert(schema.courses).values({
    id: courseId,
    organizationId: ctx.org.id,
    name: "Lease Policy Course",
    code: `LP-${courseId.slice(0, 4)}`,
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

  ordinary = {
    candidateProfileId: await ensureCandidateProfile(ctx),
    token: ctx.candidateToken,
  };
  const other = await createAssignedUserForTest(
    ctx.db,
    ctx.org.id,
    "Candidate",
    "lease-policy-single-device",
  );
  const profileId = randomUUID();
  await ctx.db.insert(schema.candidateProfiles).values({
    id: profileId,
    organizationId: ctx.org.id,
    userId: other.user.id,
    fields: {},
    createdAt: now,
    updatedAt: now,
  });
  singleDevice = { candidateProfileId: profileId, token: other.token };
}, 180_000);

afterAll(async () => {
  await ctx.cleanup();
  if (ORIGINAL_PRESET === undefined) delete process.env.PRODUCT_PRESET;
  else process.env.PRODUCT_PRESET = ORIGINAL_PRESET;
  if (ORIGINAL_APPEND === undefined) {
    delete process.env.PRODUCT_CAPABILITIES_APPEND;
  } else {
    process.env.PRODUCT_CAPABILITIES_APPEND = ORIGINAL_APPEND;
  }
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
});

function startOrdinaryAttempt() {
  return startAttempt(ordinary, false);
}

describe("single-device policy off — read entries", () => {
  it("GET /attempts/:id runs without a transaction and without a lease statement", async () => {
    const started = await startOrdinaryAttempt();

    const { result, log } = await recordRequest(() =>
      ctx.app.inject({
        method: "GET",
        url: `/api/attempts/${started.attemptId}`,
        ...cookies(ordinary),
      }),
    );

    expect(result.statusCode, result.body).toBe(200);
    expect(log.transactions).toEqual([]);
    expectNoLeaseStatement(log);
  });

  it("GET /candidate/exams/:examId reads the attempt rows outside any transaction and issues no lease statement", async () => {
    const started = await startOrdinaryAttempt();

    const { result, log } = await recordRequest(() =>
      ctx.app.inject({
        method: "GET",
        url: `/api/candidate/exams/${started.examId}`,
        ...cookies(ordinary),
      }),
    );

    expect(result.statusCode, result.body).toBe(200);
    // The in-progress attempt stays fully visible: no holder decision runs.
    expect(result.json()).toMatchObject({
      id: started.examId,
      activeAttemptId: started.attemptId,
      primaryAction: "resume",
    });
    expect(transactionsTouchingAttempts(log)).toEqual([]);
    expect(everyStatement(log).filter(touchesAttemptRows)).toHaveLength(1);
    expectNoLeaseStatement(log);
  });

  it("GET /candidate/exams opens only the exam-status reconciliation transaction and issues no lease statement", async () => {
    const started = await startOrdinaryAttempt();

    const { result, log } = await recordRequest(() =>
      ctx.app.inject({
        method: "GET",
        url: "/api/candidate/exams",
        ...cookies(ordinary),
      }),
    );

    expect(result.statusCode, result.body).toBe(200);
    const entries = result.json() as Array<Record<string, unknown>>;
    expect(
      entries.find((entry) => entry.examId === started.examId),
    ).toMatchObject({
      latestAttemptId: started.attemptId,
      latestAttemptStatus: "in_progress",
    });
    // One short transaction per listed exam is the exam-status reconciliation
    // every read entry ran before the answer lease existed; it is
    // policy-independent and is the whole transaction budget of this request.
    expect(log.transactions).toHaveLength(entries.length);
    expect(transactionsTouchingAttempts(log)).toEqual([]);
    expectNoLeaseStatement(log);
  });
});

describe("single-device policy off — write entries", () => {
  it("start (new attempt) issues no lease statement and delivers no lease cookie", async () => {
    const examId = await createExam(ordinary, false);

    const { result, log } = await recordRequest(() =>
      ctx.app.inject({
        method: "POST",
        url: `/api/attempts/${examId}/start`,
        ...cookies(ordinary),
      }),
    );

    expect(result.statusCode, result.body).toBe(201);
    expect(leaseCookieFrom(result)).toBeNull();
    expectNoLeaseStatement(log);
  });

  it("start (resume) issues no lease statement", async () => {
    const started = await startOrdinaryAttempt();

    const { result, log } = await recordRequest(() =>
      ctx.app.inject({
        method: "POST",
        url: `/api/attempts/${started.examId}/start`,
        ...cookies(ordinary),
      }),
    );

    expect(result.statusCode, result.body).toBe(200);
    expectNoLeaseStatement(log);
  });

  it("take issues no lease statement", async () => {
    const started = await startOrdinaryAttempt();

    const { result, log } = await recordRequest(() =>
      ctx.app.inject({
        method: "GET",
        url: `/api/candidate/attempts/${started.attemptId}/take`,
        ...cookies(ordinary),
      }),
    );

    expect(result.statusCode, result.body).toBe(200);
    expect(leaseCookieFrom(result)).toBeNull();
    expectNoLeaseStatement(log);
  });

  it("save issues no lease statement", async () => {
    const started = await startOrdinaryAttempt();

    const { result, log } = await recordRequest(() =>
      ctx.app.inject({
        method: "POST",
        url: `/api/attempts/${started.attemptId}/answers/${questionId}`,
        payload: {
          attemptId: started.attemptId,
          questionId,
          answer: true,
          clientSeq: 1,
          clientSavedAt: new Date().toISOString(),
          baseVersion: 0,
        },
        ...cookies(ordinary),
      }),
    );

    expect(result.statusCode, result.body).toBe(200);
    expect(result.json()).toMatchObject({ accepted: true });
    expectNoLeaseStatement(log);
    // Acceptance 14: the save gate reuses the policy loaded by the
    // own-attempt authorization chain — the as-built lazy witness's extra
    // plain `exams.findById` is gone. The two remaining exams reads are the
    // canonical FOR SHARE reconciliation reads of the save path.
    expect(
      everyStatement(log).filter(
        (text) => touchesExamRows(text) && !/for share/.test(text),
      ),
    ).toEqual([]);
  });

  it("restore issues no lease statement", async () => {
    const started = await startOrdinaryAttempt();
    await disruptAttempt(ctx.db, ctx.org.id, started.attemptId);

    const { result, log } = await recordRequest(() =>
      ctx.app.inject({
        method: "POST",
        url: `/api/attempts/${started.attemptId}/restore`,
        ...cookies(ordinary),
      }),
    );

    expect(result.statusCode, result.body).toBe(200);
    expectNoLeaseStatement(log);
  });

  it("start on a disrupted attempt (engine restore branch) issues no lease statement", async () => {
    const started = await startOrdinaryAttempt();
    await disruptAttempt(ctx.db, ctx.org.id, started.attemptId);

    const { result, log } = await recordRequest(() =>
      ctx.app.inject({
        method: "POST",
        url: `/api/attempts/${started.examId}/start`,
        ...cookies(ordinary),
      }),
    );

    expect(result.statusCode, result.body).toBe(200);
    expectNoLeaseStatement(log);
  });

  it("submit issues no lease statement", async () => {
    const started = await startOrdinaryAttempt();

    const { result, log } = await recordRequest(() =>
      ctx.app.inject({
        method: "POST",
        url: `/api/attempts/${started.attemptId}/submit`,
        ...cookies(ordinary),
      }),
    );

    expect(result.statusCode, result.body).toBe(200);
    expectNoLeaseStatement(log);
    // Acceptance 14: the two plain exams reads are pre-existing (the
    // minSubmitAfterStartMinutes projection and the finalizeGrading exam
    // snapshot). The lease guard's removed `exams.findById` would make three.
    expect(
      everyStatement(log).filter(
        (text) => touchesExamRows(text) && !/for share/.test(text),
      ),
    ).toHaveLength(2);
  });
});

describe("single-device policy on — the single-snapshot read stays", () => {
  it("GET /attempts/:id reads the attempt content and the holder decision in one transaction", async () => {
    const started = await startAttempt(singleDevice, true);

    const { result, log } = await recordRequest(() =>
      ctx.app.inject({
        method: "GET",
        url: `/api/attempts/${started.attemptId}`,
        ...cookies(
          singleDevice,
          started.leaseToken ?? undefined,
          started.attemptId,
        ),
      }),
    );

    expect(result.statusCode, result.body).toBe(200);
    expect(log.transactions).toHaveLength(1);
    const [snapshot] = log.transactions;
    expect(snapshot!.some(touchesAttemptRows)).toBe(true);
    expect(snapshot!.some(isLeaseStatement)).toBe(true);
  });

  it("GET /candidate/exams/:examId reads the attempt rows and the holder decision in one transaction", async () => {
    const started = await startAttempt(singleDevice, true);

    const { result, log } = await recordRequest(() =>
      ctx.app.inject({
        method: "GET",
        url: `/api/candidate/exams/${started.examId}`,
        ...cookies(
          singleDevice,
          started.leaseToken ?? undefined,
          started.attemptId,
        ),
      }),
    );

    expect(result.statusCode, result.body).toBe(200);
    expect(result.json()).toMatchObject({
      activeAttemptId: started.attemptId,
      primaryAction: "resume",
    });
    const snapshots = transactionsTouchingAttempts(log);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]!.some(isLeaseStatement)).toBe(true);
  });

  it("GET /candidate/exams reads every attempt's status and holder decision inside one transaction each", async () => {
    const started = await startAttempt(singleDevice, true);

    const { result, log } = await recordRequest(() =>
      ctx.app.inject({
        method: "GET",
        url: "/api/candidate/exams",
        ...cookies(
          singleDevice,
          started.leaseToken ?? undefined,
          started.attemptId,
        ),
      }),
    );

    expect(result.statusCode, result.body).toBe(200);
    const entries = result.json() as Array<Record<string, unknown>>;
    expect(
      entries.find((entry) => entry.examId === started.examId),
    ).toMatchObject({
      latestAttemptId: started.attemptId,
      latestAttemptStatus: "in_progress",
    });
    const snapshots = transactionsTouchingAttempts(log);
    expect(snapshots).toHaveLength(entries.length);
    for (const snapshot of snapshots) {
      expect(snapshot.some(isLeaseStatement)).toBe(true);
    }
  });
});
