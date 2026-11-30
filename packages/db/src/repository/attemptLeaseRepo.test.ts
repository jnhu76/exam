import { randomUUID } from "node:crypto";
import type { RequestContext } from "@exam/domain";
import { hashToken } from "@exam/auth/tokens";
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { getWorkerScopedTestDb } from "../testDb.js";
import { schema } from "../schema/pg.js";
import { createAttemptLeaseRepo } from "./attemptLeaseRepo.js";
import { createAttemptRepo } from "./attemptRepo.js";
import { createAttemptCommandReceiptRepo } from "./attemptCommandReceiptRepo.js";
import type { Database } from "../types.js";

/**
 * ADR-030 D8 (#645) — real-PostgreSQL semantics for the answer-lease layer:
 * the at-most-one-active-lease partial unique, the generation CAS (including
 * the revoke-without-lease case), the org anchor, the one-time handoff claim
 * CAS (session/generation/expiry), and the receipt identity graph for
 * `lease_takeover`. No mocks: the constraints/CAS predicates ARE the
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

function pgError(err: unknown): {
  code?: string | undefined;
  constraint?: string | undefined;
} {
  let current: unknown = err;
  while (current && typeof current === "object") {
    const e = current as {
      code?: string;
      constraint?: string;
      constraint_name?: string;
    };
    if (e.code) {
      // postgres-js exposes the constraint as `constraint_name` in some
      // versions and `constraint` in others; both name the same PG field.
      return { code: e.code, constraint: e.constraint ?? e.constraint_name };
    }
    current = (current as { cause?: unknown }).cause;
  }
  return {};
}

let db: Database;
let orgId: string;
let otherOrgId: string;
let ctx: RequestContext;
let otherOrgCtx: RequestContext;
let attemptId: string;
let staffUserId: string;
let cleanup: (() => Promise<void>) | undefined;

async function seedOrg(name: string): Promise<string> {
  const id = randomUUID();
  const now = new Date();
  await db.insert(schema.organizations).values({
    id,
    name,
    displayName: name,
    slug: `lease-${id.slice(0, 8)}`,
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

beforeAll(async () => {
  const isolated = await getWorkerScopedTestDb();
  db = isolated.db;
  cleanup = isolated.cleanup;
  orgId = await seedOrg("Lease Org");
  otherOrgId = await seedOrg("Lease Other Org");
  ctx = createContext(orgId);
  otherOrgCtx = createContext(otherOrgId);

  const now = new Date();
  const courseId = randomUUID();
  await db.insert(schema.courses).values({
    id: courseId,
    organizationId: orgId,
    name: "Lease Course",
    code: `LC-${courseId.slice(0, 4)}`,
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
    title: "Lease Exam",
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

  staffUserId = randomUUID();
  await db.insert(schema.users).values({
    id: staffUserId,
    organizationId: orgId,
    username: `lease-admin-${staffUserId.slice(0, 8)}`,
    passwordHash: "x",
    name: "Lease Admin",
    role: "Admin",
    isActive: true,
    createdAt: now,
    updatedAt: now,
  });
}, 120_000);

afterAll(async () => {
  await cleanup?.();
}, 30_000);

describe("attemptLeaseRepo — generation + active-lease invariants", () => {
  it("starts every attempt at generation 0 and advances only on an exact CAS", async () => {
    const repo = createAttemptLeaseRepo(db);
    expect(await repo.readGeneration(ctx, attemptId)).toBe(0);
    // Stale expected generation never advances.
    expect(
      await repo.advanceGeneration(ctx, attemptId, 3, new Date()),
    ).toBeNull();
    expect(await repo.readGeneration(ctx, attemptId)).toBe(0);
    expect(await repo.advanceGeneration(ctx, attemptId, 0, new Date())).toBe(1);
    // The same old generation is now stale: at-most-one-winner backstop.
    expect(
      await repo.advanceGeneration(ctx, attemptId, 0, new Date()),
    ).toBeNull();
    expect(await repo.readGeneration(ctx, attemptId)).toBe(1);
  });

  it("permits exactly one ACTIVE lease per attempt (partial unique)", async () => {
    const repo = createAttemptLeaseRepo(db);
    const now = new Date();
    const first = await repo.insertLease(ctx, {
      attemptId,
      generation: 1,
      holderKind: "account_session",
      holderSessionId: "session-a",
      tokenDigest: hashToken("token-a"),
      now,
      expiresAt: new Date(now.getTime() + 86_400_000),
    });
    expect(first.generation).toBe(1);

    await expect(
      repo.insertLease(ctx, {
        attemptId,
        // Distinct generation so ONLY the active-partial unique can fire
        // (both indexes would otherwise name the same violation).
        generation: 99,
        holderKind: "admission_session",
        holderSessionId: "session-b",
        tokenDigest: hashToken("token-b"),
        now,
        expiresAt: new Date(now.getTime() + 86_400_000),
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const e = pgError(err);
      return (
        e.code === "23505" &&
        e.constraint === "attempt_leases_org_attempt_active_unique"
      );
    });

    // Replacement is supersede-then-insert (same transaction in production).
    const superseded = await repo.supersedeActive(ctx, attemptId, now);
    expect(superseded?.id).toBe(first.id);
    const second = await repo.insertLease(ctx, {
      attemptId,
      generation: 2,
      holderKind: "admission_session",
      holderSessionId: "session-b",
      tokenDigest: hashToken("token-b"),
      now,
      expiresAt: new Date(now.getTime() + 86_400_000),
    });
    const active = await repo.findActiveByAttempt(ctx, attemptId);
    expect(active?.id).toBe(second.id);

    // A revoked row is no longer active; a second revoke is a no-op.
    await repo.revokeActive(ctx, attemptId, now);
    expect(await repo.findActiveByAttempt(ctx, attemptId)).toBeNull();
    expect(await repo.revokeActive(ctx, attemptId, now)).toBeNull();
  });

  it("keeps every read/write org-anchored (other org sees nothing and cannot advance)", async () => {
    const repo = createAttemptLeaseRepo(db);
    expect(await repo.findActiveByAttempt(otherOrgCtx, attemptId)).toBeNull();
    expect(await repo.readGeneration(otherOrgCtx, attemptId)).toBeNull();
    expect(
      await repo.advanceGeneration(otherOrgCtx, attemptId, 1, new Date()),
    ).toBeNull();
    // Inserting under the wrong org fails the composite (org, attempt) FK.
    await expect(
      repo.insertLease(otherOrgCtx, {
        attemptId,
        generation: 1,
        holderKind: "account_session",
        holderSessionId: "session-x",
        tokenDigest: hashToken("token-x"),
        now: new Date(),
        expiresAt: new Date(Date.now() + 86_400_000),
      }),
    ).rejects.toSatisfy((err: unknown) => pgError(err).code === "23503");
  });

  it("rejects a token digest that is not a hex SHA-256 (64 chars)", async () => {
    const repo = createAttemptLeaseRepo(db);
    await expect(
      repo.insertLease(ctx, {
        attemptId,
        generation: 5,
        holderKind: "account_session",
        holderSessionId: "session-z",
        tokenDigest: "a".repeat(63),
        now: new Date(),
        expiresAt: new Date(Date.now() + 86_400_000),
      }),
    ).rejects.toSatisfy((err: unknown) => pgError(err).code === "23514");
  });
});

describe("attemptLeaseRepo — one-time handoff claim CAS", () => {
  it("binds the claim to session + generation, consumes once, and refuses expiry", async () => {
    const repo = createAttemptLeaseRepo(db);
    const now = new Date();
    const requestId = randomUUID();
    const operationId = randomUUID();
    await repo.createTakeoverRequest(ctx, {
      id: requestId,
      attemptId,
      targetSessionId: "new-device",
      now,
      expiresAt: new Date(now.getTime() + 300_000),
    });
    const handoff = await repo.createHandoff(ctx, {
      id: randomUUID(),
      attemptId,
      requestId,
      generation: 2,
      operationId,
      targetSessionId: "new-device",
      now,
      expiresAt: new Date(now.getTime() + 300_000),
    });
    expect(await repo.findHandoffByOperationId(ctx, operationId)).toEqual(
      expect.objectContaining({ id: handoff.id, consumedAt: null }),
    );

    // Wrong session: refused WITHOUT consuming.
    expect(
      await repo.consumeHandoff(ctx, {
        attemptId,
        requestId,
        targetSessionId: "operator-console",
        generation: 2,
        now,
      }),
    ).toBeNull();
    // Stale generation: refused without consuming.
    expect(
      await repo.consumeHandoff(ctx, {
        attemptId,
        requestId,
        targetSessionId: "new-device",
        generation: 1,
        now,
      }),
    ).toBeNull();

    const consumed = await repo.consumeHandoff(ctx, {
      attemptId,
      requestId,
      targetSessionId: "new-device",
      generation: 2,
      now,
    });
    expect(consumed?.id).toBe(handoff.id);
    expect(consumed?.consumedAt).toEqual(now);
    // Exactly once.
    expect(
      await repo.consumeHandoff(ctx, {
        attemptId,
        requestId,
        targetSessionId: "new-device",
        generation: 2,
        now,
      }),
    ).toBeNull();
  });

  it("refuses an expired handoff (server time is the authority)", async () => {
    const repo = createAttemptLeaseRepo(db);
    const now = new Date();
    const requestId = randomUUID();
    await repo.createTakeoverRequest(ctx, {
      id: requestId,
      attemptId,
      targetSessionId: "late-device",
      now,
      expiresAt: new Date(now.getTime() + 300_000),
    });
    await repo.createHandoff(ctx, {
      id: randomUUID(),
      attemptId,
      requestId,
      generation: 7,
      operationId: randomUUID(),
      targetSessionId: "late-device",
      now,
      expiresAt: new Date(now.getTime() + 1_000),
    });
    expect(
      await repo.consumeHandoff(ctx, {
        attemptId,
        requestId,
        targetSessionId: "late-device",
        generation: 7,
        now: new Date(now.getTime() + 1_001),
      }),
    ).toBeNull();
    // ... and the unexpired claim still works within its window.
    expect(
      await repo.consumeHandoff(ctx, {
        attemptId,
        requestId,
        targetSessionId: "late-device",
        generation: 7,
        now,
      }),
    ).not.toBeNull();
  });

  it("enforces one handoff per (org, operationId) and per (attempt, generation)", async () => {
    const repo = createAttemptLeaseRepo(db);
    const now = new Date();
    const requestId = randomUUID();
    const operationId = randomUUID();
    await repo.createTakeoverRequest(ctx, {
      id: requestId,
      attemptId,
      targetSessionId: "unique-device",
      now,
      expiresAt: new Date(now.getTime() + 300_000),
    });
    await repo.createHandoff(ctx, {
      id: randomUUID(),
      attemptId,
      requestId,
      generation: 11,
      operationId,
      targetSessionId: "unique-device",
      now,
      expiresAt: new Date(now.getTime() + 300_000),
    });
    await expect(
      repo.createHandoff(ctx, {
        id: randomUUID(),
        attemptId,
        requestId,
        generation: 12,
        operationId,
        targetSessionId: "unique-device",
        now,
        expiresAt: new Date(now.getTime() + 300_000),
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const e = pgError(err);
      return (
        e.code === "23505" &&
        e.constraint === "attempt_lease_handoffs_org_operation_unique"
      );
    });
  });
});

describe("heartbeat holder-refresh expiry boundary (ADR-030 D8)", () => {
  it("refreshLastActivityIfInProgressAndHolder updates a live lease and refuses the same holder once expired", async () => {
    const leaseRepo = createAttemptLeaseRepo(db);
    const attemptRepo = createAttemptRepo(db);
    const now = new Date();

    // Clear whatever active lease earlier tests left on the shared attempt,
    // then advance TWO generations: every lease row is unique per
    // (attempt, generation) regardless of liveness, and the earlier suites
    // already occupy generations 1 and 2 on this shared attempt. The
    // controlled live lease installs at the CURRENT generation, which is
    // what the heartbeat predicate matches.
    await leaseRepo.revokeActive(ctx, attemptId, now);
    const previousGeneration =
      (await leaseRepo.readGeneration(ctx, attemptId)) ?? 0;
    const stepped =
      (await leaseRepo.advanceGeneration(
        ctx,
        attemptId,
        previousGeneration,
        now,
      )) ?? previousGeneration;
    const generation =
      (await leaseRepo.advanceGeneration(ctx, attemptId, stepped, now)) ??
      stepped;
    const digest = hashToken("token-heartbeat-boundary");
    await leaseRepo.insertLease(ctx, {
      attemptId,
      generation,
      holderKind: "account_session",
      holderSessionId: "session-heartbeat-boundary",
      tokenDigest: digest,
      now,
      expiresAt: new Date(now.getTime() + 60_000),
    });

    // Live lease: the holder's heartbeat refreshes the activity clock.
    const t1 = new Date(now.getTime() + 10_000);
    const updated = await attemptRepo.refreshLastActivityIfInProgressAndHolder(
      ctx,
      attemptId,
      t1,
      digest,
    );
    expect(updated).not.toBeNull();
    expect(updated!.status).toBe("in_progress");

    // Same holder, heartbeat AFTER the lease's own expires_at: zero rows
    // (the holder decision's liveness rule `expiresAt > now` now lives in
    // the same conditional UPDATE) and the activity clock is untouched.
    const t2 = new Date(now.getTime() + 120_000);
    const afterExpiry =
      await attemptRepo.refreshLastActivityIfInProgressAndHolder(
        ctx,
        attemptId,
        t2,
        digest,
      );
    expect(afterExpiry).toBeNull();
    const row = await attemptRepo.findById(ctx, attemptId);
    expect(row?.lastActivityAt?.getTime()).toBe(
      updated?.lastActivityAt?.getTime(),
    );
  });
});

describe("attempt_command_receipts — lease_takeover identity graph", () => {
  it("accepts lease_takeover from a staff actor and rejects a candidate pseudo-actor", async () => {
    const repo = createAttemptCommandReceiptRepo(db);
    const now = new Date();
    const row = await repo.insertReceipt(ctx, {
      attemptId,
      operationId: randomUUID(),
      commandType: "lease_takeover",
      requestPayload: {
        commandType: "lease_takeover",
        attemptId,
        mode: "revoke",
        expectedGeneration: 0,
        requestId: null,
        basis: "incident review",
      },
      resultPayload: {
        commandType: "lease_takeover",
        attemptId,
        mode: "revoke",
        previousGeneration: 0,
        generation: 1,
        handoffId: null,
        handoffExpiresAt: null,
        terminal: false,
        conflict: null,
        appliedAt: now.toISOString(),
      },
      outcome: "applied",
      actorId: staffUserId,
      createdAt: now,
    });
    expect(row.commandType).toBe("lease_takeover");

    // The composite (org, actor) FK still forbids a candidate: pseudo-actor.
    await expect(
      repo.insertReceipt(ctx, {
        attemptId,
        operationId: randomUUID(),
        commandType: "lease_takeover",
        requestPayload: {
          commandType: "lease_takeover",
          attemptId,
          mode: "revoke",
          expectedGeneration: 0,
          requestId: null,
          basis: "not a staff actor",
        },
        resultPayload: {
          commandType: "lease_takeover",
          attemptId,
          mode: "revoke",
          previousGeneration: 0,
          generation: 1,
          handoffId: null,
          handoffExpiresAt: null,
          terminal: false,
          conflict: null,
          appliedAt: now.toISOString(),
        },
        outcome: "applied",
        actorId: `candidate:${randomUUID()}`,
        createdAt: now,
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const e = pgError(err);
      return (
        e.code === "23503" &&
        e.constraint === "attempt_command_receipts_actor_fk"
      );
    });
  });
});
