import { randomUUID } from "node:crypto";
import type { RequestContext } from "@exam/domain";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createDatabase } from "../database.js";
import { schema } from "../schema/pg.js";
import { getWorkerScopedTestDb } from "../testDb.js";
import { executeInTransaction, type Database } from "../types.js";
import { createCandidateRepo } from "./candidateRepo.js";

/**
 * ADR-031 D2.1 / D2.5 / D2.7 (#645, migration 0055) — the positive
 * account-less candidate profile and the display/lock primitives Mode C
 * needs.
 *
 * A provisional profile is a REAL candidate profile (`user_id = NULL`,
 * `source = 'provisional'`, `fields = {}`), never a NULL candidateId and
 * never a second identity table. The display identity is the single
 * projection input: account name first, then the frozen roster snapshot (only
 * when unambiguous), otherwise `null` so callers render the source-specific
 * placeholder.
 */

function createContext(orgId: string): RequestContext {
  return {
    actorId: randomUUID(),
    organizationId: orgId,
    role: "Admin",
    permissions: [],
    sessionId: randomUUID(),
    targetOrganizationId: orgId,
  };
}

function pgCode(err: unknown): string | undefined {
  let current: unknown = err;
  while (current && typeof current === "object") {
    const code = (current as { code?: string }).code;
    if (code) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

let db: Database;
let cleanup: (() => Promise<void>) | undefined;
let databaseUrl: string;
let schemaName: string | undefined;
let orgId: string;
let ctx: RequestContext;

const repo = () => createCandidateRepo(db);

async function createUser(name: string): Promise<string> {
  const id = randomUUID();
  const now = new Date();
  await db.insert(schema.users).values({
    id,
    organizationId: orgId,
    username: `cpp-${id.slice(0, 8)}`,
    passwordHash: "x",
    name,
    role: "Candidate",
    isActive: true,
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

async function createExam(): Promise<string> {
  const now = new Date();
  const courseId = randomUUID();
  await db.insert(schema.courses).values({
    id: courseId,
    organizationId: orgId,
    name: "Profile Slice Course",
    code: `PS-${courseId.slice(0, 4)}`,
    description: "",
    createdAt: now,
    updatedAt: now,
  });
  const id = randomUUID();
  await db.insert(schema.exams).values({
    id,
    organizationId: orgId,
    title: "Profile Slice Exam",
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

async function insertProfile(
  source: "account" | "roster" | "provisional" | "federated",
  userId: string | null = null,
): Promise<string> {
  const id = randomUUID();
  const now = new Date();
  await db.insert(schema.candidateProfiles).values({
    id,
    organizationId: orgId,
    userId,
    fields: {},
    source: source as never,
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

async function createRosterEntry(
  examId: string,
  candidateProfileId: string,
  snapshotName: string,
): Promise<string> {
  const id = randomUUID();
  const now = new Date();
  await db.insert(schema.examRosterEntries).values({
    id,
    organizationId: orgId,
    examId,
    registrationKey: `ps-${id.slice(0, 8)}`,
    snapshot: { name: snapshotName },
    status: "claimed",
    candidateProfileId,
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

beforeAll(async () => {
  const isolated = await getWorkerScopedTestDb();
  db = isolated.db;
  cleanup = isolated.cleanup;
  databaseUrl = isolated.databaseUrl;
  schemaName = isolated.schemaName;

  const now = new Date();
  orgId = randomUUID();
  await db.insert(schema.organizations).values({
    id: orgId,
    name: "Profile Slice Org",
    displayName: "Profile Slice Org",
    slug: `ps-${orgId.slice(0, 8)}`,
    createdAt: now,
    updatedAt: now,
  });
  ctx = createContext(orgId);
}, 120_000);

afterAll(async () => {
  await cleanup?.();
}, 30_000);

describe("candidateRepo provisional profile (0055)", () => {
  it("creates a positive account-less provisional profile", async () => {
    const profile = await repo().createUnboundProfile(ctx, {
      source: "provisional",
      now: new Date(),
    });

    expect(profile).toMatchObject({
      organizationId: orgId,
      userId: null,
      fields: {},
      source: "provisional",
    });
    const rows = await db
      .select()
      .from(schema.candidateProfiles)
      .where(eq(schema.candidateProfiles.id, profile.id));
    expect(rows[0]).toMatchObject({
      userId: null,
      source: "provisional",
      fields: {},
    });
  });

  it("findByIdForUpdate returns the profile under a real row lock and is tenant-scoped", async () => {
    const profile = await repo().createUnboundProfile(ctx, {
      source: "provisional",
      now: new Date(),
    });

    const locked = await repo().findByIdForUpdate(ctx, profile.id);
    expect(locked?.id).toBe(profile.id);
    expect(locked?.source).toBe("provisional");
    expect(
      await repo().findByIdForUpdate(createContext(randomUUID()), profile.id),
    ).toBeNull();

    const bindingUser = await createUser("Binding target");
    const connectionA = await createDatabase(databaseUrl, schemaName);
    const connectionB = await createDatabase(databaseUrl, schemaName);
    try {
      let releaseA!: () => void;
      const holdA = new Promise<void>((resolve) => {
        releaseA = resolve;
      });
      let lockedSignal!: () => void;
      const lockTaken = new Promise<void>((resolve) => {
        lockedSignal = resolve;
      });

      const holder = executeInTransaction(
        connectionA.db,
        async (tx) => {
          const row = await createCandidateRepo(tx).findByIdForUpdate(
            ctx,
            profile.id,
          );
          lockedSignal();
          await holdA;
          return row;
        },
        { lockTimeoutMs: 10_000 },
      );
      await lockTaken;

      const blocked = await executeInTransaction(
        connectionB.db,
        async (tx) =>
          createCandidateRepo(tx).bindUser(
            ctx,
            profile.id,
            bindingUser,
            new Date(),
          ),
        { lockTimeoutMs: 100 },
      ).then(
        () => null,
        (err) => err,
      );
      expect(pgCode(blocked)).toBe("55P03");

      releaseA();
      expect((await holder)?.id).toBe(profile.id);
    } finally {
      await connectionA.sql.end();
      await connectionB.sql.end();
    }
  }, 20_000);

  it("findDisplayIdentityById resolves source, account name and the frozen roster snapshot", async () => {
    const provisional = await repo().createUnboundProfile(ctx, {
      source: "provisional",
      now: new Date(),
    });
    await expect(
      repo().findDisplayIdentityById(ctx, provisional.id),
    ).resolves.toMatchObject({
      candidateProfileId: provisional.id,
      userId: null,
      source: "provisional",
      accountName: null,
      rosterSnapshotName: null,
    });

    const rosterId = await insertProfile("roster");
    const examA = await createExam();
    await createRosterEntry(examA, rosterId, "名册快照考生");
    await expect(
      repo().findDisplayIdentityById(ctx, rosterId),
    ).resolves.toMatchObject({
      candidateProfileId: rosterId,
      source: "roster",
      rosterSnapshotName: "名册快照考生",
    });

    const accountUser = await createUser("Bound Account Name");
    const accountId = await insertProfile("account", accountUser);
    await expect(
      repo().findDisplayIdentityById(ctx, accountId),
    ).resolves.toMatchObject({
      candidateProfileId: accountId,
      userId: accountUser,
      source: "account",
      accountName: "Bound Account Name",
      rosterSnapshotName: null,
    });
  });

  it("applies the D2.5 ambiguity rule and the exam scope", async () => {
    const profileId = await insertProfile("roster");
    const examA = await createExam();
    const examB = await createExam();
    await createRosterEntry(examA, profileId, "考试 A 快照");
    await createRosterEntry(examB, profileId, "考试 B 快照");

    // No exam scope: two DIFFERENT frozen names are ambiguous — never one
    // arbitrary row.
    await expect(
      repo().findDisplayIdentityById(ctx, profileId),
    ).resolves.toMatchObject({ rosterSnapshotName: null });

    await expect(
      repo().findDisplayIdentityById(ctx, profileId, examA),
    ).resolves.toMatchObject({ rosterSnapshotName: "考试 A 快照" });
    await expect(
      repo().findDisplayIdentityById(ctx, profileId, examB),
    ).resolves.toMatchObject({ rosterSnapshotName: "考试 B 快照" });
  });
});
