import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Exam } from "@exam/domain";
import { hashToken } from "@exam/auth/tokens";
import type { Database } from "@exam/db/types";
import { getIsolatedTestDb } from "@exam/db/testDb";
import { schema } from "@exam/db/schema/pg";
import { createAttemptLeaseRepo } from "@exam/db/repository/attemptLeaseRepo";
import { createAttemptLeaseGuard } from "./attemptLease.js";
import type { CandidateActor } from "../types/candidateActor.js";

/**
 * #645 L1 — real-PostgreSQL expiry path. An active lease row that is past its
 * `expires_at` still sits in the partial-unique active slot (revoked_at and
 * superseded_at are both NULL). The legitimate re-issue path (the same holder
 * returns after the hygiene expiry) must replace it; it must not fail on the
 * 0050 unique indexes.
 */

const CLOSE_AT = new Date(Date.now() + 24 * 60 * 60 * 1_000);

let db: Database;
let cleanup: (() => Promise<void>) | undefined;
let orgId: string;
let candidateId: string;
let attemptId: string;

function candidateActor(sessionId: string): CandidateActor {
  return {
    organizationId: orgId,
    candidateId,
    examScope: { kind: "all" },
    eligibilityMode: "enrollment",
    sessionRef: { kind: "account_session", id: sessionId },
    auditActorId: `candidate:${candidateId}`,
    capabilities: [],
  };
}

beforeAll(async () => {
  const isolated = await getIsolatedTestDb("lease-expiry");
  db = isolated.db;
  cleanup = isolated.cleanup;

  const now = new Date();
  orgId = randomUUID();
  await db.insert(schema.organizations).values({
    id: orgId,
    name: "Lease Expiry Org",
    displayName: "Lease Expiry Org",
    slug: `lease-expiry-${orgId.slice(0, 8)}`,
    createdAt: now,
    updatedAt: now,
  });

  const courseId = randomUUID();
  await db.insert(schema.courses).values({
    id: courseId,
    organizationId: orgId,
    name: "Lease Expiry Course",
    code: `LE-${courseId.slice(0, 4)}`,
    description: "",
    createdAt: now,
    updatedAt: now,
  });

  candidateId = randomUUID();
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
    title: "Lease Expiry Exam",
    description: "",
    courseId,
    status: "open",
    timingMode: "untimed",
    durationMinutes: null,
    openAt: new Date(now.getTime() - 60_000),
    closeAt: CLOSE_AT,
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

describe("attempt lease guard — expired active lease re-issue (real PostgreSQL)", () => {
  it("mints a replacement instead of failing on the expired row's unique slots", async () => {
    const actor = candidateActor("session-1");
    const repo = createAttemptLeaseRepo(db);
    const now = new Date();

    const expired = await repo.insertLease(actor, {
      attemptId,
      generation: 0,
      holderKind: "account_session",
      holderSessionId: actor.sessionRef.id,
      tokenDigest: hashToken("expired-lease-token"),
      now: new Date(now.getTime() - 60_000),
      expiresAt: new Date(now.getTime() - 1_000),
    });

    const guard = createAttemptLeaseGuard({
      db,
      actor,
      exam: {
        controlFlags: {
          requireSingleActiveDevice: true,
          requireRosterAdmission: false,
        },
        closeAt: CLOSE_AT,
      } as unknown as Exam,
      now,
      presentedTokenFor: () => null,
    });

    // The current implementation revokes the expired row and then inserts at
    // the read generation, which collides with the 0050 generation unique.
    await expect(guard.assertHolder(attemptId)).resolves.toBeDefined();
    const mintedToken = guard.takeToken();
    expect(mintedToken).not.toBeNull();

    const active = await repo.findActiveByAttempt(actor, attemptId);
    expect(active).not.toBeNull();
    expect(active!.id).not.toBe(expired.id);
    expect(active!.tokenDigest).toBe(hashToken(mintedToken!));
  });
});
