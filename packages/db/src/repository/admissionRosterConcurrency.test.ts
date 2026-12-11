import { randomUUID } from "node:crypto";
import type { RequestContext } from "@exam/domain";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createPostgresDatabase,
  migratePostgres,
  type PostgresDatabaseConnection,
} from "../postgres.js";
import { resolveTestDbUrl } from "../testDb.js";
import { setupIsolatedTestDb } from "../testIsolation.js";
import { and, eq, sql } from "drizzle-orm";
import { schema } from "../schema/pg.js";
import { createExamRosterRepo } from "./examRosterRepo.js";
import type { Database } from "../types.js";

/**
 * N-01② — the same roster row materializes AT MOST ONE candidate profile
 * under TRUE concurrency (ADR-030 D3:379-383, #645).
 *
 * Two INDEPENDENT physical sessions (distinct max:1 pools → distinct backend
 * pids) run `materializeProfile` concurrently over the same roster row. The
 * roster-row CAS (`status='registered' AND candidate_profile_id IS NULL` as
 * the UPDATE predicate) is the arbiter: the loser blocks on the winner's row
 * lock, then its UPDATE matches zero rows and the loser re-reads/converges.
 * No sleeps, no retries: the row lock IS the schedule.
 *
 * Terminal oracle (EV-DB): exactly one candidate_profiles row for the org
 * carries this roster entry's backfilled id; the roster row is claimed with
 * that exact id; and no orphan roster-source profile survives the losing
 * branch's cleanup.
 */

function createContext(orgId: string): RequestContext {
  return {
    kind: "user",
    actorId: randomUUID(),
    organizationId: orgId,
    role: "Admin",
    permissions: [],
    sessionId: "materialize-race",
    targetOrganizationId: orgId,
  };
}

let iso: Awaited<ReturnType<typeof setupIsolatedTestDb>>;
let connA: PostgresDatabaseConnection;
let connB: PostgresDatabaseConnection;
let dbA: Database;
let dbB: Database;
let ctx: RequestContext;
let orgId: string;
let examId: string;

beforeAll(async () => {
  iso = await setupIsolatedTestDb({
    namespace: "roster-materialize",
    databaseUrl: resolveTestDbUrl(),
  });
  connA = await createPostgresDatabase(iso.databaseUrl, iso.schemaName);
  connB = await createPostgresDatabase(iso.databaseUrl, iso.schemaName);
  await migratePostgres(connA.db, { migrationsSchema: iso.schemaName });
  dbA = connA.db;
  dbB = connB.db;

  orgId = randomUUID();
  const now = new Date();
  await dbA.insert(schema.organizations).values({
    id: orgId,
    name: "Materialize Race Org",
    displayName: "Materialize Race Org",
    slug: `mat-race-${orgId.slice(0, 8)}`,
    createdAt: now,
    updatedAt: now,
  });
  const courseId = randomUUID();
  await dbA.insert(schema.courses).values({
    id: courseId,
    organizationId: orgId,
    name: "Materialize Race Course",
    code: `MRC-${courseId.slice(0, 4)}`,
    description: "",
    createdAt: now,
    updatedAt: now,
  });
  examId = randomUUID();
  await dbA.insert(schema.exams).values({
    id: examId,
    organizationId: orgId,
    title: "Materialize Race Exam",
    description: "",
    courseId,
    status: "published",
    timingMode: "timed_window",
    durationMinutes: 60,
    openAt: now,
    closeAt: new Date(now.getTime() + 86_400_000),
    passingScore: 1,
    totalScore: 10,
    questionSelectionMode: "manual",
    questionIds: [],
    questionSnapshot: [],
    controlFlags: {
      shuffleQuestions: false,
      shuffleOptions: false,
      detectTabSwitch: false,
      disableCopyPaste: false,
      requireQueue: false,
      requireRosterAdmission: true,
      requireSingleActiveDevice: false,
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
  ctx = createContext(orgId);
}, 60_000);

afterAll(async () => {
  await connB.sql.end();
  await connA.sql.end();
  await iso.cleanup();
}, 30_000);

/** Walks drizzle's error-cause chain for the driver SQLSTATE. */
function pgCode(err: unknown): string | undefined {
  let current: unknown = err;
  while (current && typeof current === "object") {
    const code = (current as { code?: string }).code;
    if (code) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

describe("roster materialization race (N-01②, two physical sessions)", () => {
  it("two concurrent materializations converge on ONE profile; the roster row backfill matches it", async () => {
    const entry = await createExamRosterRepo(dbA).registerEntry(ctx, {
      examId,
      registrationKey: "race-001",
      snapshot: { name: "并发物化" },
      now: new Date(),
    });

    // Two independent sessions race `materializeProfile` on the SAME row.
    // The CAS UPDATE's row lock serializes them; the loser's UPDATE matches
    // zero rows and its branch re-reads the winner's backfill.
    const settled = await Promise.allSettled([
      createExamRosterRepo(dbA).materializeProfile(ctx, {
        rosterEntryId: entry.id,
        now: new Date(),
      }),
      createExamRosterRepo(dbB).materializeProfile(ctx, {
        rosterEntryId: entry.id,
        now: new Date(),
      }),
    ]);

    const fulfilled = settled.filter(
      (s): s is PromiseFulfilledResult<{ candidateProfileId: string }> =>
        s.status === "fulfilled",
    );
    const rejected = settled.filter((s) => s.status === "rejected");
    // Both branches are designed to CONVERGE (never throw): the loser
    // re-reads the winner. A serialization failure (40001/23505) surfacing
    // here would mean the repository does not converge under real overlap.
    expect(
      rejected.map((r) =>
        r.status === "rejected" ? [pgCode(r.reason), String(r.reason)] : null,
      ),
    ).toEqual([]);
    expect(fulfilled).toHaveLength(2);
    const ids = new Set(fulfilled.map((f) => f.value.candidateProfileId));
    // Exactly ONE profile id, returned to BOTH calls.
    expect(ids.size).toBe(1);
    const profileId = [...ids][0]!;

    // EV-DB: roster row claimed and backfilled with that exact profile.
    const rosterRow = await createExamRosterRepo(dbA).findById(ctx, entry.id);
    expect(rosterRow!.status).toBe("claimed");
    expect(rosterRow!.candidateProfileId).toBe(profileId);

    // Exactly ONE roster-source profile exists in the org — the losing
    // branch's orphan insert was cleaned up.
    const profiles = await dbA
      .select()
      .from(schema.candidateProfiles)
      .where(
        and(
          eq(schema.candidateProfiles.organizationId, orgId),
          eq(schema.candidateProfiles.source, "roster"),
        ),
      );
    expect(profiles).toHaveLength(1);
    expect(profiles[0]!.id).toBe(profileId);
    expect(profiles[0]!.userId).toBeNull();

    // Backend-pid witness (EV-CONC): the two calls ran on distinct physical
    // sessions, so the race was real overlap, not pool queuing.
    const pids = await Promise.all([
      dbA.execute(sql`select pg_backend_pid() as pid`),
      dbB.execute(sql`select pg_backend_pid() as pid`),
    ]);
    const pidOf = (rows: unknown): number => {
      const [row] = rows as Array<{ pid: number | string }>;
      return Number(row!.pid);
    };
    expect(pidOf(pids[0])).not.toBe(pidOf(pids[1]));
  });
});
