import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { schema } from "../schema/pg.js";
import { getIsolatedTestDb } from "../testDb.js";
import type { Database } from "../types.js";

/**
 * Migration 0053 — R1 rollback compatibility for the admission queue write
 * path (ADR-030 D7/Q9, #645 review round 2).
 *
 * The previous release (`v0.0.17`) joins the queue with the partial-unique
 * arbiter
 *
 *   ON CONFLICT (organization_id, exam_id, candidate_id)
 *   WHERE consumed_at IS NULL DO NOTHING
 *
 * PostgreSQL only infers a partial unique index whose predicate is implied by
 * the statement's `index_predicate` (`consumed_at IS NULL`). Migration 0052
 * had replaced that arbiter with one whose predicate also required
 * `canceled_at IS NULL`, so the OLD statement failed with SQLSTATE 42P10
 * ("there is no unique or exclusion constraint matching the ON CONFLICT
 * specification") before evaluating any row — an empty queue still failed.
 *
 * This test pins the compatibility premise the R1 runbook relies on: after
 * all migrations, the exact old statement succeeds and converges
 * idempotently on replay. It is the automated counterpart of the old-image
 * queue drill.
 */

describe("0053 R1 admission queue-write compatibility", () => {
  let db: Database;
  let cleanup: () => Promise<void>;
  let orgId: string;
  let examId: string;
  let candidateId: string;

  beforeAll(async () => {
    const iso = await getIsolatedTestDb("migration-0053-r1-admission-compat");
    db = iso.db;
    cleanup = iso.cleanup;

    orgId = randomUUID();
    const userId = randomUUID();
    candidateId = randomUUID();
    examId = randomUUID();
    const courseId = randomUUID();
    const now = new Date();

    await db.insert(schema.organizations).values({
      id: orgId,
      name: "R1 admission org",
      displayName: "R1 admission org",
      slug: `r1-admission-${orgId.slice(0, 8)}`,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(schema.users).values({
      id: userId,
      organizationId: orgId,
      username: `r1-admission-${userId.slice(0, 8)}`,
      passwordHash: "x",
      name: "R1 admission candidate",
      role: "Candidate",
      isActive: true,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(schema.candidateProfiles).values({
      id: candidateId,
      organizationId: orgId,
      userId,
      fields: {},
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(schema.courses).values({
      id: courseId,
      organizationId: orgId,
      name: "R1 admission course",
      code: `R1A-${courseId.slice(0, 4)}`,
      description: "",
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(schema.exams).values({
      id: examId,
      organizationId: orgId,
      title: "R1 admission exam",
      description: "",
      courseId,
      status: "open",
      timingMode: "timed_window",
      durationMinutes: 60,
      openAt: now,
      closeAt: new Date(now.getTime() + 86_400_000),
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
    await cleanup();
  }, 30_000);

  /**
   * Exact v0.0.17 write shape (examAdmissionRepo.ts#L92 at the release tag):
   * `onConflictDoNothing` on (org, exam, candidate) with the partial
   * predicate `consumed_at IS NULL`.
   */
  async function oldQueueInsert(id: string) {
    return (await db.execute<{ id: string }>(sql`
      INSERT INTO "exam_admissions"
        ("id", "organization_id", "exam_id", "candidate_id",
         "joined_at", "created_at", "updated_at")
      VALUES
        (${id}, ${orgId}, ${examId}, ${candidateId}, now(), now(), now())
      ON CONFLICT ("organization_id", "exam_id", "candidate_id")
        WHERE consumed_at IS NULL
        DO NOTHING
      RETURNING "id"
    `)) as unknown as Array<{ id: string }>;
  }

  it("accepts the v0.0.17 queue INSERT on an empty migrated database", async () => {
    const first = await oldQueueInsert(randomUUID());
    expect(first).toHaveLength(1);
  });

  it("replays idempotently: the second old-code join returns no new row", async () => {
    const rows = await oldQueueInsert(randomUUID());
    expect(rows).toHaveLength(0);
  });

  it("keeps the old-compatible arbiter predicate (no canceled_at in the index)", async () => {
    const indexes = (await db.execute<{
      indexdef: string;
    }>(sql`
      SELECT indexdef
      FROM pg_indexes
      WHERE schemaname = current_schema()
        AND tablename = 'exam_admissions'
        AND indexname = 'exam_admissions_org_exam_candidate_active_unique'
    `)) as unknown as Array<{ indexdef: string }>;
    expect(indexes).toHaveLength(1);
    expect(indexes[0]?.indexdef).toContain("WHERE (consumed_at IS NULL)");
    expect(indexes[0]?.indexdef).not.toContain("canceled_at");
  });
});
