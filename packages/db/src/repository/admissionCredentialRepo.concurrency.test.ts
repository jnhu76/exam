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
