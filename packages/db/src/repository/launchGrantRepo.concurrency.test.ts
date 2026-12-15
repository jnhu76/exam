import { randomUUID } from "node:crypto";
import type { RequestContext } from "@exam/domain";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createDatabase } from "../database.js";
import { schema } from "../schema/pg.js";
import { getWorkerScopedTestDb } from "../testDb.js";
import { executeInTransaction, type Database } from "../types.js";
import {
  createLaunchGrantRepo,
  LaunchGrantReplayConflict,
} from "./launchGrantRepo.js";
import { createExternalIssuerRepo } from "./externalIssuerRepo.js";
import { createExternalIdentityBindingRepo } from "./externalIdentityBindingRepo.js";

/**
 * LaunchGrant storage under REAL concurrency (ADR-031 D7/D6/D3.3, #645,
 * migration 0056) — plus the READ COMMITTED re-read visibility primitive the
 * federated write paths rely on.
 *
 * OWNERSHIP/PROTOCOL (D7): launch_grants is the single replay-control
 * authority. UNIQUE (issuer_id, jti) arbitrates atomically at the database —
 * a concurrent or repeated replay has exactly one winner and the loser ends
 * in the NAMED non-retryable replay conflict (no retry, no translated
 * generic conflict), and its whole transaction rolls back so no session or
 * profile side effect survives. Rows are insert-only evidence: the only
 * in-transaction update is pinning `candidate_profile_id` (the JIT exception,
 * D7). Time columns follow the P5 ruling: `iat`/`expires_at` mirror the
 * token's own claims verbatim, `consumed_at` is the server receive time —
 * expiry is judged at verification time (D4.1), never from a stored derived
 * value such as consumed_at + 300s.
 *
 * The RC primitive is the shared premise of launch convergence, the D3.3
 * batch revoke and bind visibility: a transaction that (re-)acquires the
 * issuer/exam row lock under explicit READ COMMITTED sees rows a concurrent
 * transaction committed while it held or waited on that lock. REPEATABLE READ
 * (the executeInTransaction default) does NOT — each federated write
 * transaction must therefore opt into READ COMMITTED explicitly.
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
let connectionA: Awaited<ReturnType<typeof createDatabase>>;
let connectionB: Awaited<ReturnType<typeof createDatabase>>;
let orgId: string;
let examId: string;
let issuerId: string;
let ctx: RequestContext;

const repo = () => createLaunchGrantRepo(db);
const digest = () => randomUUID().replace(/-/g, "").repeat(2).slice(0, 64);

async function createProfile(
  source: "provisional" | "federated",
): Promise<string> {
  const id = randomUUID();
  const now = new Date();
  await db.insert(schema.candidateProfiles).values({
    id,
    organizationId: orgId,
    userId: null,
    fields: {},
    source: source as never,
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

async function insertGrant(input: {
  issuerId: string;
  jti: string;
  externalSubject: string;
  externalExamKey: string;
  examId: string;
  iat?: Date;
  expiresAt?: Date;
  consumedAt?: Date;
}): Promise<string> {
  const now = new Date();
  const id = randomUUID();
  await db.insert(schema.launchGrants).values({
    id,
    organizationId: orgId,
    issuerId: input.issuerId,
    jti: input.jti,
    externalSubject: input.externalSubject,
    externalExamKey: input.externalExamKey,
    examId: input.examId,
    candidateProfileId: null,
    iat: input.iat ?? now,
    expiresAt: input.expiresAt ?? new Date(now.getTime() + 300_000),
    consumedAt: input.consumedAt ?? now,
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

async function insertFederatedSession(input: {
  grantId: string;
  candidateProfileId: string;
  revokedAt?: Date | null;
}): Promise<string> {
  const now = new Date();
  const id = randomUUID();
  await db.insert(schema.admissionSessions).values({
    id,
    organizationId: orgId,
    examId,
    rosterEntryId: null,
    candidateProfileId: input.candidateProfileId,
    tokenDigest: digest(),
    issuedAt: now,
    expiresAt: new Date(now.getTime() + 3_600_000),
    revokedAt: input.revokedAt ?? null,
    createdByCredentialId: null,
    launchGrantId: input.grantId,
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

beforeAll(async () => {
  const isolated = await getWorkerScopedTestDb();
  db = isolated.db;
  cleanup = isolated.cleanup;
  connectionA = await createDatabase(isolated.databaseUrl, isolated.schemaName);
  connectionB = await createDatabase(isolated.databaseUrl, isolated.schemaName);

  const now = new Date();
  orgId = randomUUID();
  await db.insert(schema.organizations).values({
    id: orgId,
    name: "Launch Grant Org",
    displayName: "Launch Grant Org",
    slug: `lg-${orgId.slice(0, 8)}`,
    createdAt: now,
    updatedAt: now,
  });

  const courseId = randomUUID();
  await db.insert(schema.courses).values({
    id: courseId,
    organizationId: orgId,
    name: "Launch Grant Course",
    code: `lg-${courseId.slice(0, 4)}`,
    description: "",
    createdAt: now,
    updatedAt: now,
  });
  examId = randomUUID();
  await db.insert(schema.exams).values({
    id: examId,
    organizationId: orgId,
    title: "Launch Grant Exam",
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

  issuerId = randomUUID();
  await db.insert(schema.externalIssuers).values({
    id: issuerId,
    organizationId: orgId,
    issuerKey: "https://launch.example.com",
    displayName: "Launch issuer",
    algorithm: "RS256",
    publicKey: "-----BEGIN PUBLIC KEY-----\nlaunch\n-----END PUBLIC KEY-----",
    keyFingerprint: randomUUID().replace(/-/g, "").repeat(2),
    status: "enabled",
    createdAt: now,
    updatedAt: now,
  });
  ctx = createContext(orgId);
}, 120_000);

afterAll(async () => {
  await connectionA.sql.end();
  await connectionB.sql.end();
  await cleanup?.();
}, 30_000);

describe("launchGrantRepo (0056)", () => {
  it("records the token's own claims verbatim and the server receive time — never a derived value", async () => {
    // P5: iat/expires_at mirror the token claims; consumed_at is the server
    // receive time. The token's exp−iat TTL (≤300s) is verification-time
    // business (D4.1) and must not leak into stored columns as, e.g.,
    // consumed_at + 300s.
    const tokenIat = new Date(Date.now() - 120_000);
    const tokenExp = new Date(tokenIat.getTime() + 240_000);
    const receivedAt = new Date();

    const grant = await repo().insert(ctx, {
      issuerId,
      jti: `jti-claims-${randomUUID()}`,
      externalSubject: "subject-claims",
      externalExamKey: "CLAIMS-EXAM",
      examId,
      iat: tokenIat,
      expiresAt: tokenExp,
      consumedAt: receivedAt,
    });

    expect(grant.candidateProfileId).toBeNull();
    expect(grant.iat.getTime()).toBe(tokenIat.getTime());
    expect(grant.expiresAt.getTime()).toBe(tokenExp.getTime());
    expect(grant.consumedAt.getTime()).toBe(receivedAt.getTime());
    // Negative against the derived-value failure mode: expires_at is the
    // token claim, not consumed_at + any fixed window.
    expect(grant.expiresAt.getTime()).not.toBe(
      grant.consumedAt.getTime() + 300_000,
    );
  });

  it("ends a committed replay of the same (issuer, jti) in the named replay conflict", async () => {
    const jti = `jti-replay-${randomUUID()}`;
    const now = new Date();
    await repo().insert(ctx, {
      issuerId,
      jti,
      externalSubject: "subject-replay",
      externalExamKey: "REPLAY-EXAM",
      examId,
      iat: now,
      expiresAt: new Date(now.getTime() + 240_000),
      consumedAt: now,
    });

    const rejected = await repo()
      .insert(ctx, {
        issuerId,
        jti,
        externalSubject: "subject-replay",
        externalExamKey: "REPLAY-EXAM",
        examId,
        iat: now,
        expiresAt: new Date(now.getTime() + 240_000),
        consumedAt: new Date(),
      })
      .then(
        () => null,
        (err) => err,
      );
    expect(rejected).toBeInstanceOf(LaunchGrantReplayConflict);
    expect(pgCode(rejected)).toBe("23505");

    // A different jti under the same issuer is a fresh grant, not a replay.
    const otherJti = await repo().insert(ctx, {
      issuerId,
      jti: `${jti}-second`,
      externalSubject: "subject-replay",
      externalExamKey: "REPLAY-EXAM",
      examId,
      iat: now,
      expiresAt: new Date(now.getTime() + 240_000),
      consumedAt: now,
    });
    expect(otherJti.id).toBeTruthy();
  });

  it("converges concurrent replays on exactly one winner and rolls the loser's whole transaction back", async () => {
    const jti = `jti-race-${randomUUID()}`;
    const now = new Date();
    // Pre-generated identity markers: each racer writes a profile row BEFORE
    // the grant insert, so the rollback proof has a named row to look for.
    const profileIdByRacer = {
      a: randomUUID(),
      b: randomUUID(),
    } as const;

    let readyCount = 0;
    let signalReady!: () => void;
    const bothReady = new Promise<void>((resolve) => {
      signalReady = resolve;
    });

    // The race composes the D7 shape: the grant insert is the transaction's
    // first write and the replay conflict must abort EVERYTHING the losing
    // transaction wrote.
    const launch = (connection: typeof connectionA, profileId: string) =>
      executeInTransaction(connection.db, async (tx) => {
        readyCount += 1;
        if (readyCount === 2) signalReady();
        await bothReady;

        await tx.insert(schema.candidateProfiles).values({
          id: profileId,
          organizationId: orgId,
          userId: null,
          fields: {},
          source: "provisional",
          createdAt: now,
          updatedAt: now,
        });

        return createLaunchGrantRepo(tx).insert(ctx, {
          issuerId,
          jti,
          externalSubject: "subject-race",
          externalExamKey: "RACE-EXAM",
          examId,
          iat: now,
          expiresAt: new Date(now.getTime() + 240_000),
          consumedAt: now,
        });
      });

    const [first, second] = await Promise.all([
      launch(connectionA, profileIdByRacer.a).then(
        (grant) => ({
          outcome: "won" as const,
          profileId: profileIdByRacer.a,
          grant,
        }),
        (err) => ({
          outcome: "lost" as const,
          profileId: profileIdByRacer.a,
          err,
        }),
      ),
      launch(connectionB, profileIdByRacer.b).then(
        (grant) => ({
          outcome: "won" as const,
          profileId: profileIdByRacer.b,
          grant,
        }),
        (err) => ({
          outcome: "lost" as const,
          profileId: profileIdByRacer.b,
          err,
        }),
      ),
    ]);

    const outcomes = [first, second];
    const winners = outcomes.filter((r) => r.outcome === "won");
    expect(winners).toHaveLength(1);
    const loser = outcomes.find((r) => r.outcome === "lost")!;
    expect(loser.err).toBeInstanceOf(LaunchGrantReplayConflict);

    // Exactly one evidence row survives.
    const grants = await db
      .select()
      .from(schema.launchGrants)
      .where(eq(schema.launchGrants.jti, jti));
    expect(grants).toHaveLength(1);

    // Whole-transaction rollback: the winner's profile write committed; the
    // loser's pre-insert profile write is gone with its transaction — no
    // half-applied replay survives.
    const survivingProfiles = await db
      .select({ id: schema.candidateProfiles.id })
      .from(schema.candidateProfiles);
    const raceProfileIds = survivingProfiles
      .map((row) => row.id)
      .filter((id) => id === profileIdByRacer.a || id === profileIdByRacer.b);
    expect(raceProfileIds).toEqual([winners[0]!.profileId]);
  }, 30_000);

  it("pins candidate_profile_id inside the same transaction — the row's only update", async () => {
    const profileId = await createProfile("federated");
    const now = new Date();

    const grant = await executeInTransaction(db, async (tx) => {
      const grantRepo = createLaunchGrantRepo(tx);
      const inserted = await grantRepo.insert(ctx, {
        issuerId,
        jti: `jti-pin-${randomUUID()}`,
        externalSubject: "subject-pin",
        externalExamKey: "PIN-EXAM",
        examId,
        iat: now,
        expiresAt: new Date(now.getTime() + 240_000),
        consumedAt: now,
      });
      expect(inserted.candidateProfileId).toBeNull();
      await grantRepo.pinCandidateProfile(ctx, {
        grantId: inserted.id,
        candidateProfileId: profileId,
        now,
      });
      return inserted;
    });

    const rows = await db
      .select()
      .from(schema.launchGrants)
      .where(eq(schema.launchGrants.id, grant.id));
    expect(rows[0]!.candidateProfileId).toBe(profileId);
  });

  it("lists the issuer's live federated sessions for the disable-time batch revoke", async () => {
    const otherIssuerId = randomUUID();
    const now = new Date();
    await db.insert(schema.externalIssuers).values({
      id: otherIssuerId,
      organizationId: orgId,
      issuerKey: "https://launch-other.example.com",
      displayName: "Other launch issuer",
      algorithm: "RS256",
      publicKey: "-----BEGIN PUBLIC KEY-----\nother\n-----END PUBLIC KEY-----",
      keyFingerprint: randomUUID().replace(/-/g, "").repeat(2),
      status: "enabled",
      createdAt: now,
      updatedAt: now,
    });

    const liveProfile = await createProfile("federated");
    const revokedProfile = await createProfile("federated");
    const foreignProfile = await createProfile("federated");

    const liveGrantId = await insertGrant({
      issuerId,
      jti: `jti-live-${randomUUID()}`,
      externalSubject: "subject-live",
      externalExamKey: "LIVE-EXAM",
      examId,
    });
    const liveSessionId = await insertFederatedSession({
      grantId: liveGrantId,
      candidateProfileId: liveProfile,
    });

    // Revoked session under the same issuer: already handled, must not come
    // back for the batch revoke.
    const revokedGrantId = await insertGrant({
      issuerId,
      jti: `jti-revoked-${randomUUID()}`,
      externalSubject: "subject-revoked",
      externalExamKey: "REVOKED-EXAM",
      examId,
    });
    await insertFederatedSession({
      grantId: revokedGrantId,
      candidateProfileId: revokedProfile,
      revokedAt: new Date(),
    });

    // Another issuer's live session is not this disable command's target.
    const foreignGrantId = await insertGrant({
      issuerId: otherIssuerId,
      jti: `jti-foreign-${randomUUID()}`,
      externalSubject: "subject-foreign",
      externalExamKey: "FOREIGN-EXAM",
      examId,
    });
    await insertFederatedSession({
      grantId: foreignGrantId,
      candidateProfileId: foreignProfile,
    });

    const sessionIds = await repo().listActiveSessionIdsByIssuerId(
      ctx,
      issuerId,
    );
    expect(sessionIds).toEqual([liveSessionId]);
  });

  it("re-reads an identity binding committed under the held issuer lock only under READ COMMITTED", async () => {
    const bindingIssuerId = randomUUID();
    const now = new Date();
    await db.insert(schema.externalIssuers).values({
      id: bindingIssuerId,
      organizationId: orgId,
      issuerKey: "https://rc-primitive.example.com",
      displayName: "RC primitive issuer",
      algorithm: "RS256",
      publicKey: "-----BEGIN PUBLIC KEY-----\nrc\n-----END PUBLIC KEY-----",
      keyFingerprint: randomUUID().replace(/-/g, "").repeat(2),
      status: "enabled",
      createdAt: now,
      updatedAt: now,
    });
    const boundProfileId = await createProfile("federated");

    let commitBinding!: () => void;
    const holdForConcurrentCommit = new Promise<void>((resolve) => {
      commitBinding = resolve;
    });
    let issuerLockTaken!: () => void;
    const lockTaken = new Promise<void>((resolve) => {
      issuerLockTaken = resolve;
    });

    // TX1 takes the issuer row lock — the serialization point every
    // federated path takes first — and writes the identity binding INSIDE
    // its own transaction (the D7 launch shape), committing while TX2 waits
    // on that lock.
    const lockHolder = executeInTransaction(
      connectionA.db,
      async (tx) => {
        const issuer = await createExternalIssuerRepo(tx).findByIdForUpdate(
          ctx,
          bindingIssuerId,
        );
        expect(issuer?.id).toBe(bindingIssuerId);
        issuerLockTaken();
        await holdForConcurrentCommit;
        return createExternalIdentityBindingRepo(tx).create(ctx, {
          issuerId: bindingIssuerId,
          externalSubject: "subject-rc",
          candidateProfileId: boundProfileId,
          origin: "jit",
          createdBy: null,
        });
      },
      { isolationLevel: "read committed" },
    );
    await lockTaken;

    let snapshotTaken!: () => void;
    const beforeCommit = new Promise<void>((resolve) => {
      snapshotTaken = resolve;
    });
    let sendReaderToLock!: () => void;
    const readerGate = new Promise<void>((resolve) => {
      sendReaderToLock = resolve;
    });

    // TX2 establishes its snapshot BEFORE the concurrent commit, then
    // re-acquires the issuer lock and re-reads. Under READ COMMITTED the
    // re-read must observe the committed binding; REPEATABLE READ would not.
    const reReader = executeInTransaction(
      connectionB.db,
      async (tx) => {
        const bindingTx = createExternalIdentityBindingRepo(tx);
        const before = await bindingTx.findActiveByIssuerAndSubject(
          ctx,
          bindingIssuerId,
          "subject-rc",
        );
        expect(before).toBeNull();
        snapshotTaken();
        await readerGate;

        await createExternalIssuerRepo(tx).findByIdForUpdate(
          ctx,
          bindingIssuerId,
        );
        return bindingTx.findActiveByIssuerAndSubject(
          ctx,
          bindingIssuerId,
          "subject-rc",
        );
      },
      { isolationLevel: "read committed" },
    );

    // TX2's pre-commit snapshot is on record. Send TX2 to the issuer lock
    // (it queues behind TX1), then let TX1 write and commit the binding —
    // exactly while TX2 is waiting on that lock.
    await beforeCommit;
    sendReaderToLock();
    commitBinding();

    const after = await reReader;
    expect(after?.candidateProfileId).toBe(boundProfileId);
    await lockHolder;
  }, 30_000);
});
