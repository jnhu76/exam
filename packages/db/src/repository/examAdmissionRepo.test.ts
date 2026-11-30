import { randomUUID } from "node:crypto";
import type { RequestContext } from "@exam/domain";
import { beforeAll, describe, expect, it, afterAll } from "vitest";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import type postgres from "postgres";
import { getWorkerScopedTestDb } from "../testDb.js";
import { schema } from "../schema/pg.js";
import { createPostgresDatabase } from "../postgres.js";
import { createExamAdmissionRepo } from "./examAdmissionRepo.js";
import type { Database } from "../types.js";

/**
 * #292 — real-PostgreSQL semantics for the durable admission repo:
 * partial-unique idempotent join, CAS admission/consumption, and the
 * (joined_at, id) active-ordering math. No mocks — DB constraints ARE the
 * invariants under test.
 */

function createContext(orgId: string): RequestContext {
  return {
    kind: "user" as const,
    actorId: randomUUID(),
    organizationId: orgId,
    role: "Admin",
    permissions: [],
    sessionId: randomUUID(),
    targetOrganizationId: orgId,
  };
}

let db: Database;
let ctx: RequestContext;
let orgId: string;
let examId: string;
let databaseUrl: string;
let schemaName: string | undefined;
let cleanup: (() => Promise<void>) | undefined;

/** Seeds enrollment + attempt rows so consumeActive can pair a REAL attempt id. */
async function seedAttempt(candidateId: string): Promise<string> {
  const now = new Date();
  const enrollmentId = randomUUID();
  await db.insert(schema.examEnrollments).values({
    id: enrollmentId,
    organizationId: orgId,
    examId,
    candidateId,
    // "started" (not a made-up value): the paired attempt below is in_progress,
    // so the enrollment must carry the started lifecycle status (#542 CHECK).
    status: "started",
    attemptCount: 0,
    createdAt: now,
    updatedAt: now,
  });
  const attemptId = randomUUID();
  await db.insert(schema.examAttempts).values({
    id: attemptId,
    organizationId: orgId,
    examId,
    enrollmentId,
    candidateId,
    attemptNo: 1,
    status: "in_progress",
    questionSnapshot: [],
    answers: [],
    startedAt: now,
    lastActivityAt: now,
    createdAt: now,
    updatedAt: now,
  });
  return attemptId;
}

// candidate_profiles requires an owning user; helper keeps that wiring in one place.
async function seedCandidateProfile(
  candidateId: string,
  organizationId: string = orgId,
): Promise<void> {
  const now = new Date();
  const userId = randomUUID();
  await db.insert(schema.users).values({
    id: userId,
    organizationId,
    username: `adm-${candidateId.slice(0, 8)}`,
    passwordHash: "x",
    name: "Admission Repo Test",
    role: "Candidate",
    isActive: true,
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(schema.candidateProfiles).values({
    id: candidateId,
    organizationId,
    userId,
    fields: {},
    createdAt: now,
    updatedAt: now,
  });
}

/** Creates a fresh exam for tests that depend on exact schedule counts. */
async function createFreshExam(
  organizationId: string = orgId,
): Promise<string> {
  const now = new Date();
  const courseId = randomUUID();
  await db.insert(schema.courses).values({
    id: courseId,
    organizationId,
    name: `Admission Course ${courseId.slice(0, 4)}`,
    code: `AC-${courseId.slice(0, 4)}`,
    description: "",
    createdAt: now,
    updatedAt: now,
  });
  const id = randomUUID();
  await db.insert(schema.exams).values({
    id,
    organizationId,
    title: `Admission Exam ${id.slice(0, 4)}`,
    description: "",
    courseId,
    status: "open",
    timingMode: "timed_window",
    durationMinutes: 60,
    openAt: now,
    closeAt: new Date(Date.now() + 86400000),
    passingScore: 60,
    totalScore: 100,
    questionSelectionMode: "manual",
    questionIds: [],
    questionSnapshot: [],
    controlFlags: {
      shuffleQuestions: false,
      shuffleOptions: false,
      detectTabSwitch: false,
      disableCopyPaste: false,
      requireQueue: true,
      batchSize: 10,
      batchInterval: 3,
      restrictIp: false,
      requireLockdown: false,
      showResultImmediately: true,
    },
    retakePolicy: "unlimited",
    scoreStrategy: "highest",
    maxAttempts: 3,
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

/** Thin alias kept for the schedule-authority describe blocks. */
async function seedCandidate(candidateId: string): Promise<void> {
  await seedCandidateProfile(candidateId);
}

beforeAll(async () => {
  const isolated = await getWorkerScopedTestDb();
  db = isolated.db;
  databaseUrl = isolated.databaseUrl;
  schemaName = isolated.schemaName;
  cleanup = isolated.cleanup;
  orgId = randomUUID();
  const now = new Date();
  await db.insert(schema.organizations).values({
    id: orgId,
    name: "Admission Org",
    displayName: "Admission Org",
    slug: `adm-${orgId.slice(0, 8)}`,
    createdAt: now,
    updatedAt: now,
  });
  ctx = createContext(orgId);

  const courseId = randomUUID();
  await db.insert(schema.courses).values({
    id: courseId,
    organizationId: orgId,
    name: "Admission Course",
    code: `AC-${courseId.slice(0, 4)}`,
    description: "",
    createdAt: now,
    updatedAt: now,
  });
  examId = randomUUID();
  await db.insert(schema.exams).values({
    id: examId,
    organizationId: orgId,
    title: "Admission Exam",
    description: "",
    courseId,
    status: "open",
    timingMode: "timed_window",
    durationMinutes: 60,
    openAt: now,
    closeAt: new Date(Date.now() + 86400000),
    passingScore: 60,
    totalScore: 100,
    questionSelectionMode: "manual",
    questionIds: [],
    questionSnapshot: [],
    controlFlags: {
      shuffleQuestions: false,
      shuffleOptions: false,
      detectTabSwitch: false,
      disableCopyPaste: false,
      requireQueue: true,
      batchSize: 10,
      batchInterval: 3,
      restrictIp: false,
      requireLockdown: false,
      showResultImmediately: true,
    },
    retakePolicy: "unlimited",
    scoreStrategy: "highest",
    maxAttempts: 3,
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
}, 120_000);

afterAll(async () => {
  await cleanup?.();
}, 30_000);

describe("examAdmissionRepo (real PostgreSQL)", () => {
  it("joinActive is idempotent under the partial unique index (Q4)", async () => {
    const repo = createExamAdmissionRepo(db);
    const candidateId = randomUUID();
    await seedCandidateProfile(candidateId);

    const first = await repo.joinActive(ctx, {
      organizationId: orgId,
      examId,
      candidateId,
      joinedAt: new Date(),
    });
    const retry = await repo.joinActive(ctx, {
      organizationId: orgId,
      examId,
      candidateId,
      joinedAt: new Date(),
    });
    expect(retry.id).toBe(first.id);
  });

  it("admitOnce is a write-once CAS (Q5)", async () => {
    const repo = createExamAdmissionRepo(db);
    const candidateId = randomUUID();
    await seedCandidateProfile(candidateId);
    const row = await repo.joinActive(ctx, {
      organizationId: orgId,
      examId,
      candidateId,
      joinedAt: new Date(),
    });

    const t1 = new Date();
    const admitted = await repo.admitOnce(ctx, row.id, t1);
    expect(admitted?.admittedAt).toEqual(t1);
    const again = await repo.admitOnce(ctx, row.id, new Date());
    expect(again).toBeNull();
  });

  it("consumeActive consumes exactly once and pairs the attempt id", async () => {
    const repo = createExamAdmissionRepo(db);
    const candidateId = randomUUID();
    await seedCandidateProfile(candidateId);
    const row = await repo.joinActive(ctx, {
      organizationId: orgId,
      examId,
      candidateId,
      joinedAt: new Date(),
    });
    await repo.admitOnce(ctx, row.id, new Date());

    const attemptId = await seedAttempt(candidateId);
    const consumed = await repo.consumeActive(
      ctx,
      orgId,
      examId,
      candidateId,
      new Date(),
      attemptId,
    );
    expect(consumed?.consumedAttemptId).toBe(attemptId);
    const second = await repo.consumeActive(
      ctx,
      orgId,
      examId,
      candidateId,
      new Date(),
      attemptId,
    );
    expect(second).toBeNull();
  });

  it("schedule authority uses ALL rows; consumption only shrinks active position", async () => {
    const localExamId = await createFreshExam();
    const repo = createExamAdmissionRepo(db);
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    for (const id of ids) {
      await seedCandidateProfile(id);
    }
    const t0 = new Date("2025-01-01T09:00:00.000Z");
    const a = await repo.joinActive(ctx, {
      organizationId: orgId,
      examId: localExamId,
      candidateId: ids[0]!,
      joinedAt: t0,
    });
    await repo.admitOnce(ctx, a.id, t0);
    const b = await repo.joinActive(ctx, {
      organizationId: orgId,
      examId: localExamId,
      candidateId: ids[1]!,
      joinedAt: new Date(t0.getTime() + 1000),
    });
    const c = await repo.joinActive(ctx, {
      organizationId: orgId,
      examId: localExamId,
      candidateId: ids[2]!,
      joinedAt: new Date(t0.getTime() + 2000),
    });

    // Schedule ordinal is derived from ALL memberships (active + consumed).
    expect(
      await repo.countAllAhead(ctx, orgId, localExamId, b.joinedAt, b.id),
    ).toBe(1);
    expect(
      await repo.countAllAhead(ctx, orgId, localExamId, c.joinedAt, c.id),
    ).toBe(2);
    expect(await repo.earliestJoinedAt(ctx, orgId, localExamId)).toEqual(t0);

    // Consuming the head shrinks the UI position but MUST NOT shift the
    // schedule anchor or ordinal.
    await repo.consumeActive(
      ctx,
      orgId,
      localExamId,
      ids[0]!,
      new Date(),
      await seedAttempt(ids[0]!),
    );
    expect(await repo.earliestJoinedAt(ctx, orgId, localExamId)).toEqual(t0);
    expect(
      await repo.countAllAhead(ctx, orgId, localExamId, c.joinedAt, c.id),
    ).toBe(2);
    expect(
      await repo.countActiveAhead(ctx, orgId, localExamId, c.joinedAt, c.id),
    ).toBe(1);
  });

  it("a re-join after consumption inserts a FRESH membership (retake flow)", async () => {
    const repo = createExamAdmissionRepo(db);
    const candidateId = randomUUID();
    await seedCandidateProfile(candidateId);
    const first = await repo.joinActive(ctx, {
      organizationId: orgId,
      examId,
      candidateId,
      joinedAt: new Date(),
    });
    await repo.admitOnce(ctx, first.id, new Date());
    await repo.consumeActive(
      ctx,
      orgId,
      examId,
      candidateId,
      new Date(),
      await seedAttempt(candidateId),
    );

    const second = await repo.joinActive(ctx, {
      organizationId: orgId,
      examId,
      candidateId,
      joinedAt: new Date(),
    });
    expect(second.id).not.toBe(first.id);
    expect(second.consumedAt).toBeNull();
  });
});

describe("durable schedule authority across instances", () => {
  it("T3 — restart invariance: a fresh repo instance reads the same schedule facts", async () => {
    const localExamId = await createFreshExam();
    const repo1 = createExamAdmissionRepo(db);
    const aId = randomUUID();
    const bId = randomUUID();
    await seedCandidate(aId);
    await seedCandidate(bId);

    const t0 = new Date("2025-01-01T09:00:00.000Z");
    await repo1.joinActive(ctx, {
      organizationId: orgId,
      examId: localExamId,
      candidateId: aId,
      joinedAt: t0,
    });
    const b = await repo1.joinActive(ctx, {
      organizationId: orgId,
      examId: localExamId,
      candidateId: bId,
      joinedAt: new Date(t0.getTime() + 1000),
    });

    // Simulate API restart: a brand-new repo instance against the same DB.
    const repo2 = createExamAdmissionRepo(db);
    expect(await repo2.earliestJoinedAt(ctx, orgId, localExamId)).toEqual(t0);
    expect(
      await repo2.countAllAhead(ctx, orgId, localExamId, b.joinedAt, b.id),
    ).toBe(1);
  });

  it("T4 — multi-instance invariance: two repo instances agree on release authority", async () => {
    const localExamId = await createFreshExam();
    const repoA = createExamAdmissionRepo(db);
    const repoB = createExamAdmissionRepo(db);
    const aId = randomUUID();
    const bId = randomUUID();
    await seedCandidate(aId);
    await seedCandidate(bId);

    const t0 = new Date("2025-01-01T09:00:00.000Z");
    await repoA.joinActive(ctx, {
      organizationId: orgId,
      examId: localExamId,
      candidateId: aId,
      joinedAt: t0,
    });
    const b = await repoA.joinActive(ctx, {
      organizationId: orgId,
      examId: localExamId,
      candidateId: bId,
      joinedAt: new Date(t0.getTime() + 1000),
    });

    const [anchorA, anchorB, ordinalA, ordinalB] = await Promise.all([
      repoA.earliestJoinedAt(ctx, orgId, localExamId),
      repoB.earliestJoinedAt(ctx, orgId, localExamId),
      repoA.countAllAhead(ctx, orgId, localExamId, b.joinedAt, b.id),
      repoB.countAllAhead(ctx, orgId, localExamId, b.joinedAt, b.id),
    ]);
    expect(anchorA).toEqual(anchorB);
    expect(anchorA).toEqual(t0);
    expect(ordinalA).toBe(ordinalB);
    expect(ordinalA).toBe(1);
  });

  it("C1 — concurrent duplicate joins converge on one durable membership", async () => {
    const repoA = createExamAdmissionRepo(db);
    const repoB = createExamAdmissionRepo(db);
    const candidateId = randomUUID();
    await seedCandidate(candidateId);

    const [first, second] = await Promise.all([
      repoA.joinActive(ctx, {
        organizationId: orgId,
        examId,
        candidateId,
        joinedAt: new Date(),
      }),
      repoB.joinActive(ctx, {
        organizationId: orgId,
        examId,
        candidateId,
        joinedAt: new Date(),
      }),
    ]);
    expect(first.id).toBe(second.id);
  });

  it("C2 — concurrent admitOnce converges on one admitted fact", async () => {
    const repo = createExamAdmissionRepo(db);
    const candidateId = randomUUID();
    await seedCandidate(candidateId);
    const row = await repo.joinActive(ctx, {
      organizationId: orgId,
      examId,
      candidateId,
      joinedAt: new Date(),
    });

    const t1 = new Date();
    const t2 = new Date(t1.getTime() + 1);
    const [a, b] = await Promise.all([
      repo.admitOnce(ctx, row.id, t1),
      repo.admitOnce(ctx, row.id, t2),
    ]);
    const admitted = a ?? b;
    expect(admitted).not.toBeNull();
    expect([a, b].filter((x) => x !== null)).toHaveLength(1);
  });

  it("C3 — concurrent consumeActive converges on one consumed fact", async () => {
    const repo = createExamAdmissionRepo(db);
    const candidateId = randomUUID();
    await seedCandidate(candidateId);
    const row = await repo.joinActive(ctx, {
      organizationId: orgId,
      examId,
      candidateId,
      joinedAt: new Date(),
    });
    await repo.admitOnce(ctx, row.id, new Date());

    const attemptId = await seedAttempt(candidateId);
    const [a, b] = await Promise.all([
      repo.consumeActive(
        ctx,
        orgId,
        examId,
        candidateId,
        new Date(),
        attemptId,
      ),
      repo.consumeActive(
        ctx,
        orgId,
        examId,
        candidateId,
        new Date(),
        attemptId,
      ),
    ]);
    expect([a, b].filter((x) => x !== null)).toHaveLength(1);
  });

  it("C4 — consumption of a predecessor does not change another candidate's schedule ordinal", async () => {
    const localExamId = await createFreshExam();
    const repo = createExamAdmissionRepo(db);
    const aId = randomUUID();
    const bId = randomUUID();
    await seedCandidate(aId);
    await seedCandidate(bId);

    const t0 = new Date("2025-01-01T09:00:00.000Z");
    const a = await repo.joinActive(ctx, {
      organizationId: orgId,
      examId: localExamId,
      candidateId: aId,
      joinedAt: t0,
    });
    const b = await repo.joinActive(ctx, {
      organizationId: orgId,
      examId: localExamId,
      candidateId: bId,
      joinedAt: new Date(t0.getTime() + 1000),
    });
    await repo.admitOnce(ctx, a.id, new Date());
    await repo.admitOnce(ctx, b.id, new Date());

    const ordinalBefore = await repo.countAllAhead(
      ctx,
      orgId,
      localExamId,
      b.joinedAt,
      b.id,
    );
    await repo.consumeActive(
      ctx,
      orgId,
      localExamId,
      aId,
      new Date(),
      await seedAttempt(aId),
    );
    const ordinalAfter = await repo.countAllAhead(
      ctx,
      orgId,
      localExamId,
      b.joinedAt,
      b.id,
    );
    expect(ordinalBefore).toBe(1);
    expect(ordinalAfter).toBe(1);
  });
});

describe("cancelActiveForCandidateExam (ADR-030 D3 主动撤销 S2 terminal state)", () => {
  it("cancels the unconsumed membership once; S1, S3 and repeats are no-ops", async () => {
    const repo = createExamAdmissionRepo(db);
    const candidateId = randomUUID();
    await seedCandidateProfile(candidateId);

    // S1: no membership row exists — nothing to terminate.
    expect(
      await repo.cancelActiveForCandidateExam(
        ctx,
        orgId,
        examId,
        candidateId,
        new Date(),
      ),
    ).toBeNull();

    const row = await repo.joinActive(ctx, {
      organizationId: orgId,
      examId,
      candidateId,
      joinedAt: new Date(),
    });
    const admitted = await repo.admitOnce(ctx, row.id, new Date());

    const canceledAt = new Date();
    const canceled = await repo.cancelActiveForCandidateExam(
      ctx,
      orgId,
      examId,
      candidateId,
      canceledAt,
    );
    expect(canceled?.id).toBe(row.id);
    expect(canceled?.canceledAt).toEqual(canceledAt);
    expect(canceled?.consumedAt).toBeNull();
    expect(canceled?.consumedAttemptId).toBeNull();

    // The live row is gone (it no longer occupies the v0.0.17-compatible
    // one-non-consumed-membership slot) and the SAME id is retained in the
    // archive, which is the history the revoke audit points at.
    expect(
      await db
        .select()
        .from(schema.examAdmissions)
        .where(eq(schema.examAdmissions.id, row.id)),
    ).toHaveLength(0);
    const archived = await db
      .select()
      .from(schema.examAdmissionTerminations)
      .where(eq(schema.examAdmissionTerminations.id, row.id));
    expect(archived).toHaveLength(1);
    expect(archived[0]).toMatchObject({
      organizationId: orgId,
      examId,
      candidateId,
      joinedAt: row.joinedAt,
      admittedAt: admitted?.admittedAt,
      canceledAt,
    });

    // Write-once CAS: a repeat cancel leaves the terminal fact untouched.
    expect(
      await repo.cancelActiveForCandidateExam(
        ctx,
        orgId,
        examId,
        candidateId,
        new Date(),
      ),
    ).toBeNull();

    // S3: a consumed membership is never terminated by a cancel.
    const otherId = randomUUID();
    await seedCandidateProfile(otherId);
    const other = await repo.joinActive(ctx, {
      organizationId: orgId,
      examId,
      candidateId: otherId,
      joinedAt: new Date(),
    });
    await repo.admitOnce(ctx, other.id, new Date());
    await repo.consumeActive(
      ctx,
      orgId,
      examId,
      otherId,
      new Date(),
      await seedAttempt(otherId),
    );
    expect(
      await repo.cancelActiveForCandidateExam(
        ctx,
        orgId,
        examId,
        otherId,
        new Date(),
      ),
    ).toBeNull();
  });

  it("a canceled row is not active, not admittable, and not consumable", async () => {
    const repo = createExamAdmissionRepo(db);
    const candidateId = randomUUID();
    await seedCandidateProfile(candidateId);
    const row = await repo.joinActive(ctx, {
      organizationId: orgId,
      examId,
      candidateId,
      joinedAt: new Date(),
    });
    await repo.cancelActiveForCandidateExam(
      ctx,
      orgId,
      examId,
      candidateId,
      new Date(),
    );

    expect(await repo.findActive(ctx, orgId, examId, candidateId)).toBeNull();
    expect(await repo.admitOnce(ctx, row.id, new Date())).toBeNull();
    expect(
      await repo.consumeActive(
        ctx,
        orgId,
        examId,
        candidateId,
        new Date(),
        randomUUID(),
      ),
    ).toBeNull();
  });

  it("a re-join after cancel inserts a FRESH membership (the terminal row does not block)", async () => {
    const repo = createExamAdmissionRepo(db);
    const candidateId = randomUUID();
    await seedCandidateProfile(candidateId);
    const first = await repo.joinActive(ctx, {
      organizationId: orgId,
      examId,
      candidateId,
      joinedAt: new Date(),
    });
    await repo.cancelActiveForCandidateExam(
      ctx,
      orgId,
      examId,
      candidateId,
      new Date(),
    );

    const fresh = await repo.joinActive(ctx, {
      organizationId: orgId,
      examId,
      candidateId,
      joinedAt: new Date(),
    });
    expect(fresh.id).not.toBe(first.id);
    expect(fresh.canceledAt).toBeNull();
    // The fresh membership is fully live: admittable and consumable.
    const admittedFresh = await repo.admitOnce(ctx, fresh.id, new Date());
    expect(admittedFresh?.admittedAt).not.toBeNull();
    const attemptId = await seedAttempt(candidateId);
    const consumed = await repo.consumeActive(
      ctx,
      orgId,
      examId,
      candidateId,
      new Date(),
      attemptId,
    );
    expect(consumed?.id).toBe(fresh.id);
    expect(consumed?.consumedAttemptId).toBe(attemptId);
  });

  it("canceled rows leave the schedule; consumed rows keep it (ordinal/position)", async () => {
    const localExamId = await createFreshExam();
    const repo = createExamAdmissionRepo(db);
    const aId = randomUUID();
    const bId = randomUUID();
    await seedCandidate(aId);
    await seedCandidate(bId);

    const t0 = new Date("2025-01-01T09:00:00.000Z");
    const a = await repo.joinActive(ctx, {
      organizationId: orgId,
      examId: localExamId,
      candidateId: aId,
      joinedAt: t0,
    });
    const b = await repo.joinActive(ctx, {
      organizationId: orgId,
      examId: localExamId,
      candidateId: bId,
      joinedAt: new Date(t0.getTime() + 1000),
    });
    await repo.admitOnce(ctx, a.id, new Date());
    await repo.admitOnce(ctx, b.id, new Date());
    expect(
      await repo.countAllAhead(ctx, orgId, localExamId, b.joinedAt, b.id),
    ).toBe(1);

    // A's membership is terminated: A stops holding a batch slot.
    await repo.cancelActiveForCandidateExam(
      ctx,
      orgId,
      localExamId,
      aId,
      new Date(),
    );
    expect(
      await repo.countAllAhead(ctx, orgId, localExamId, b.joinedAt, b.id),
    ).toBe(0);
    expect(
      await repo.countActiveAhead(ctx, orgId, localExamId, b.joinedAt, b.id),
    ).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Operator listing (#645 P2): the live table + the archive are ONE statement
// ---------------------------------------------------------------------------

interface ParkedReadGate {
  parked: Promise<void>;
  release: Promise<void>;
  signalParked: () => void;
  signalRelease: () => void;
}

function createParkedReadGate(): ParkedReadGate {
  let signalParked!: () => void;
  let signalRelease!: () => void;
  const parked = new Promise<void>((resolve) => {
    signalParked = resolve;
  });
  const release = new Promise<void>((resolve) => {
    signalRelease = resolve;
  });
  return { parked, release, signalParked, signalRelease };
}

function isArchiveOnlyRead(query: string): boolean {
  return (
    query.includes('"exam_admission_terminations"') &&
    !query.includes('"exam_admissions"')
  );
}

interface ListProbe {
  db: Database;
  statements: string[];
  /** Resolves once the first non-parked statement has settled. */
  firstStatementSettled: () => Promise<void>;
  close: () => Promise<void>;
}

/**
 * Independent single-session connection to the same database with the drizzle
 * query log captured. When `gate` is supplied, a statement that reads ONLY the
 * archive table is parked at the driver boundary until the test releases it.
 * That schedules the exact cancel/read interleaving the two-read shape is
 * vulnerable to, without sleeps or retries: the parked statement is the old
 * implementation's archive read, while the fixed single-statement query reads
 * both tables and never matches the park predicate.
 */
async function openListProbe(gate?: ParkedReadGate): Promise<ListProbe> {
  const conn = await createPostgresDatabase(databaseUrl, schemaName);
  const statements: string[] = [];
  let firstSeen = false;
  let signalFirstSettled!: () => void;
  const firstSettled = new Promise<void>((resolve) => {
    signalFirstSettled = resolve;
  });

  let client = conn.sql;
  if (gate) {
    const base = conn.sql;
    client = new Proxy(base, {
      get(target, property, receiver) {
        if (property !== "unsafe") {
          const value = Reflect.get(target, property, receiver) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        }
        return (query: string, params?: unknown) => {
          if (isArchiveOnlyRead(query)) {
            gate.signalParked();
            // Defer the statement itself; the returned thenable keeps the
            // driver's `.values()` shape drizzle uses for field selections.
            const pending = gate.release.then(() =>
              target.unsafe(query as never, params as never),
            );
            return Object.assign(pending, {
              values: () =>
                gate.release.then(() =>
                  target.unsafe(query as never, params as never).values(),
                ),
            });
          }
          const result = target.unsafe(query as never, params as never);
          if (!firstSeen) {
            firstSeen = true;
            void Promise.resolve(result).then(
              () => signalFirstSettled(),
              () => signalFirstSettled(),
            );
          }
          return result;
        };
      },
    }) as postgres.Sql;
  }

  return {
    db: drizzle(client, {
      schema,
      logger: { logQuery: (query) => statements.push(query) },
    }) as Database,
    statements,
    firstStatementSettled: () => firstSettled,
    close: async () => {
      await conn.sql.end();
    },
  };
}

describe("listByExam (operator listing snapshot semantics)", () => {
  it("reads live and archived memberships in ONE statement", async () => {
    const localExamId = await createFreshExam();
    const candidateId = randomUUID();
    await seedCandidateProfile(candidateId);
    const joined = await createExamAdmissionRepo(db).joinActive(ctx, {
      organizationId: orgId,
      examId: localExamId,
      candidateId,
      joinedAt: new Date(),
    });

    const probe = await openListProbe();
    try {
      const rows = await createExamAdmissionRepo(probe.db).listByExam(
        ctx,
        orgId,
        localExamId,
      );
      expect(rows.map((row) => row.id)).toEqual([joined.id]);
      // One statement == one READ COMMITTED snapshot. A second statement would
      // be free to observe the cancel commit between the two reads.
      expect(probe.statements).toHaveLength(1);
      expect(probe.statements[0]).toMatch(/union all/i);
      expect(probe.statements[0]).toContain('"exam_admissions"');
      expect(probe.statements[0]).toContain('"exam_admission_terminations"');
    } finally {
      await probe.close();
    }
  });

  it("returns the admission id exactly once across a cancel/read interleaving", async () => {
    const localExamId = await createFreshExam();
    const candidateId = randomUUID();
    await seedCandidateProfile(candidateId);
    const t0 = new Date("2025-04-01T09:00:00.000Z");
    const repo = createExamAdmissionRepo(db);
    const joined = await repo.joinActive(ctx, {
      organizationId: orgId,
      examId: localExamId,
      candidateId,
      joinedAt: t0,
    });

    const gate = createParkedReadGate();
    const probe = await openListProbe(gate);
    const cancelConn = await createPostgresDatabase(databaseUrl, schemaName);
    try {
      const cancelRepo = createExamAdmissionRepo(cancelConn.db);
      const listRepo = createExamAdmissionRepo(probe.db);
      const listPromise = listRepo.listByExam(ctx, orgId, localExamId);

      // Fixed shape: the single statement settles on the pre-cancel snapshot.
      // Two-read shape: the live read settles, the archive read parks.
      const first = await Promise.race([
        listPromise.then((rows) => ({ kind: "settled" as const, rows })),
        gate.parked.then(() => ({ kind: "parked" as const })),
      ]);

      if (first.kind === "parked") {
        // The live read is the first non-parked statement; prove it settled
        // BEFORE the cancel commits, so the archive read must see the row
        // move and the two reads disagree.
        await probe.firstStatementSettled();
        await cancelRepo.cancelActiveForCandidateExam(
          ctx,
          orgId,
          localExamId,
          candidateId,
          new Date(),
        );
        gate.signalRelease();
      } else {
        await cancelRepo.cancelActiveForCandidateExam(
          ctx,
          orgId,
          localExamId,
          candidateId,
          new Date(),
        );
      }

      const rows = first.kind === "settled" ? first.rows : await listPromise;
      // The cancel may land before or after the read, but the id appears
      // exactly once and in one state.
      expect(rows).toHaveLength(1);
      expect(new Set(rows.map((row) => row.id)).size).toBe(rows.length);
      expect(rows[0]!.id).toBe(joined.id);
      expect(rows[0]!.canceledAt).toBeNull();

      const afterCancel = await listRepo.listByExam(ctx, orgId, localExamId);
      expect(afterCancel).toHaveLength(1);
      expect(afterCancel[0]!.id).toBe(joined.id);
      expect(afterCancel[0]!.canceledAt).not.toBeNull();
      expect(afterCancel[0]!.consumedAt).toBeNull();

      // Re-queue: the terminated id stays as history, the fresh id is the
      // current queue row; both are listed exactly once, in join order.
      const fresh = await repo.joinActive(ctx, {
        organizationId: orgId,
        examId: localExamId,
        candidateId,
        joinedAt: new Date(t0.getTime() + 1000),
      });
      const afterRejoin = await listRepo.listByExam(ctx, orgId, localExamId);
      expect(afterRejoin.map((row) => row.id)).toEqual([joined.id, fresh.id]);
      expect(afterRejoin[0]!.canceledAt).not.toBeNull();
      expect(afterRejoin[0]!.consumedAt).toBeNull();
      expect(afterRejoin[1]!.canceledAt).toBeNull();
      expect(afterRejoin[1]!.consumedAt).toBeNull();
    } finally {
      gate.signalRelease();
      await cancelConn.sql.end();
      await probe.close();
    }
  });

  it("scopes live and archived rows to the requested organization and exam", async () => {
    const localExamId = await createFreshExam();
    const siblingExamId = await createFreshExam();
    const foreignOrgId = randomUUID();
    const now = new Date();
    await db.insert(schema.organizations).values({
      id: foreignOrgId,
      name: "Foreign Admission Org",
      displayName: "Foreign Admission Org",
      slug: `foreign-${foreignOrgId.slice(0, 8)}`,
      createdAt: now,
      updatedAt: now,
    });
    const foreignExamId = await createFreshExam(foreignOrgId);

    const repo = createExamAdmissionRepo(db);
    const localCanceled = randomUUID();
    const localLive = randomUUID();
    const siblingCandidate = randomUUID();
    const foreignCandidate = randomUUID();
    await seedCandidateProfile(localCanceled);
    await seedCandidateProfile(localLive);
    await seedCandidateProfile(siblingCandidate);
    await seedCandidateProfile(foreignCandidate, foreignOrgId);

    const t0 = new Date("2025-05-01T09:00:00.000Z");
    const canceled = await repo.joinActive(ctx, {
      organizationId: orgId,
      examId: localExamId,
      candidateId: localCanceled,
      joinedAt: t0,
    });
    const live = await repo.joinActive(ctx, {
      organizationId: orgId,
      examId: localExamId,
      candidateId: localLive,
      joinedAt: new Date(t0.getTime() + 1000),
    });
    const sibling = await repo.joinActive(ctx, {
      organizationId: orgId,
      examId: siblingExamId,
      candidateId: siblingCandidate,
      joinedAt: t0,
    });
    const foreign = await repo.joinActive(ctx, {
      organizationId: foreignOrgId,
      examId: foreignExamId,
      candidateId: foreignCandidate,
      joinedAt: t0,
    });
    await repo.cancelActiveForCandidateExam(
      ctx,
      orgId,
      localExamId,
      localCanceled,
      new Date(),
    );
    await repo.cancelActiveForCandidateExam(
      ctx,
      foreignOrgId,
      foreignExamId,
      foreignCandidate,
      new Date(),
    );

    const localRows = await repo.listByExam(ctx, orgId, localExamId);
    expect(localRows.map((row) => row.id)).toEqual([canceled.id, live.id]);
    expect(localRows[0]!.canceledAt).not.toBeNull();
    expect(localRows[1]!.canceledAt).toBeNull();
    expect(localRows.some((row) => row.id === sibling.id)).toBe(false);
    expect(localRows.some((row) => row.id === foreign.id)).toBe(false);

    const foreignRows = await repo.listByExam(ctx, foreignOrgId, foreignExamId);
    expect(foreignRows.map((row) => row.id)).toEqual([foreign.id]);
    expect(foreignRows[0]!.canceledAt).not.toBeNull();
  });
});
