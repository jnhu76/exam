import { randomUUID } from "node:crypto";
import type { RequestContext } from "@exam/domain";
import { hashToken } from "@exam/auth/tokens";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "../types.js";
import { getWorkerScopedTestDb } from "../testDb.js";
import { schema } from "../schema/pg.js";
import { createAttemptLeaseRepo } from "./attemptLeaseRepo.js";

/**
 * #645 L1 — the repository half of the expired-lease re-issue path.
 *
 * `mint` runs `revokeExpiredActive` and then `insertLease` at the generation
 * it read. This test drives exactly that sequence against real PostgreSQL:
 * an expired ACTIVE row still occupies the partial-unique slot, and the
 * replacement must not be rejected by `0050`'s indexes.
 */

let db: Database;
let cleanup: (() => Promise<void>) | undefined;
let orgId: string;
let attemptId: string;

function createContext(): RequestContext {
  return {
    actorId: randomUUID(),
    organizationId: orgId,
    role: "Admin",
    permissions: [],
    sessionId: randomUUID(),
    targetOrganizationId: orgId,
  };
}

let ctx: RequestContext;

beforeAll(async () => {
  const isolated = await getWorkerScopedTestDb();
  db = isolated.db;
  cleanup = isolated.cleanup;

  const now = new Date();
  orgId = randomUUID();
  await db.insert(schema.organizations).values({
    id: orgId,
    name: "Lease Expiry Repo Org",
    displayName: "Lease Expiry Repo Org",
    slug: `lease-expiry-repo-${orgId.slice(0, 8)}`,
    createdAt: now,
    updatedAt: now,
  });
  ctx = createContext();

  const courseId = randomUUID();
  await db.insert(schema.courses).values({
    id: courseId,
    organizationId: orgId,
    name: "Lease Expiry Repo Course",
    code: `LER-${courseId.slice(0, 4)}`,
    description: "",
    createdAt: now,
    updatedAt: now,
  });

  const candidateId = randomUUID();
  await db.insert(schema.candidateProfiles).values({
    id: candidateId,
    organizationId: orgId,
    userId: null,
    fields: {},
    createdAt: now,
    updatedAt: now,
  });

  const examId = randomUUID();
  await db.insert(schema.exams).values({
    id: examId,
    organizationId: orgId,
    title: "Lease Expiry Repo Exam",
    description: "",
    courseId,
    status: "open",
    timingMode: "untimed",
    durationMinutes: null,
    openAt: new Date(now.getTime() - 60_000),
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
      requireQueue: false,
      requireRosterAdmission: false,
      requireSingleActiveDevice: true,
      batchSize: 10,
      batchInterval: 3,
      restrictIp: false,
      requireLockdown: false,
      showResultImmediately: true,
    },
    retakePolicy: "unlimited",
    scoreStrategy: "highest",
    maxAttempts: 1,
    createdAt: now,
    updatedAt: now,
  });

  const enrollmentId = randomUUID();
  await db.insert(schema.examEnrollments).values({
    id: enrollmentId,
    organizationId: orgId,
    examId,
    candidateId,
    status: "started",
    attemptCount: 1,
    createdAt: now,
    updatedAt: now,
  });

  attemptId = randomUUID();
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
    deadlineAt: new Date(now.getTime() + 3_600_000),
    lastActivityAt: now,
    createdAt: now,
    updatedAt: now,
  });
}, 120_000);

afterAll(async () => {
  await cleanup?.();
}, 30_000);

describe("attemptLeaseRepo — expired active lease re-issue", () => {
  it("permits the replacement insert after the expired active row is cleared", async () => {
    const repo = createAttemptLeaseRepo(db);
    const now = new Date();

    const expired = await repo.insertLease(ctx, {
      attemptId,
      generation: 0,
      holderKind: "account_session",
      holderSessionId: "session-1",
      tokenDigest: hashToken("expired-lease-token"),
      now: new Date(now.getTime() - 60_000),
      expiresAt: new Date(now.getTime() - 1_000),
    });

    // This is the sequence `mint` performs. The cleared expired row must free
    // BOTH 0050 unique slots: the partial ACTIVE index and
    // `attempt_leases_org_attempt_generation_unique`. A same-generation
    // replacement is the legitimate re-issue, not a duplicate mint.
    expect(await repo.revokeExpiredActive(ctx, attemptId, now)).toBe(1);

    const replacement = await repo
      .insertLease(ctx, {
        attemptId,
        generation: 0,
        holderKind: "account_session",
        holderSessionId: "session-1",
        tokenDigest: hashToken("replacement-lease-token"),
        now,
        expiresAt: new Date(now.getTime() + 86_400_000),
      })
      .catch((error: unknown) => {
        expect.fail(
          `replacement insert must succeed after the expired row is cleared: ${String(error)}`,
        );
      });

    expect(replacement.id).not.toBe(expired.id);
    const active = await repo.findActiveByAttempt(ctx, attemptId);
    expect(active?.id).toBe(replacement.id);
  });
});
