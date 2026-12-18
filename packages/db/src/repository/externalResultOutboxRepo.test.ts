import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { schema } from "../schema/pg.js";
import type { ExternalResultOutboxStatus } from "../schema/pg.js";
import { getWorkerScopedTestDb } from "../testDb.js";
import { setupIsolatedTestDb } from "../testIsolation.js";
import type { IsolatedTestDb } from "../testIsolation.js";
import { createDatabase } from "../database.js";
import type { DatabaseConnection } from "../database.js";
import { migratePostgres } from "../postgres.js";
import { executeInTransaction } from "../types.js";
import type { Database } from "../types.js";
import type { createExternalResultOutboxRepo } from "./externalResultOutboxRepo.js";

/**
 * SQL semantics of the external-result delivery outbox repository
 * (ADR-031 D8.3/D8.4/D12, #645) on the REAL PostgreSQL store.
 *
 * PROTOCOL: the repository contract is acquired with a per-test dynamic
 * import, and the type-side import keeps every call in this file
 * type-checked against the same module. Every case seeds its fixtures
 * directly through the schema and asserts only what PostgreSQL returns —
 * the suite holds only while the repository's SQL semantics hold on the
 * real store, never by mock.
 *
 * Proven here, per clause:
 *
 *   - enqueueDue: the six-column delivery identity is the idempotency key
 *     (D8.3 — no separate hash key). A fresh identity inserts a pending
 *     row; a conflicting pending/processing/retry_wait/sent/dead row is
 *     left untouched; a cancelled row is re-armed to `pending` on the same
 *     unique key with payload and deliveryId unchanged (Acceptance 17) —
 *     the payload is never rewritten, even when the caller supplies a
 *     different snapshot.
 *   - claimDue: one atomic FOR UPDATE SKIP LOCKED claim (Acceptance 10)
 *     that increments `attempt_count` at claim time and re-checks the
 *     claim-time conditions (D8.4): issuer enabled, exam binding active,
 *     identity binding active, webhook endpoint set, and the deployment
 *     `integration.external_result` ceiling (false ⇒ nothing is claimed).
 *     The per-issuer in-flight cap is claim-side filtering: rows of an
 *     issuer already at its cap stay pending with attempt_count uncharged
 *     and no backoff — never a per-issuer lock outside the row. The cap
 *     also bounds one statement's own allocation (each issuer contributes
 *     at most `cap − in_flight` candidates per claim), so a sequential
 *     single-worker loop cannot hand a whole batch to one stalled issuer.
 *   - fenced terminal transitions: sent/retry_wait/dead moves apply only
 *     while `status='processing' AND locked_by = worker`; a lost fence
 *     returns null with zero side effects. markDead and
 *     markCancelledFenced run on the CALLER's branded transaction
 *     (D12: the caller composes the atomic audit row in the same
 *     transaction — rollback takes the status transition with it).
 *   - fenced in-flight dispositions: markCancelledFenced cancels with the
 *     closed-set reason and clears the lock in the same statement
 *     (cancelled rows never hold a lock); releaseFenced parks the row
 *     back at its own next_attempt_at (retry_wait) or to pending
 *     (unset), keeping the claim-time attempt charge — no backoff bypass.
 *   - recoverAbandoned: lock-timeout processing rows return to pending
 *     with the lock cleared; fresh locks and other statuses are untouched.
 *   - classifyAndDispose: UNCLAIMED rows only (the pre-claim sweep) —
 *     a revoked exam binding cancels with 'exam_binding_revoked', an
 *     unbound identity cancels with 'identity_binding_unbound'; a
 *     disabled issuer, a cleared webhook or a withdrawn ceiling leaves
 *     the row in its current state (pause, recoverable). Cancelled
 *     dispositions are returned in one batch so the caller can audit them
 *     in the same transaction (D8.4/D12).
 *   - ownership: two independent PostgreSQL connections — a row locked by
 *     an uncommitted transaction has exactly one holder (Acceptance 10).
 */

type ExternalResultOutboxRepo = ReturnType<
  typeof createExternalResultOutboxRepo
>;

const WORKER_A = "external-result-worker-a";
const WORKER_B = "external-result-worker-b";
/** Distinctive caller-supplied retry ceiling for the enqueueDue contract
 * proofs — deliberately NOT the 24 design default, so a row carrying it
 * proves the value threads from the enqueue input, not a repository
 * constant (D8.4 :1641, EXTERNAL_RESULT_MAX_ATTEMPTS). */
const ENQUEUE_MAX_ATTEMPTS = 13;
const SEED_WORKER = "seed-worker";
const CLAIM_NOW = new Date("2026-07-01T00:00:00Z");
const COMPLETED_AT = "2026-06-30T12:00:00.000Z";

/** A simple promise-based barrier for synchronizing concurrent test steps. */
interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Rejects if the inner promise does not settle within `ms`. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new Error(`Timed out after ${ms}ms — claimDue blocked on a locked row`),
      );
    }, ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/** One issuer's delivery lane: the binding triple a row is claimed against. */
interface IssuerLane {
  issuerId: string;
  issuerKey: string;
  externalExamKey: string;
  externalSubject: string;
}

interface DeliveryWorld extends IssuerLane {
  orgId: string;
  examId: string;
  profileId: string;
}

/** Canonical projection snapshot shape (D8.2) frozen into a row's payload. */
function projectionSnapshot(
  lane: IssuerLane,
  attemptNo = 1,
): Record<string, unknown> {
  return {
    schemaVersion: 1,
    issuer: lane.issuerKey,
    externalSubject: lane.externalSubject,
    externalExamKey: lane.externalExamKey,
    attemptNo,
    totalScore: 88,
    passed: true,
    resultVersion: 1,
    completedAt: COMPLETED_AT,
  };
}

type IssuerOverrides = {
  status?: "enabled" | "disabled";
  webhookEndpointUrl?: string | null;
};

async function createOrg(db: Database): Promise<string> {
  const orgId = randomUUID();
  const now = new Date();
  await db.insert(schema.organizations).values({
    id: orgId,
    name: "External Result Outbox Org",
    displayName: "External Result Outbox Org",
    slug: `ero-${orgId.slice(0, 8)}`,
    createdAt: now,
    updatedAt: now,
  });
  return orgId;
}

async function createIssuer(
  db: Database,
  orgId: string,
  overrides: IssuerOverrides = {},
): Promise<IssuerLane> {
  const issuerId = randomUUID();
  const issuerKey = `issuer-${issuerId}`;
  const now = new Date();
  await db.insert(schema.externalIssuers).values({
    id: issuerId,
    organizationId: orgId,
    issuerKey,
    displayName: `External result issuer ${issuerKey}`,
    algorithm: "RS256",
    publicKey: `-----BEGIN PUBLIC KEY-----\n${issuerKey}\n-----END PUBLIC KEY-----`,
    keyFingerprint: randomUUID().replace(/-/g, "").repeat(2),
    status: overrides.status ?? "enabled",
    webhookEndpointUrl:
      overrides.webhookEndpointUrl === undefined
        ? `https://upstream.example.com/hooks/${issuerKey}`
        : overrides.webhookEndpointUrl,
    createdAt: now,
    updatedAt: now,
  });
  return {
    issuerId,
    issuerKey,
    externalExamKey: `exam-key-${issuerId.slice(0, 8)}`,
    externalSubject: `subject-${issuerId.slice(0, 8)}`,
  };
}

/**
 * Adds the exam-binding + identity-binding pair that makes a delivery lane
 * claimable. Bindings are seeded directly so tests can flip either side to
 * a revoked state (the claim-time re-check and disposition inputs).
 */
async function bindLane(
  db: Database,
  orgId: string,
  examId: string,
  profileId: string,
  lane: IssuerLane,
  overrides: {
    examBindingStatus?: "active" | "revoked";
    identityBindingStatus?: "active" | "revoked";
  } = {},
): Promise<void> {
  const now = new Date();
  await db.insert(schema.externalExamBindings).values({
    id: randomUUID(),
    organizationId: orgId,
    issuerId: lane.issuerId,
    externalExamKey: lane.externalExamKey,
    examId,
    status: overrides.examBindingStatus ?? "active",
    createdBy: "seed",
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(schema.externalIdentityBindings).values({
    id: randomUUID(),
    organizationId: orgId,
    issuerId: lane.issuerId,
    externalSubject: lane.externalSubject,
    candidateProfileId: profileId,
    status: overrides.identityBindingStatus ?? "active",
    origin: "staff",
    createdBy: "seed",
    createdAt: now,
    updatedAt: now,
  });
}

/** A full delivery world: org + exam + candidate profile + one bound lane. */
async function createDeliveryWorld(
  db: Database,
  laneOverrides: IssuerOverrides & {
    examBindingStatus?: "active" | "revoked";
    identityBindingStatus?: "active" | "revoked";
  } = {},
): Promise<DeliveryWorld> {
  const orgId = await createOrg(db);
  const now = new Date();

  const courseId = randomUUID();
  await db.insert(schema.courses).values({
    id: courseId,
    organizationId: orgId,
    name: "External result course",
    code: `ero-${courseId.slice(0, 4)}`,
    description: "",
    createdAt: now,
    updatedAt: now,
  });
  const examId = randomUUID();
  await db.insert(schema.exams).values({
    id: examId,
    organizationId: orgId,
    title: "External result exam",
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
  const profileId = randomUUID();
  await db.insert(schema.candidateProfiles).values({
    id: profileId,
    organizationId: orgId,
    userId: null,
    fields: {},
    source: "federated",
    createdAt: now,
    updatedAt: now,
  });

  const lane = await createIssuer(db, orgId, laneOverrides);
  await bindLane(db, orgId, examId, profileId, lane, laneOverrides);
  return { orgId, examId, profileId, ...lane };
}

type SeedOverrides = {
  status?: ExternalResultOutboxStatus;
  attemptCount?: number;
  maxAttempts?: number;
  lockedAt?: Date | null;
  lockedBy?: string | null;
  nextAttemptAt?: Date | null;
  sentAt?: Date | null;
  lastStatusCode?: number | null;
  lastError?: string | null;
  cancelReason?: string | null;
  payload?: Record<string, unknown>;
  attemptNo?: number;
  resultVersion?: number;
  externalSubject?: string;
  externalExamKey?: string;
  issuerId?: string;
  createdAt?: Date;
};

/**
 * Inserts an outbox row directly so scenarios can start from any state.
 * State-machine invariants (lock/reason/sent_at evidence) are enforced at
 * the seed layer so tests never violate the table CHECKs.
 */
async function seedDelivery(
  db: Database,
  world: DeliveryWorld,
  overrides: SeedOverrides = {},
) {
  const ts = new Date();
  const status: ExternalResultOutboxStatus = overrides.status ?? "pending";

  const isProcessing = status === "processing";
  const isSent = status === "sent";
  const isDead = status === "dead";
  const isRetryWait = status === "retry_wait";
  const isCancelled = status === "cancelled";

  const lockedAt = overrides.lockedAt ?? (isProcessing ? ts : null);
  const lockedBy = overrides.lockedBy ?? (isProcessing ? SEED_WORKER : null);
  const sentAt = overrides.sentAt ?? (isSent ? ts : null);
  const lastError = overrides.lastError ?? (isDead ? "seed dead error" : null);
  const nextAttemptAt =
    overrides.nextAttemptAt ??
    (isRetryWait ? new Date(ts.getTime() + 60_000) : null);
  const cancelReason =
    overrides.cancelReason ?? (isCancelled ? "exam_binding_revoked" : null);

  const [row] = await db
    .insert(schema.externalResultOutbox)
    .values({
      id: randomUUID(),
      organizationId: world.orgId,
      issuerId: overrides.issuerId ?? world.issuerId,
      payload:
        overrides.payload ??
        projectionSnapshot(world, overrides.attemptNo ?? 1),
      externalSubject: overrides.externalSubject ?? world.externalSubject,
      externalExamKey: overrides.externalExamKey ?? world.externalExamKey,
      attemptNo: overrides.attemptNo ?? 1,
      resultVersion: overrides.resultVersion ?? 1,
      status,
      attemptCount: overrides.attemptCount ?? 0,
      maxAttempts: overrides.maxAttempts ?? 24,
      lockedAt,
      lockedBy,
      nextAttemptAt,
      sentAt,
      lastStatusCode: overrides.lastStatusCode ?? null,
      lastError,
      cancelReason,
      createdAt: overrides.createdAt ?? ts,
      updatedAt: ts,
    })
    .returning();
  return row!;
}

async function findDeliveryById(db: Database, id: string) {
  const [row] = await db
    .select()
    .from(schema.externalResultOutbox)
    .where(eq(schema.externalResultOutbox.id, id));
  return row ?? null;
}

async function findDeliveryByIdentity(
  db: Database,
  world: Pick<
    DeliveryWorld,
    "orgId" | "issuerId" | "externalExamKey" | "externalSubject"
  >,
  attemptNo = 1,
  resultVersion = 1,
) {
  const [row] = await db
    .select()
    .from(schema.externalResultOutbox)
    .where(
      and(
        eq(schema.externalResultOutbox.organizationId, world.orgId),
        eq(schema.externalResultOutbox.issuerId, world.issuerId),
        eq(schema.externalResultOutbox.externalExamKey, world.externalExamKey),
        eq(schema.externalResultOutbox.externalSubject, world.externalSubject),
        eq(schema.externalResultOutbox.attemptNo, attemptNo),
        eq(schema.externalResultOutbox.resultVersion, resultVersion),
      ),
    );
  return row ?? null;
}

describe("externalResultOutboxRepo", () => {
  let db: Database;
  let cleanupDb: (() => Promise<void>) | undefined;
  let repo: ExternalResultOutboxRepo;

  /**
   * Acquires the repository contract first (see the PROTOCOL note above),
   * then the worker-scoped fixture — its first call in this file performs
   * the once-per-file reset boundary.
   */
  async function setupRepo(): Promise<ExternalResultOutboxRepo> {
    const mod = await import("./externalResultOutboxRepo.js");
    if (!cleanupDb) {
      const result = await getWorkerScopedTestDb();
      db = result.db;
      cleanupDb = result.cleanup;
    }
    repo = mod.createExternalResultOutboxRepo(db);
    return repo;
  }

  afterAll(async () => {
    await cleanupDb?.();
  }, 30_000);

  describe("enqueueDue (delivery identity upsert)", () => {
    it("inserts a new pending delivery with a fresh deliveryId and the frozen payload", async () => {
      await setupRepo();
      const orgId = await createOrg(db);
      const lane = await createIssuer(db, orgId);
      const payload = projectionSnapshot(lane);

      await repo.enqueueDue(
        { organizationId: orgId },
        {
          issuerId: lane.issuerId,
          externalSubject: lane.externalSubject,
          externalExamKey: lane.externalExamKey,
          attemptNo: 1,
          resultVersion: 1,
          maxAttempts: ENQUEUE_MAX_ATTEMPTS,
          payload,
        },
      );

      const row = await findDeliveryByIdentity(db, {
        orgId,
        issuerId: lane.issuerId,
        externalExamKey: lane.externalExamKey,
        externalSubject: lane.externalSubject,
      });
      expect(row).not.toBeNull();
      expect(row!.status).toBe("pending");
      expect(row!.attemptCount).toBe(0);
      // The row's max_attempts is the CALLER's deployment-configured ceiling
      // (EXTERNAL_RESULT_MAX_ATTEMPTS threading), not a repository constant.
      expect(row!.maxAttempts).toBe(ENQUEUE_MAX_ATTEMPTS);
      expect(row!.cancelReason).toBeNull();
      expect(row!.lockedAt).toBeNull();
      expect(row!.lockedBy).toBeNull();
      expect(row!.nextAttemptAt).toBeNull();
      // id IS the deliveryId (the Webhook JWS jti) — a UUID-shaped string.
      expect(row!.id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );
      expect(row!.payload).toEqual(payload);
    });

    it("leaves a live conflicting row untouched (pending keeps its attempt history)", async () => {
      await setupRepo();
      const world = await createDeliveryWorld(db);
      const seeded = await seedDelivery(db, world, { attemptCount: 2 });

      await repo.enqueueDue(
        { organizationId: world.orgId },
        {
          issuerId: world.issuerId,
          externalSubject: world.externalSubject,
          externalExamKey: world.externalExamKey,
          attemptNo: 1,
          resultVersion: 1,
          maxAttempts: ENQUEUE_MAX_ATTEMPTS,
          payload: projectionSnapshot(world),
        },
      );

      const row = await findDeliveryById(db, seeded.id);
      expect(row!.id).toBe(seeded.id);
      expect(row!.status).toBe("pending");
      expect(row!.attemptCount).toBe(2);
    });

    it("never touches processing, retry_wait, sent or dead rows on conflict", async () => {
      await setupRepo();
      const world = await createDeliveryWorld(db);
      const heldAt = new Date(CLAIM_NOW.getTime() + 3_600_000);
      const processing = await seedDelivery(db, world, {
        status: "processing",
        attemptNo: 1,
        attemptCount: 1,
      });
      const retrying = await seedDelivery(db, world, {
        status: "retry_wait",
        attemptNo: 2,
        attemptCount: 2,
        nextAttemptAt: heldAt,
        lastError: "upstream_5xx",
      });
      const sent = await seedDelivery(db, world, {
        status: "sent",
        attemptNo: 3,
        sentAt: CLAIM_NOW,
      });
      const dead = await seedDelivery(db, world, {
        status: "dead",
        attemptNo: 4,
        lastError: "upstream_410",
      });

      for (const target of [processing, retrying, sent, dead]) {
        await repo.enqueueDue(
          { organizationId: world.orgId },
          {
            issuerId: world.issuerId,
            externalSubject: world.externalSubject,
            externalExamKey: world.externalExamKey,
            attemptNo: target.attemptNo,
            resultVersion: 1,
            maxAttempts: ENQUEUE_MAX_ATTEMPTS,
            payload: projectionSnapshot(world, target.attemptNo),
          },
        );
      }

      const heldRow = await findDeliveryById(db, processing.id);
      expect(heldRow!.status).toBe("processing");
      expect(heldRow!.lockedBy).toBe(SEED_WORKER);
      expect(heldRow!.attemptCount).toBe(1);
      const retryRow = await findDeliveryById(db, retrying.id);
      expect(retryRow!.status).toBe("retry_wait");
      expect(retryRow!.nextAttemptAt).toEqual(heldAt);
      expect((await findDeliveryById(db, sent.id))!.status).toBe("sent");
      expect((await findDeliveryById(db, dead.id))!.status).toBe("dead");
    });

    it("re-arms a cancelled row to pending on the same deliveryId and payload", async () => {
      await setupRepo();
      const world = await createDeliveryWorld(db);
      const payload = projectionSnapshot(world);
      const seeded = await seedDelivery(db, world, {
        status: "cancelled",
        cancelReason: "exam_binding_revoked",
        attemptCount: 2,
        payload,
      });

      await repo.enqueueDue(
        { organizationId: world.orgId },
        {
          issuerId: world.issuerId,
          externalSubject: world.externalSubject,
          externalExamKey: world.externalExamKey,
          attemptNo: 1,
          resultVersion: 1,
          maxAttempts: ENQUEUE_MAX_ATTEMPTS,
          payload,
        },
      );

      const row = await findDeliveryById(db, seeded.id);
      expect(row!.id).toBe(seeded.id);
      expect(row!.status).toBe("pending");
      expect(row!.cancelReason).toBeNull();
      expect(row!.lockedAt).toBeNull();
      expect(row!.lockedBy).toBeNull();
      // Payload and deliveryId are immutable across the re-arm (Acceptance 17).
      expect(row!.payload).toEqual(payload);
    });

    it("never rewrites the payload even when the caller supplies a different snapshot", async () => {
      await setupRepo();
      const world = await createDeliveryWorld(db);
      const frozen = projectionSnapshot(world);
      const seeded = await seedDelivery(db, world, {
        status: "cancelled",
        cancelReason: "identity_binding_unbound",
        payload: frozen,
      });

      await repo.enqueueDue(
        { organizationId: world.orgId },
        {
          issuerId: world.issuerId,
          externalSubject: world.externalSubject,
          externalExamKey: world.externalExamKey,
          attemptNo: 1,
          resultVersion: 1,
          maxAttempts: ENQUEUE_MAX_ATTEMPTS,
          // A corrected snapshot must NOT overwrite the frozen one; a result
          // correction is a NEW row at a new resultVersion (EXSEM-009).
          payload: { ...frozen, totalScore: 42 },
        },
      );

      const row = await findDeliveryById(db, seeded.id);
      expect(row!.status).toBe("pending");
      expect(row!.payload).toEqual(frozen);
    });
  });

  describe("claimDue (due re-check, ceiling, per-issuer cap)", () => {
    it("claims a due pending row atomically: processing + lock + attempt charged at claim time", async () => {
      await setupRepo();
      const world = await createDeliveryWorld(db);
      const seeded = await seedDelivery(db, world, { attemptCount: 0 });

      const claimed = await repo.claimDue(
        { organizationId: world.orgId },
        {
          now: CLAIM_NOW,
          workerInstanceId: WORKER_A,
          batchSize: 10,
          externalResultsEnabled: true,
          maxProcessingPerIssuer: 4,
        },
      );

      expect(claimed).toHaveLength(1);
      expect(claimed[0]!.id).toBe(seeded.id);
      expect(claimed[0]!.status).toBe("processing");
      expect(claimed[0]!.lockedBy).toBe(WORKER_A);
      expect(claimed[0]!.lockedAt).not.toBeNull();
      expect(claimed[0]!.attemptCount).toBe(1);
      // The frozen payload rides with the claim — the loop signs it as-is.
      expect(claimed[0]!.payload).toEqual(projectionSnapshot(world));

      const row = await findDeliveryById(db, seeded.id);
      expect(row!.status).toBe("processing");
      expect(row!.lockedBy).toBe(WORKER_A);
      expect(row!.attemptCount).toBe(1);
    });

    it("claims a retry_wait row only once its next_attempt_at is due", async () => {
      await setupRepo();
      const world = await createDeliveryWorld(db);
      const dueAt = new Date(CLAIM_NOW.getTime() + 60_000);
      const seeded = await seedDelivery(db, world, {
        status: "retry_wait",
        nextAttemptAt: dueAt,
        lastError: "upstream_5xx",
      });

      const beforeDue = await repo.claimDue(
        { organizationId: world.orgId },
        {
          now: new Date(dueAt.getTime() - 1_000),
          workerInstanceId: WORKER_A,
          batchSize: 10,
          externalResultsEnabled: true,
          maxProcessingPerIssuer: 4,
        },
      );
      expect(beforeDue).toHaveLength(0);
      const untouched = await findDeliveryById(db, seeded.id);
      expect(untouched!.status).toBe("retry_wait");
      expect(untouched!.attemptCount).toBe(0);

      const atDue = await repo.claimDue(
        { organizationId: world.orgId },
        {
          now: dueAt,
          workerInstanceId: WORKER_A,
          batchSize: 10,
          externalResultsEnabled: true,
          maxProcessingPerIssuer: 4,
        },
      );
      expect(atDue).toHaveLength(1);
      expect(atDue[0]!.id).toBe(seeded.id);
      expect(atDue[0]!.attemptCount).toBe(1);
    });

    it("does not claim rows of a disabled issuer", async () => {
      await setupRepo();
      const world = await createDeliveryWorld(db, { status: "disabled" });
      await seedDelivery(db, world, {});

      const claimed = await repo.claimDue(
        { organizationId: world.orgId },
        {
          now: CLAIM_NOW,
          workerInstanceId: WORKER_A,
          batchSize: 10,
          externalResultsEnabled: true,
          maxProcessingPerIssuer: 4,
        },
      );
      expect(claimed).toHaveLength(0);
    });

    it("does not claim rows whose issuer has no webhook endpoint", async () => {
      await setupRepo();
      const world = await createDeliveryWorld(db, { webhookEndpointUrl: null });
      await seedDelivery(db, world, {});

      const claimed = await repo.claimDue(
        { organizationId: world.orgId },
        {
          now: CLAIM_NOW,
          workerInstanceId: WORKER_A,
          batchSize: 10,
          externalResultsEnabled: true,
          maxProcessingPerIssuer: 4,
        },
      );
      expect(claimed).toHaveLength(0);
    });

    it("does not claim rows whose exam binding is revoked", async () => {
      await setupRepo();
      const world = await createDeliveryWorld(db, {
        examBindingStatus: "revoked",
      });
      const seeded = await seedDelivery(db, world, {});

      const claimed = await repo.claimDue(
        { organizationId: world.orgId },
        {
          now: CLAIM_NOW,
          workerInstanceId: WORKER_A,
          batchSize: 10,
          externalResultsEnabled: true,
          maxProcessingPerIssuer: 4,
        },
      );
      expect(claimed).toHaveLength(0);
      const row = await findDeliveryById(db, seeded.id);
      expect(row!.status).toBe("pending");
      expect(row!.attemptCount).toBe(0);
    });

    it("does not claim rows whose identity binding is revoked", async () => {
      await setupRepo();
      const world = await createDeliveryWorld(db, {
        identityBindingStatus: "revoked",
      });
      const seeded = await seedDelivery(db, world, {});

      const claimed = await repo.claimDue(
        { organizationId: world.orgId },
        {
          now: CLAIM_NOW,
          workerInstanceId: WORKER_A,
          batchSize: 10,
          externalResultsEnabled: true,
          maxProcessingPerIssuer: 4,
        },
      );
      expect(claimed).toHaveLength(0);
      const row = await findDeliveryById(db, seeded.id);
      expect(row!.status).toBe("pending");
      expect(row!.attemptCount).toBe(0);
    });

    it("claims nothing when the deployment ceiling is false and leaves no trace", async () => {
      await setupRepo();
      const world = await createDeliveryWorld(db);
      const seeded = await seedDelivery(db, world, {});

      const claimed = await repo.claimDue(
        { organizationId: world.orgId },
        {
          now: CLAIM_NOW,
          workerInstanceId: WORKER_A,
          batchSize: 10,
          externalResultsEnabled: false,
          maxProcessingPerIssuer: 4,
        },
      );
      expect(claimed).toHaveLength(0);

      // Not claimed, not charged, not pushed into backoff.
      const row = await findDeliveryById(db, seeded.id);
      expect(row!.status).toBe("pending");
      expect(row!.attemptCount).toBe(0);
      expect(row!.nextAttemptAt).toBeNull();
      expect(row!.lockedAt).toBeNull();
      expect(row!.lockedBy).toBeNull();
    });

    it("enforces the per-issuer in-flight cap by filtering, without touching other issuers", async () => {
      await setupRepo();
      const world = await createDeliveryWorld(db);
      // A second fully-bound lane under the same org.
      const laneB = await createIssuer(db, world.orgId);
      await bindLane(db, world.orgId, world.examId, world.profileId, laneB);

      // Issuer A is already at its in-flight cap.
      await seedDelivery(db, world, { status: "processing", attemptNo: 2 });
      await seedDelivery(db, world, { status: "processing", attemptNo: 3 });
      const cappedRow = await seedDelivery(db, world, { attemptNo: 4 });
      const otherIssuerRow = await seedDelivery(db, world, {
        issuerId: laneB.issuerId,
        externalSubject: laneB.externalSubject,
        externalExamKey: laneB.externalExamKey,
      });

      const claimed = await repo.claimDue(
        { organizationId: world.orgId },
        {
          now: CLAIM_NOW,
          workerInstanceId: WORKER_A,
          batchSize: 10,
          externalResultsEnabled: true,
          maxProcessingPerIssuer: 2,
        },
      );

      // Only the other issuer's row moves; the capped issuer's row is not
      // claimed, not charged and not pushed into backoff (claim-side
      // filtering, not a per-issuer lock outside the row).
      expect(claimed).toHaveLength(1);
      expect(claimed[0]!.id).toBe(otherIssuerRow.id);

      const capped = await findDeliveryById(db, cappedRow.id);
      expect(capped!.status).toBe("pending");
      expect(capped!.attemptCount).toBe(0);
      expect(capped!.nextAttemptAt).toBeNull();
      expect(capped!.lockedAt).toBeNull();
      expect(capped!.lockedBy).toBeNull();
    });

    it("bounds one claim statement's per-issuer allocation so a stalled issuer cannot fill the batch", async () => {
      await setupRepo();
      const world = await createDeliveryWorld(db);
      // A second fully-bound lane under the same org, seeded AFTER issuer
      // A's backlog so A's rows sort strictly first by created_at (the
      // claim's ordering).
      const laneB = await createIssuer(db, world.orgId);
      await bindLane(db, world.orgId, world.examId, world.profileId, laneB);

      const baseAt = new Date("2026-06-30T10:00:00.000Z");
      for (const attemptNo of [1, 2, 3, 4]) {
        await seedDelivery(db, world, {
          attemptNo,
          createdAt: new Date(baseAt.getTime() + attemptNo * 1_000),
        });
      }
      const otherIssuerRow = await seedDelivery(db, world, {
        issuerId: laneB.issuerId,
        externalSubject: laneB.externalSubject,
        externalExamKey: laneB.externalExamKey,
        createdAt: new Date(baseAt.getTime() + 60_000),
      });

      const claimed = await repo.claimDue(
        { organizationId: world.orgId },
        {
          now: CLAIM_NOW,
          workerInstanceId: WORKER_A,
          batchSize: 4,
          externalResultsEnabled: true,
          maxProcessingPerIssuer: 2,
        },
      );

      // One statement cannot award the whole batch to a single issuer: A
      // holds at most its cap of this round (its two oldest rows) while B's
      // row still moves — a slow upstream hangs only its own quota
      // (ADR-031 :1658-1666, threat matrix row 25); it cannot monopolize
      // the loop's batch through the snapshot filter alone (the shipped
      // loop fully drains every batch before the next claim, so a
      // processing-only count is always 0 at claim time).
      const aClaimed = claimed.filter((row) => row.issuerId === world.issuerId);
      expect(aClaimed).toHaveLength(2);
      expect(
        aClaimed.map((row) => row.attemptNo).sort((x, y) => x - y),
      ).toEqual([1, 2]);
      // Claimed rows carry the claim-time charge.
      expect(aClaimed.every((row) => row.attemptCount === 1)).toBe(true);
      expect(claimed.find((row) => row.id === otherIssuerRow.id)).toBeDefined();

      // The over-quota rows stay pending, uncharged and without backoff —
      // claim-side filtering, not a per-issuer lock outside the row.
      for (const attemptNo of [3, 4]) {
        const left = await findDeliveryByIdentity(db, world, attemptNo);
        expect(left!.status).toBe("pending");
        expect(left!.attemptCount).toBe(0);
        expect(left!.nextAttemptAt).toBeNull();
        expect(left!.lockedAt).toBeNull();
        expect(left!.lockedBy).toBeNull();
      }
    });

    it("claims only non-terminal, unlocked rows", async () => {
      await setupRepo();
      const world = await createDeliveryWorld(db);
      const pending = await seedDelivery(db, world, { attemptNo: 1 });
      await seedDelivery(db, world, { status: "processing", attemptNo: 2 });
      await seedDelivery(db, world, { status: "sent", attemptNo: 3 });
      await seedDelivery(db, world, { status: "dead", attemptNo: 4 });
      await seedDelivery(db, world, {
        status: "cancelled",
        cancelReason: "exam_binding_revoked",
        attemptNo: 5,
      });

      const claimed = await repo.claimDue(
        { organizationId: world.orgId },
        {
          now: CLAIM_NOW,
          workerInstanceId: WORKER_A,
          batchSize: 10,
          externalResultsEnabled: true,
          maxProcessingPerIssuer: 8,
        },
      );
      expect(claimed).toHaveLength(1);
      expect(claimed[0]!.id).toBe(pending.id);
    });
  });

  describe("recoverAbandoned", () => {
    it("returns timed-out processing rows to pending and clears the lock", async () => {
      await setupRepo();
      const world = await createDeliveryWorld(db);
      const abandoned = await seedDelivery(db, world, {
        status: "processing",
        attemptCount: 3,
        lockedAt: new Date(CLAIM_NOW.getTime() - 61_000),
        lockedBy: "lost-worker",
      });

      const recovered = await repo.recoverAbandoned(
        { organizationId: world.orgId },
        CLAIM_NOW,
        60_000,
      );
      expect(recovered).toBe(1);

      const row = await findDeliveryById(db, abandoned.id);
      expect(row!.status).toBe("pending");
      expect(row!.lockedAt).toBeNull();
      expect(row!.lockedBy).toBeNull();
      // The charge taken by the lost claim is kept (at-least-once).
      expect(row!.attemptCount).toBe(3);
    });

    it("leaves fresh locks and non-processing rows alone", async () => {
      await setupRepo();
      const world = await createDeliveryWorld(db);
      const fresh = await seedDelivery(db, world, {
        status: "processing",
        attemptCount: 1,
        lockedAt: new Date(CLAIM_NOW.getTime() - 1_000),
        lockedBy: WORKER_A,
      });
      const pending = await seedDelivery(db, world, { attemptNo: 2 });

      const recovered = await repo.recoverAbandoned(
        { organizationId: world.orgId },
        CLAIM_NOW,
        60_000,
      );
      expect(recovered).toBe(0);

      const freshRow = await findDeliveryById(db, fresh.id);
      expect(freshRow!.status).toBe("processing");
      expect(freshRow!.lockedBy).toBe(WORKER_A);
      const pendingRow = await findDeliveryById(db, pending.id);
      expect(pendingRow!.status).toBe("pending");
    });
  });

  describe("fenced terminal transitions", () => {
    it("markSent finalizes a held row: sent, sentAt evidence, lock cleared", async () => {
      await setupRepo();
      const world = await createDeliveryWorld(db);
      const seeded = await seedDelivery(db, world, {
        status: "processing",
        attemptCount: 1,
        lockedBy: WORKER_A,
      });
      const sentAt = new Date("2026-07-01T00:00:10Z");

      const updated = await repo.markSent(
        { organizationId: world.orgId },
        seeded.id,
        { sentAt, lastStatusCode: 200 },
        WORKER_A,
      );
      expect(updated).not.toBeNull();
      expect(updated!.status).toBe("sent");
      expect(updated!.sentAt).toEqual(sentAt);
      expect(updated!.lastStatusCode).toBe(200);
      expect(updated!.lockedAt).toBeNull();
      expect(updated!.lockedBy).toBeNull();

      const row = await findDeliveryById(db, seeded.id);
      expect(row!.status).toBe("sent");
      expect(row!.sentAt).toEqual(sentAt);
    });

    it("markSent is fenced: a lost or absent lock returns null with zero side effects", async () => {
      await setupRepo();
      const world = await createDeliveryWorld(db);
      const held = await seedDelivery(db, world, {
        status: "processing",
        attemptCount: 1,
        lockedBy: WORKER_A,
      });
      const bystander = await seedDelivery(db, world, { attemptNo: 2 });

      const lost = await repo.markSent(
        { organizationId: world.orgId },
        held.id,
        { sentAt: CLAIM_NOW, lastStatusCode: 200 },
        WORKER_B,
      );
      expect(lost).toBeNull();

      const notHeld = await repo.markSent(
        { organizationId: world.orgId },
        bystander.id,
        { sentAt: CLAIM_NOW, lastStatusCode: 200 },
        WORKER_A,
      );
      expect(notHeld).toBeNull();

      const heldRow = await findDeliveryById(db, held.id);
      expect(heldRow!.status).toBe("processing");
      expect(heldRow!.lockedBy).toBe(WORKER_A);
      expect(heldRow!.sentAt).toBeNull();
      const bystanderRow = await findDeliveryById(db, bystander.id);
      expect(bystanderRow!.status).toBe("pending");
      expect(bystanderRow!.sentAt).toBeNull();
    });

    it("markRetryWait schedules the retry, records sanitized evidence and clears the lock", async () => {
      await setupRepo();
      const world = await createDeliveryWorld(db);
      const seeded = await seedDelivery(db, world, {
        status: "processing",
        attemptCount: 1,
        lockedBy: WORKER_A,
      });
      const nextAttemptAt = new Date(CLAIM_NOW.getTime() + 30_000);

      const updated = await repo.markRetryWait(
        { organizationId: world.orgId },
        seeded.id,
        { lastError: "upstream_5xx", nextAttemptAt, lastStatusCode: 503 },
        WORKER_A,
      );
      expect(updated).not.toBeNull();
      expect(updated!.status).toBe("retry_wait");
      expect(updated!.lastError).toBe("upstream_5xx");
      expect(updated!.lastStatusCode).toBe(503);
      expect(updated!.nextAttemptAt).toEqual(nextAttemptAt);
      expect(updated!.lockedAt).toBeNull();
      expect(updated!.lockedBy).toBeNull();
      // The claim-time charge stands; the fenced move does not re-charge.
      expect(updated!.attemptCount).toBe(1);
    });

    it("markRetryWait is fenced like markSent", async () => {
      await setupRepo();
      const world = await createDeliveryWorld(db);
      const held = await seedDelivery(db, world, {
        status: "processing",
        attemptCount: 1,
        lockedBy: WORKER_A,
      });
      const bystander = await seedDelivery(db, world, { attemptNo: 2 });

      expect(
        await repo.markRetryWait(
          { organizationId: world.orgId },
          held.id,
          {
            lastError: "upstream_5xx",
            nextAttemptAt: new Date(CLAIM_NOW.getTime() + 30_000),
            lastStatusCode: 503,
          },
          WORKER_B,
        ),
      ).toBeNull();
      expect(
        await repo.markRetryWait(
          { organizationId: world.orgId },
          bystander.id,
          {
            lastError: "upstream_5xx",
            nextAttemptAt: new Date(CLAIM_NOW.getTime() + 30_000),
            lastStatusCode: 503,
          },
          WORKER_A,
        ),
      ).toBeNull();

      const heldRow = await findDeliveryById(db, held.id);
      expect(heldRow!.status).toBe("processing");
      expect(heldRow!.lastError).toBeNull();
      const bystanderRow = await findDeliveryById(db, bystander.id);
      expect(bystanderRow!.status).toBe("pending");
      expect(bystanderRow!.lastError).toBeNull();
    });

    it("markDead runs on the caller's transaction and commits with it", async () => {
      await setupRepo();
      const world = await createDeliveryWorld(db);
      const seeded = await seedDelivery(db, world, {
        status: "processing",
        attemptCount: 24,
        lockedBy: WORKER_A,
      });

      await executeInTransaction(db, async (tx) => {
        const updated = await repo.markDead(
          tx,
          { organizationId: world.orgId },
          seeded.id,
          { lastError: "upstream_4xx", lastStatusCode: 410 },
          WORKER_A,
        );
        expect(updated).not.toBeNull();
        expect(updated!.status).toBe("dead");
        return updated;
      });

      const row = await findDeliveryById(db, seeded.id);
      expect(row!.status).toBe("dead");
      expect(row!.lastError).toBe("upstream_4xx");
      expect(row!.lastStatusCode).toBe(410);
      expect(row!.lockedAt).toBeNull();
      expect(row!.lockedBy).toBeNull();
    });

    it("markDead rolls back with the surrounding transaction (atomic audit composition)", async () => {
      await setupRepo();
      const world = await createDeliveryWorld(db);
      const seeded = await seedDelivery(db, world, {
        status: "processing",
        attemptCount: 24,
        lockedBy: WORKER_A,
      });

      // The caller's audit write failing (here: the injected sentinel after
      // the transition) must take the status transition back with it — D12
      // composes dead-lettering and its audit row in ONE transaction.
      await expect(
        executeInTransaction(db, async (tx) => {
          const updated = await repo.markDead(
            tx,
            { organizationId: world.orgId },
            seeded.id,
            { lastError: "upstream_5xx", lastStatusCode: 500 },
            WORKER_A,
          );
          expect(updated).not.toBeNull();
          throw new Error("injected audit failure");
        }),
      ).rejects.toThrow("injected audit failure");

      const row = await findDeliveryById(db, seeded.id);
      expect(row!.status).toBe("processing");
      expect(row!.lockedBy).toBe(WORKER_A);
      expect(row!.lastError).toBeNull();
    });

    it("markDead is fenced: a lost lock returns null and writes nothing", async () => {
      await setupRepo();
      const world = await createDeliveryWorld(db);
      const held = await seedDelivery(db, world, {
        status: "processing",
        attemptCount: 24,
        lockedBy: WORKER_A,
      });

      await executeInTransaction(db, async (tx) => {
        const updated = await repo.markDead(
          tx,
          { organizationId: world.orgId },
          held.id,
          { lastError: "upstream_5xx", lastStatusCode: 500 },
          WORKER_B,
        );
        expect(updated).toBeNull();
        return null;
      });

      const row = await findDeliveryById(db, held.id);
      expect(row!.status).toBe("processing");
      expect(row!.lockedBy).toBe(WORKER_A);
      expect(row!.lastError).toBeNull();
    });
  });

  describe("fenced in-flight dispositions (send-precheck found the basis gone)", () => {
    it("markCancelledFenced cancels a held row with the reason and clears the lock in the same statement", async () => {
      await setupRepo();
      const world = await createDeliveryWorld(db);
      const seeded = await seedDelivery(db, world, {
        status: "processing",
        attemptCount: 1,
        lockedBy: WORKER_A,
      });

      await executeInTransaction(db, async (tx) => {
        const updated = await repo.markCancelledFenced(
          tx,
          { organizationId: world.orgId },
          seeded.id,
          { cancelReason: "exam_binding_revoked" },
          WORKER_A,
        );
        expect(updated).not.toBeNull();
        expect(updated!.status).toBe("cancelled");
        expect(updated!.cancelReason).toBe("exam_binding_revoked");
        expect(updated!.lockedAt).toBeNull();
        expect(updated!.lockedBy).toBeNull();
        return updated;
      });

      const row = await findDeliveryById(db, seeded.id);
      expect(row!.status).toBe("cancelled");
      expect(row!.cancelReason).toBe("exam_binding_revoked");
      expect(row!.lockedAt).toBeNull();
      expect(row!.lockedBy).toBeNull();
      // The claim already consumed one attempt budget; the cancel keeps it.
      expect(row!.attemptCount).toBe(1);
    });

    it("markCancelledFenced accepts the identity-unbound reason too", async () => {
      await setupRepo();
      const world = await createDeliveryWorld(db);
      const seeded = await seedDelivery(db, world, {
        status: "processing",
        attemptCount: 1,
        lockedBy: WORKER_A,
      });

      await executeInTransaction(db, async (tx) => {
        const updated = await repo.markCancelledFenced(
          tx,
          { organizationId: world.orgId },
          seeded.id,
          { cancelReason: "identity_binding_unbound" },
          WORKER_A,
        );
        expect(updated).not.toBeNull();
        expect(updated!.cancelReason).toBe("identity_binding_unbound");
        return updated;
      });
    });

    it("markCancelledFenced is fenced and rolls back with the transaction", async () => {
      await setupRepo();
      const world = await createDeliveryWorld(db);
      const held = await seedDelivery(db, world, {
        status: "processing",
        attemptCount: 1,
        lockedBy: WORKER_A,
      });

      // Fenced failure: wrong worker ⇒ null, and the committed state is
      // untouched (no cancel, no lock mutation).
      await executeInTransaction(db, async (tx) => {
        const updated = await repo.markCancelledFenced(
          tx,
          { organizationId: world.orgId },
          held.id,
          { cancelReason: "exam_binding_revoked" },
          WORKER_B,
        );
        expect(updated).toBeNull();
        return null;
      });
      const untouched = await findDeliveryById(db, held.id);
      expect(untouched!.status).toBe("processing");
      expect(untouched!.lockedBy).toBe(WORKER_A);
      expect(untouched!.cancelReason).toBeNull();

      // Rollback injection: a successful fenced cancel is undone when the
      // caller's transaction (holding the composed audit row) fails.
      await expect(
        executeInTransaction(db, async (tx) => {
          const updated = await repo.markCancelledFenced(
            tx,
            { organizationId: world.orgId },
            held.id,
            { cancelReason: "exam_binding_revoked" },
            WORKER_A,
          );
          expect(updated).not.toBeNull();
          throw new Error("injected audit failure");
        }),
      ).rejects.toThrow("injected audit failure");

      const row = await findDeliveryById(db, held.id);
      expect(row!.status).toBe("processing");
      expect(row!.lockedBy).toBe(WORKER_A);
      expect(row!.cancelReason).toBeNull();
    });

    it("releaseFenced parks a row without a scheduled retry back to pending, keeping the claim charge", async () => {
      await setupRepo();
      const world = await createDeliveryWorld(db);
      const seeded = await seedDelivery(db, world, {});
      const claimed = await repo.claimDue(
        { organizationId: world.orgId },
        {
          now: CLAIM_NOW,
          workerInstanceId: WORKER_A,
          batchSize: 10,
          externalResultsEnabled: true,
          maxProcessingPerIssuer: 4,
        },
      );
      expect(claimed).toHaveLength(1);

      const released = await repo.releaseFenced(
        { organizationId: world.orgId },
        seeded.id,
        WORKER_A,
      );
      expect(released).not.toBeNull();
      expect(released!.status).toBe("pending");
      expect(released!.nextAttemptAt).toBeNull();
      expect(released!.lockedAt).toBeNull();
      expect(released!.lockedBy).toBeNull();
      // The attempt budget consumed by the claim is NOT refunded.
      expect(released!.attemptCount).toBe(1);

      const row = await findDeliveryById(db, seeded.id);
      expect(row!.status).toBe("pending");
      expect(row!.attemptCount).toBe(1);
    });

    it("releaseFenced re-parks a retry_wait row at its original next_attempt_at (no backoff bypass)", async () => {
      await setupRepo();
      const world = await createDeliveryWorld(db);
      const parkedUntil = new Date(CLAIM_NOW.getTime() + 900_000);
      // A held row that already carries a scheduled retry (a stale lock with
      // the pre-claim schedule): releasing must keep that exact schedule.
      const seeded = await seedDelivery(db, world, {
        status: "processing",
        attemptCount: 1,
        lockedAt: CLAIM_NOW,
        lockedBy: WORKER_A,
        nextAttemptAt: parkedUntil,
        lastError: "upstream_5xx",
      });

      const released = await repo.releaseFenced(
        { organizationId: world.orgId },
        seeded.id,
        WORKER_A,
      );
      expect(released).not.toBeNull();
      expect(released!.status).toBe("retry_wait");
      expect(released!.nextAttemptAt).toEqual(parkedUntil);
      expect(released!.lockedAt).toBeNull();
      expect(released!.lockedBy).toBeNull();

      // The untouched schedule still gates the next claim: before the
      // deadline nothing is claimed; at the deadline the row moves again.
      const beforeDeadline = await repo.claimDue(
        { organizationId: world.orgId },
        {
          now: new Date(parkedUntil.getTime() - 1_000),
          workerInstanceId: WORKER_B,
          batchSize: 10,
          externalResultsEnabled: true,
          maxProcessingPerIssuer: 4,
        },
      );
      expect(beforeDeadline).toHaveLength(0);
      const atDeadline = await repo.claimDue(
        { organizationId: world.orgId },
        {
          now: parkedUntil,
          workerInstanceId: WORKER_B,
          batchSize: 10,
          externalResultsEnabled: true,
          maxProcessingPerIssuer: 4,
        },
      );
      expect(atDeadline).toHaveLength(1);
      expect(atDeadline[0]!.id).toBe(seeded.id);
    });

    it("releaseFenced is fenced: a lost lock returns null with zero side effects", async () => {
      await setupRepo();
      const world = await createDeliveryWorld(db);
      const held = await seedDelivery(db, world, {
        status: "processing",
        attemptCount: 1,
        lockedBy: WORKER_A,
      });

      const lost = await repo.releaseFenced(
        { organizationId: world.orgId },
        held.id,
        WORKER_B,
      );
      expect(lost).toBeNull();

      const row = await findDeliveryById(db, held.id);
      expect(row!.status).toBe("processing");
      expect(row!.lockedBy).toBe(WORKER_A);
      expect(row!.attemptCount).toBe(1);
    });
  });

  describe("classifyAndDispose (unclaimed rows, pre-claim sweep)", () => {
    it("cancels rows whose exam binding is gone and reports them for the round's audit", async () => {
      await setupRepo();
      const world = await createDeliveryWorld(db, {
        examBindingStatus: "revoked",
      });
      const pending = await seedDelivery(db, world, { attemptNo: 1 });
      const retrying = await seedDelivery(db, world, {
        status: "retry_wait",
        attemptNo: 2,
        attemptCount: 1,
        nextAttemptAt: new Date(CLAIM_NOW.getTime() + 60_000),
        lastError: "upstream_5xx",
      });

      const dispositions = await executeInTransaction(db, (tx) =>
        repo.classifyAndDispose(
          tx,
          { organizationId: world.orgId },
          {
            externalResultsEnabled: true,
          },
        ),
      );

      expect(dispositions).toHaveLength(2);
      const byId = new Map(dispositions.map((d) => [d.deliveryId, d]));
      const pendingDisposition = byId.get(pending.id);
      expect(pendingDisposition).toBeDefined();
      expect(pendingDisposition!.cancelReason).toBe("exam_binding_revoked");
      expect(pendingDisposition!.issuerId).toBe(world.issuerId);
      const retryDisposition = byId.get(retrying.id);
      expect(retryDisposition).toBeDefined();
      expect(retryDisposition!.cancelReason).toBe("exam_binding_revoked");

      const pendingRow = await findDeliveryById(db, pending.id);
      expect(pendingRow!.status).toBe("cancelled");
      expect(pendingRow!.cancelReason).toBe("exam_binding_revoked");
      expect(pendingRow!.lockedAt).toBeNull();
      expect(pendingRow!.lockedBy).toBeNull();
      const retryRow = await findDeliveryById(db, retrying.id);
      expect(retryRow!.status).toBe("cancelled");
      expect(retryRow!.cancelReason).toBe("exam_binding_revoked");
    });

    it("cancels rows whose identity binding is unbound", async () => {
      await setupRepo();
      const world = await createDeliveryWorld(db, {
        identityBindingStatus: "revoked",
      });
      const seeded = await seedDelivery(db, world, {});

      const dispositions = await executeInTransaction(db, (tx) =>
        repo.classifyAndDispose(
          tx,
          { organizationId: world.orgId },
          {
            externalResultsEnabled: true,
          },
        ),
      );

      expect(dispositions).toHaveLength(1);
      expect(dispositions[0]!.deliveryId).toBe(seeded.id);
      expect(dispositions[0]!.cancelReason).toBe("identity_binding_unbound");

      const row = await findDeliveryById(db, seeded.id);
      expect(row!.status).toBe("cancelled");
      expect(row!.cancelReason).toBe("identity_binding_unbound");
    });

    it("pauses — keeps the row's state — for a disabled issuer, a cleared webhook and a withdrawn ceiling", async () => {
      await setupRepo();
      const disabledIssuerWorld = await createDeliveryWorld(db, {
        status: "disabled",
      });
      const noWebhookWorld = await createDeliveryWorld(db, {
        webhookEndpointUrl: null,
      });
      const ceilingWorld = await createDeliveryWorld(db);
      const disabledRow = await seedDelivery(db, disabledIssuerWorld, {});
      const noWebhookRow = await seedDelivery(db, noWebhookWorld, {});
      const ceilingRow = await seedDelivery(db, ceilingWorld, {});

      for (const world of [disabledIssuerWorld, noWebhookWorld]) {
        const dispositions = await executeInTransaction(db, (tx) =>
          repo.classifyAndDispose(
            tx,
            { organizationId: world.orgId },
            {
              externalResultsEnabled: true,
            },
          ),
        );
        expect(dispositions).toHaveLength(0);
      }
      const ceilingDispositions = await executeInTransaction(db, (tx) =>
        repo.classifyAndDispose(
          tx,
          { organizationId: ceilingWorld.orgId },
          {
            externalResultsEnabled: false,
          },
        ),
      );
      expect(ceilingDispositions).toHaveLength(0);

      // Pause means: exactly the state the row already had — recoverable.
      const disabled = await findDeliveryById(db, disabledRow.id);
      expect(disabled!.status).toBe("pending");
      expect(disabled!.cancelReason).toBeNull();
      const noWebhook = await findDeliveryById(db, noWebhookRow.id);
      expect(noWebhook!.status).toBe("pending");
      expect(noWebhook!.cancelReason).toBeNull();
      const ceiling = await findDeliveryById(db, ceilingRow.id);
      expect(ceiling!.status).toBe("pending");
      expect(ceiling!.cancelReason).toBeNull();
    });

    it("never touches held or terminal rows, even with the authorization basis gone", async () => {
      await setupRepo();
      const world = await createDeliveryWorld(db, {
        examBindingStatus: "revoked",
      });
      const held = await seedDelivery(db, world, {
        status: "processing",
        attemptCount: 1,
        lockedBy: WORKER_A,
      });
      const alreadyCancelled = await seedDelivery(db, world, {
        status: "cancelled",
        cancelReason: "exam_binding_revoked",
        attemptNo: 2,
      });
      const sent = await seedDelivery(db, world, {
        status: "sent",
        attemptNo: 3,
        sentAt: CLAIM_NOW,
      });
      const dead = await seedDelivery(db, world, {
        status: "dead",
        attemptNo: 4,
        lastError: "upstream_410",
      });

      const dispositions = await executeInTransaction(db, (tx) =>
        repo.classifyAndDispose(
          tx,
          { organizationId: world.orgId },
          {
            externalResultsEnabled: true,
          },
        ),
      );
      expect(dispositions).toHaveLength(0);

      const heldRow = await findDeliveryById(db, held.id);
      expect(heldRow!.status).toBe("processing");
      expect(heldRow!.lockedBy).toBe(WORKER_A);
      const cancelledRow = await findDeliveryById(db, alreadyCancelled.id);
      expect(cancelledRow!.status).toBe("cancelled");
      expect(cancelledRow!.cancelReason).toBe("exam_binding_revoked");
      expect((await findDeliveryById(db, sent.id))!.status).toBe("sent");
      expect((await findDeliveryById(db, dead.id))!.status).toBe("dead");
    });

    it("rolls the cancellations back with the surrounding transaction", async () => {
      await setupRepo();
      const world = await createDeliveryWorld(db, {
        examBindingStatus: "revoked",
      });
      const seeded = await seedDelivery(db, world, {});

      await expect(
        executeInTransaction(db, async (tx) => {
          const dispositions = await repo.classifyAndDispose(
            tx,
            { organizationId: world.orgId },
            { externalResultsEnabled: true },
          );
          expect(dispositions).toHaveLength(1);
          throw new Error("injected audit failure");
        }),
      ).rejects.toThrow("injected audit failure");

      const row = await findDeliveryById(db, seeded.id);
      expect(row!.status).toBe("pending");
      expect(row!.cancelReason).toBeNull();
    });
  });
  describe("listDeliveries (controlled diagnostic read face, D8.4, #645 C5.8)", () => {
    it("lists the tenant's rows with issuer/status filters and never carries the payload snapshot", async () => {
      const repo = await setupRepo();
      const world = await createDeliveryWorld(db);
      const secondIssuer = await createIssuer(db, world.orgId);
      // Distinct createdAt stamps pin the newest-first window ordering below.
      const dead = await seedDelivery(db, world, {
        status: "dead",
        attemptCount: 24,
        payload: { marker: "repo-list-secret-payload" },
        createdAt: new Date("2026-06-01T00:00:03Z"),
      });
      const pending = await seedDelivery(db, world, {
        status: "pending",
        attemptNo: 2,
        createdAt: new Date("2026-06-01T00:00:02Z"),
      });
      const secondIssuerRow = await seedDelivery(db, world, {
        issuerId: secondIssuer.issuerId,
        externalSubject: secondIssuer.externalSubject,
        externalExamKey: secondIssuer.externalExamKey,
        status: "dead",
        createdAt: new Date("2026-06-01T00:00:01Z"),
      });
      const otherOrg = await createDeliveryWorld(db);

      const ctx = { organizationId: world.orgId };

      // Unfiltered: every row of THIS org, none of the other org's.
      const all = await repo.listDeliveries(ctx);
      expect(all.map((row) => row.id).sort()).toEqual(
        [dead.id, pending.id, secondIssuerRow.id].sort(),
      );

      // status filter: the dead-letter view (D8.4 死信可见).
      const deadOnly = await repo.listDeliveries(ctx, { status: "dead" });
      expect(deadOnly.map((row) => row.id).sort()).toEqual(
        [dead.id, secondIssuerRow.id].sort(),
      );

      // issuer filter.
      const issuerRows = await repo.listDeliveries(ctx, {
        issuerId: secondIssuer.issuerId,
      });
      expect(issuerRows.map((row) => row.id)).toEqual([secondIssuerRow.id]);

      // The projection is CONTROLLED: the immutable payload snapshot is never
      // part of the diagnostic read face (the route cannot leak what the repo
      // does not return).
      for (const row of all) {
        expect(row).not.toHaveProperty("payload");
      }

      // Org scoping: the other org's rows are invisible.
      const otherOrgRows = await repo.listDeliveries({
        organizationId: otherOrg.orgId,
      });
      expect(otherOrgRows.map((row) => row.id)).not.toContain(dead.id);
    });

    it("bounds the read to a newest-first window (default and hard cap 100)", async () => {
      const repo = await setupRepo();
      const world = await createDeliveryWorld(db);
      const secondIssuer = await createIssuer(db, world.orgId);
      const newest = await seedDelivery(db, world, {
        status: "dead",
        createdAt: new Date("2026-06-01T00:00:03Z"),
      });
      const middle = await seedDelivery(db, world, {
        status: "pending",
        attemptNo: 2,
        createdAt: new Date("2026-06-01T00:00:02Z"),
      });
      await seedDelivery(db, world, {
        issuerId: secondIssuer.issuerId,
        externalSubject: secondIssuer.externalSubject,
        externalExamKey: secondIssuer.externalExamKey,
        status: "dead",
        createdAt: new Date("2026-06-01T00:00:01Z"),
      });

      const ctx = { organizationId: world.orgId };

      // limit windows the NEWEST rows first (createdAt DESC ordering).
      const windowed = await repo.listDeliveries(ctx, { limit: 2 });
      expect(windowed.map((row) => row.id)).toEqual([newest.id, middle.id]);

      // The cap clamps oversized caller values instead of serializing the
      // whole table (auditLogRepo.listFiltered discipline); the default
      // window covers a small org without an explicit limit (proved by the
      // unfiltered call in the case above).
      const clamped = await repo.listDeliveries(ctx, { limit: 1_000 });
      expect(clamped).toHaveLength(3);
    });
  });
});

/**
 * Ownership proofs on genuinely independent PostgreSQL connections: a row
 * locked by an uncommitted transaction has exactly ONE claimDue holder
 * (Acceptance 10). The contract import comes first here too (see the
 * PROTOCOL note at the top of this file).
 */
describe("externalResultOutboxRepo — SKIP LOCKED with independent connections", () => {
  let iso: IsolatedTestDb | undefined;
  let connA: DatabaseConnection | undefined;
  let connB: DatabaseConnection | undefined;
  let connections:
    | Promise<{ a: DatabaseConnection; b: DatabaseConnection }>
    | undefined;

  async function setupRepos(): Promise<{
    repoA: ExternalResultOutboxRepo;
    repoB: ExternalResultOutboxRepo;
    connA: DatabaseConnection;
    connB: DatabaseConnection;
  }> {
    const mod = await import("./externalResultOutboxRepo.js");
    connections ??= (async () => {
      const isolated = await setupIsolatedTestDb({
        namespace: "db-external-result-concurrency",
      });
      iso = isolated;
      // Two independent single-connection pools against the same isolated
      // schema; migrate once — both connections share it.
      const a = await createDatabase(isolated.databaseUrl, isolated.schemaName);
      const b = await createDatabase(isolated.databaseUrl, isolated.schemaName);
      await migratePostgres(a.db, { migrationsSchema: isolated.schemaName });
      connA = a;
      connB = b;
      return { a, b };
    })();
    const { a, b } = await connections;
    return {
      connA: a,
      connB: b,
      repoA: mod.createExternalResultOutboxRepo(a.db),
      repoB: mod.createExternalResultOutboxRepo(b.db),
    };
  }

  afterAll(async () => {
    try {
      await connA?.sql.end();
    } catch {
      /* ignore */
    }
    try {
      await connB?.sql.end();
    } catch {
      /* ignore */
    }
    await iso?.cleanup();
  }, 30_000);

  it("connections use distinct PostgreSQL backends", async () => {
    const { connA, connB } = await setupRepos();
    const rowA = (
      await connA.sql<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`
    )[0];
    const rowB = (
      await connB.sql<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`
    )[0];
    expect(rowA).toBeDefined();
    expect(rowB).toBeDefined();
    expect(rowA!.pid).not.toBe(rowB!.pid);
  });

  it("claimDue yields exactly one holder while another connection holds the row", async () => {
    const { connA, repoB } = await setupRepos();
    const world = await createDeliveryWorld(connA.db);
    const seeded = await seedDelivery(connA.db, world, {});

    // Connection A: hold the row with an uncommitted FOR UPDATE lock.
    const lockAcquired = deferred();
    const releaseLock = deferred();

    const lockHolder = (async () => {
      await connA.sql`BEGIN`;
      await connA.sql`
        SELECT id FROM external_result_outbox
        WHERE organization_id = ${world.orgId} AND id = ${seeded.id}
        FOR UPDATE
      `;
      lockAcquired.resolve();
      await releaseLock.promise;
      await connA.sql`ROLLBACK`;
    })();

    try {
      await lockAcquired.promise;

      // Connection B must skip the locked row without blocking — the row
      // keeps exactly one holder (the uncommitted transaction on A).
      const claimedWhileLocked = await withTimeout(
        repoB.claimDue(
          { organizationId: world.orgId },
          {
            now: CLAIM_NOW,
            workerInstanceId: WORKER_B,
            batchSize: 10,
            externalResultsEnabled: true,
            maxProcessingPerIssuer: 4,
          },
        ),
        5000,
      );
      expect(claimedWhileLocked).toHaveLength(0);
    } finally {
      releaseLock.resolve();
      await lockHolder;
    }

    // After A rolls back, the row is claimable again — by exactly one worker.
    const claimed = await repoB.claimDue(
      { organizationId: world.orgId },
      {
        now: CLAIM_NOW,
        workerInstanceId: WORKER_B,
        batchSize: 10,
        externalResultsEnabled: true,
        maxProcessingPerIssuer: 4,
      },
    );
    expect(claimed).toHaveLength(1);
    expect(claimed[0]!.id).toBe(seeded.id);
    expect(claimed[0]!.status).toBe("processing");
    expect(claimed[0]!.lockedBy).toBe(WORKER_B);
    expect(claimed[0]!.attemptCount).toBe(1);
  });
});
