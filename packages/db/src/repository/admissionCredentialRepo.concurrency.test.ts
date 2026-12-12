import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { getWorkerScopedTestDb } from "../testDb.js";
import { createDatabase } from "../database.js";
import { schema } from "../schema/pg.js";
import { executeInTransaction, type Database } from "../types.js";
import { createAdmissionCredentialRepo } from "./admissionCredentialRepo.js";

/**
 * ADR-030 D3 / Q2-a (#645) — credential issue idempotency under the REAL
 * REPEATABLE READ transaction the API uses.
 *
 * The `(organization_id, operation_id)` unique index owns idempotency: two
 * concurrent commands with the same operation identity must converge on ONE
 * credential row. A raw REPEATABLE READ transaction raises 40001 for BOTH
 * `ON CONFLICT DO NOTHING` and `DO UPDATE` when the winner commits after the
 * loser's snapshot; the production `executeInTransaction` retry is what makes
 * the operation converge. The single-statement upsert removes the old
 * follow-up SELECT, whose snapshot could miss the winner and surface a
 * non-retryable internal error.
 *
 * The required contract: both callers succeed with the SAME credential id and
 * exactly one reports `newlyIssued: true`.
 */

let db: Database;
let cleanup: (() => Promise<void>) | undefined;
let connectionA: Awaited<ReturnType<typeof createDatabase>>;
let connectionB: Awaited<ReturnType<typeof createDatabase>>;
let orgId: string;
let examId: string;
let rosterEntryId: string;
let issuedBy: string;
let input: Parameters<
  ReturnType<typeof createAdmissionCredentialRepo>["issue"]
>[1];

/**
 * Bounded predicate: resolves only once the given backend is actually
 * waiting on a lock. The fixture connection (`db`) is independent of both
 * contender pools, so the observation never competes with them. A miss
 * fails loudly instead of letting the schedule degrade into "A committed
 * before B started".
 */
async function waitForBackendBlocked(
  pid: number,
  timeoutMs = 8_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const rows = (await db.execute(
      sql`select wait_event_type from pg_stat_activity where pid = ${pid}`,
    )) as unknown as Array<{ wait_event_type: string | null }>;
    if (rows[0]?.wait_event_type === "Lock") return;
    if (Date.now() > deadline) {
      throw new Error(`backend ${pid} never blocked on the credential row`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

beforeAll(async () => {
  const isolated = await getWorkerScopedTestDb();
  db = isolated.db;
  cleanup = isolated.cleanup;
  // Two independent connections to the SAME database: the concurrency test
  // needs two live transactions, and the fixture's pool is max:1.
  connectionA = await createDatabase(isolated.databaseUrl, isolated.schemaName);
  connectionB = await createDatabase(isolated.databaseUrl, isolated.schemaName);

  const now = new Date();
  orgId = randomUUID();
  await db.insert(schema.organizations).values({
    id: orgId,
    name: "Credential Concurrency Org",
    displayName: "Credential Concurrency Org",
    slug: `cred-race-${orgId.slice(0, 8)}`,
    createdAt: now,
    updatedAt: now,
  });

  issuedBy = randomUUID();
  await db.insert(schema.users).values({
    id: issuedBy,
    organizationId: orgId,
    username: `cred-race-${issuedBy.slice(0, 8)}`,
    passwordHash: "x",
    name: "Issuer",
    role: "Admin",
    isActive: true,
    createdAt: now,
    updatedAt: now,
  });

  const courseId = randomUUID();
  await db.insert(schema.courses).values({
    id: courseId,
    organizationId: orgId,
    name: "Credential Concurrency Course",
    code: `CC-${courseId.slice(0, 4)}`,
    description: "",
    createdAt: now,
    updatedAt: now,
  });

  examId = randomUUID();
  await db.insert(schema.exams).values({
    id: examId,
    organizationId: orgId,
    title: "Credential Concurrency Exam",
    description: "",
    courseId,
    status: "published",
    timingMode: "timed_window",
    durationMinutes: 60,
    openAt: now,
    closeAt: new Date(now.getTime() + 86_400_000),
    passingScore: 0,
    totalScore: 100,
    questionSelectionMode: "manual",
    questionIds: [],
    questionSnapshot: [],
    controlFlags: {
      requireQueue: false,
      requireRosterAdmission: true,
      requireSingleActiveDevice: false,
    },
    retakePolicy: "unlimited",
    scoreStrategy: "highest",
    maxAttempts: 1,
    resultPublicationMode: "immediate",
    createdAt: now,
    updatedAt: now,
  } as never);

  rosterEntryId = randomUUID();
  await db.insert(schema.examRosterEntries).values({
    id: rosterEntryId,
    organizationId: orgId,
    examId,
    registrationKey: `cred-race-${rosterEntryId.slice(0, 8)}`,
    snapshot: { name: "并发考生" },
    status: "registered",
    createdAt: now,
    updatedAt: now,
  });

  input = {
    examId,
    rosterEntryId,
    tokenDigest: randomUUID().replace(/-/g, "").repeat(2).slice(0, 64),
    issuedAt: now,
    expiresAt: new Date(now.getTime() + 3_600_000),
    issuedBy,
    operationId: `op-${randomUUID()}`,
  };
}, 120_000);

afterAll(async () => {
  await connectionA.sql.end();
  await connectionB.sql.end();
  await cleanup?.();
}, 30_000);

describe("admissionCredentialRepo.issue idempotency under REPEATABLE READ", () => {
  it("two concurrent same-operation issues converge on one credential", async () => {
    let markInserted!: () => void;
    const inserted = new Promise<void>((resolve) => {
      markInserted = resolve;
    });
    let releaseFirst!: () => void;
    const firstMayCommit = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    // A: insert the credential but hold the transaction open.
    const firstIssue = executeInTransaction(connectionA.db, async (tx) => {
      const issued = await createAdmissionCredentialRepo(tx).issue(
        { organizationId: orgId },
        input,
      );
      markInserted();
      await firstMayCommit;
      return issued;
    });
    await inserted;

    // B: take the REPEATABLE READ snapshot BEFORE A commits (the first
    // statement is the snapshot), then issue with the same operation id.
    let markSnapshot!: () => void;
    const snapshotTaken = new Promise<void>((resolve) => {
      markSnapshot = resolve;
    });
    let releaseSecond!: () => void;
    const secondMayIssue = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    let snapshotFlagged = false;
    const secondIssue = executeInTransaction(connectionB.db, async (tx) => {
      if (!snapshotFlagged) {
        snapshotFlagged = true;
        await tx.execute(sql`select 1`);
        markSnapshot();
        await secondMayIssue;
      }
      return createAdmissionCredentialRepo(tx).issue(
        { organizationId: orgId },
        input,
      );
    });
    await snapshotTaken;

    releaseFirst();
    const first = await firstIssue;
    releaseSecond();
    const second = await secondIssue;

    expect(first.row.id).toBe(second.row.id);
    expect([first.newlyIssued, second.newlyIssued].sort()).toEqual([
      false,
      true,
    ]);
  }, 20_000);
});

/**
 * ADR-031 D2.2 / D2.5 / SI6 (#645, migration 0055) — the credential row also
 * carries provisional tickets. The admission mode is DERIVED from
 * `roster_entry_id IS NULL`; it is never stored as a second discriminator.
 * Revocation is available only while unconsumed (`consumed_at IS NULL`), and
 * the enable-clearance query reports still-redeemable provisional tickets.
 */
describe("admissionCredentialRepo provisional ticket storage", () => {
  const repo = () => createAdmissionCredentialRepo(db);
  const digest = () => randomUUID().replace(/-/g, "").repeat(2).slice(0, 64);

  async function createExam(): Promise<string> {
    const now = new Date();
    const courseId = randomUUID();
    await db.insert(schema.courses).values({
      id: courseId,
      organizationId: orgId,
      name: "Credential Slice Course",
      code: `CS-${courseId.slice(0, 4)}`,
      description: "",
      createdAt: now,
      updatedAt: now,
    });
    const id = randomUUID();
    await db.insert(schema.exams).values({
      id,
      organizationId: orgId,
      title: "Credential Slice Exam",
      description: "",
      courseId,
      status: "published",
      timingMode: "timed_window",
      durationMinutes: 60,
      openAt: now,
      closeAt: new Date(now.getTime() + 86_400_000),
      passingScore: 0,
      totalScore: 100,
      questionSelectionMode: "manual",
      questionIds: [],
      questionSnapshot: [],
      controlFlags: {
        requireQueue: false,
        requireRosterAdmission: false,
        requireSingleActiveDevice: false,
      },
      retakePolicy: "unlimited",
      scoreStrategy: "highest",
      maxAttempts: 1,
      resultPublicationMode: "immediate",
      createdAt: now,
      updatedAt: now,
    } as never);
    return id;
  }

  async function issue(input: {
    examId: string;
    rosterEntryId: string | null;
    issuedAt?: Date;
    expiresAt?: Date;
  }) {
    const issuedAt = input.issuedAt ?? new Date();
    return repo().issue(
      { organizationId: orgId },
      {
        examId: input.examId,
        rosterEntryId: input.rosterEntryId,
        tokenDigest: digest(),
        issuedAt,
        expiresAt: input.expiresAt ?? new Date(issuedAt.getTime() + 3_600_000),
        issuedBy,
        operationId: `prov-${randomUUID()}`,
      },
    );
  }

  it("issues an unrostered ticket and derives kind from roster_entry_id", async () => {
    const targetExamId = await createExam();
    const provisional = await issue({
      examId: targetExamId,
      rosterEntryId: null,
    });
    expect(provisional.row.rosterEntryId).toBeNull();
    expect(provisional.row.kind).toBe("provisional");

    const roster = await issue({
      examId: targetExamId,
      rosterEntryId,
    });
    expect(roster.row.rosterEntryId).toBe(rosterEntryId);
    expect(roster.row.kind).toBe("roster");
  });

  it("revoke requires consumed_at IS NULL: a consumed ticket is never marked revoked", async () => {
    const targetExamId = await createExam();
    // Roster-shaped on purpose: the predicate change is a command-level
    // contract independent of the nullable-column migration.
    const issued = await issue({
      examId: targetExamId,
      rosterEntryId,
    });

    const consumed = await repo().consumeByTokenDigest(
      { organizationId: orgId },
      { tokenDigest: issued.row.tokenDigest, now: new Date() },
    );
    expect(consumed).not.toBeNull();

    const revoked = await repo().revokeById(
      { organizationId: orgId },
      issued.row.id,
      new Date(),
    );
    expect(revoked).toBeNull();

    const rows = await db
      .select()
      .from(schema.admissionCredentials)
      .where(sql`id = ${issued.row.id}`);
    expect(rows[0]?.consumedAt).not.toBeNull();
    expect(rows[0]?.revokedAt).toBeNull();
  });

  it("hasRedeemableUnrosteredByExam counts only unrostered, unconsumed, unrevoked, unexpired tickets", async () => {
    const redeemableExam = await createExam();
    await issue({
      examId: redeemableExam,
      rosterEntryId: null,
    });

    const rosterExam = await createExam();
    await issue({ examId: rosterExam, rosterEntryId });

    const consumedExam = await createExam();
    const consumed = await issue({
      examId: consumedExam,
      rosterEntryId: null,
    });
    await repo().consumeByTokenDigest(
      { organizationId: orgId },
      { tokenDigest: consumed.row.tokenDigest, now: new Date() },
    );

    const revokedExam = await createExam();
    const revoked = await issue({
      examId: revokedExam,
      rosterEntryId: null,
    });
    await repo().revokeById(
      { organizationId: orgId },
      revoked.row.id,
      new Date(),
    );

    const expiredExam = await createExam();
    const now = new Date();
    await issue({
      examId: expiredExam,
      rosterEntryId: null,
      issuedAt: new Date(now.getTime() - 7_200_000),
      expiresAt: new Date(now.getTime() - 3_600_000),
    });

    const at = new Date();
    await expect(
      repo().hasRedeemableUnrosteredByExam(
        { organizationId: orgId },
        redeemableExam,
        at,
      ),
    ).resolves.toBe(true);
    await expect(
      repo().hasRedeemableUnrosteredByExam(
        { organizationId: orgId },
        rosterExam,
        at,
      ),
    ).resolves.toBe(false);
    await expect(
      repo().hasRedeemableUnrosteredByExam(
        { organizationId: orgId },
        consumedExam,
        at,
      ),
    ).resolves.toBe(false);
    await expect(
      repo().hasRedeemableUnrosteredByExam(
        { organizationId: orgId },
        revokedExam,
        at,
      ),
    ).resolves.toBe(false);
    await expect(
      repo().hasRedeemableUnrosteredByExam(
        { organizationId: orgId },
        expiredExam,
        at,
      ),
    ).resolves.toBe(false);
  });

  it(
    "two concurrent revokes: exactly one wins and the loser never overwrites",
    { timeout: 20_000 },
    async () => {
      const targetExamId = await createExam();
      const issued = await issue({ examId: targetExamId, rosterEntryId });

      let markLockedA!: () => void;
      const lockedInA = new Promise<void>((resolve) => {
        markLockedA = resolve;
      });
      let releaseA!: () => void;
      const aMayCommit = new Promise<void>((resolve) => {
        releaseA = resolve;
      });
      let markStartedB!: (pid: number) => void;
      const startedB = new Promise<number>((resolve) => {
        markStartedB = resolve;
      });

      // A takes the credential row lock first and holds it open. Only then
      // does B start, so B's revoke is guaranteed to overlap A's uncommitted
      // lock rather than merely racing its commit.
      const revokeA = executeInTransaction(connectionA.db, async (tx) => {
        await tx.execute(
          sql`select id from admission_credentials where id = ${issued.row.id} for update`,
        );
        markLockedA();
        await aMayCommit;
        return createAdmissionCredentialRepo(tx).revokeById(
          { organizationId: orgId },
          issued.row.id,
          new Date(),
        );
      });
      await lockedInA;
      const revokeB = executeInTransaction(connectionB.db, async (tx) => {
        const pidRows = (await tx.execute(
          sql`select pg_backend_pid()::int as pid`,
        )) as unknown as Array<{ pid: number }>;
        markStartedB(pidRows[0]!.pid);
        return createAdmissionCredentialRepo(tx).revokeById(
          { organizationId: orgId },
          issued.row.id,
          new Date(),
        );
      });
      try {
        const bPid = await startedB;
        await waitForBackendBlocked(bPid);
      } finally {
        releaseA();
      }

      const [first, second] = await Promise.all([revokeA, revokeB]);
      expect([first, second].filter((row) => row !== null)).toHaveLength(1);
      expect(first).not.toBeNull();
      expect(second).toBeNull();

      const rows = await db
        .select()
        .from(schema.admissionCredentials)
        .where(sql`id = ${issued.row.id}`);
      expect(rows[0]?.consumedAt).toBeNull();
      expect(rows[0]?.revokedAt).not.toBeNull();
    },
  );
});
