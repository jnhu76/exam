import { randomUUID } from "node:crypto";
import type { RequestContext } from "@exam/domain";
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { getWorkerScopedTestDb } from "../testDb.js";
import { schema } from "../schema/pg.js";
import { createExamRosterRepo } from "./examRosterRepo.js";
import { createAdmissionCredentialRepo } from "./admissionCredentialRepo.js";
import { createAdmissionSessionRepo } from "./admissionSessionRepo.js";
import { eq } from "drizzle-orm";
import type { Database } from "../types.js";

/**
 * ADR-030 D3 / D7 step 5 (#645) — real-PostgreSQL semantics for the roster
 * admission entities: the (org, exam, registration_key) unique key, the
 * write-once frozen snapshot, credential CAS consumption + idempotent issue,
 * and session CAS revocation. No mocks — DB constraints and CAS predicates
 * ARE the invariants under test.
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

let db: Database;
let ctx: RequestContext;
let otherOrgCtx: RequestContext;
let orgId: string;
let otherOrgId: string;
let examId: string;
let adminUserId: string;
let cleanup: (() => Promise<void>) | undefined;

async function seedOrg(name: string): Promise<string> {
  const id = randomUUID();
  const now = new Date();
  await db.insert(schema.organizations).values({
    id,
    name,
    displayName: name,
    slug: `s4b-${id.slice(0, 8)}`,
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

beforeAll(async () => {
  const isolated = await getWorkerScopedTestDb();
  db = isolated.db;
  cleanup = isolated.cleanup;
  orgId = await seedOrg("Roster Org");
  otherOrgId = await seedOrg("Roster Other Org");
  ctx = createContext(orgId);
  otherOrgCtx = createContext(otherOrgId);

  const now = new Date();
  const courseId = randomUUID();
  await db.insert(schema.courses).values({
    id: courseId,
    organizationId: orgId,
    name: "Roster Repo Course",
    code: `RC-${courseId.slice(0, 4)}`,
    description: "",
    createdAt: now,
    updatedAt: now,
  });
  examId = randomUUID();
  await db.insert(schema.exams).values({
    id: examId,
    organizationId: orgId,
    title: "Roster Repo Exam",
    description: "",
    courseId,
    status: "open",
    timingMode: "timed_window",
    durationMinutes: 60,
    openAt: now,
    closeAt: new Date(Date.now() + 86_400_000),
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

  adminUserId = randomUUID();
  await db.insert(schema.users).values({
    id: adminUserId,
    organizationId: orgId,
    username: `s4b-admin-${adminUserId.slice(0, 8)}`,
    passwordHash: "x",
    name: "Roster Repo Admin",
    role: "Admin",
    isActive: true,
    createdAt: now,
    updatedAt: now,
  });
}, 120_000);

afterAll(async () => {
  await cleanup?.();
}, 30_000);

describe("examRosterRepo (real PostgreSQL, #645 D3)", () => {
  it("registers an entry and enforces the (org, exam, registration_key) unique key", async () => {
    const repo = createExamRosterRepo(db);
    const now = new Date();
    const snapshot = { name: "张三", externalId: "S-001" };
    const entry = await repo.registerEntry(ctx, {
      examId,
      registrationKey: "s-001",
      snapshot,
      now,
    });
    expect(entry.status).toBe("registered");
    expect(entry.candidateProfileId).toBeNull();
    expect(entry.snapshot).toEqual(snapshot);

    // Duplicate key in the same exam → driver 23505 (unique violation).
    await expect(
      repo.registerEntry(ctx, {
        examId,
        registrationKey: "s-001",
        snapshot: { name: "重复" },
        now,
      }),
    ).rejects.toSatisfy((err: unknown) => pgCode(err) === "23505");

    // The same key is legal on a DIFFERENT exam (the key is exam-scoped).
    const otherExamId = randomUUID();
    const now2 = new Date();
    await db.insert(schema.exams).values({
      id: otherExamId,
      organizationId: orgId,
      title: "Roster Repo Exam B",
      description: "",
      courseId: (await db.select().from(schema.courses).limit(1))[0]!.id,
      status: "open",
      timingMode: "timed_window",
      durationMinutes: 60,
      openAt: now2,
      closeAt: new Date(now2.getTime() + 86_400_000),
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
      createdAt: now2,
      updatedAt: now2,
    } as never);
    const otherExamEntry = await repo.registerEntry(ctx, {
      examId: otherExamId,
      registrationKey: "s-001",
      snapshot: { name: "另一场" },
      now,
    });
    expect(otherExamEntry.examId).toBe(otherExamId);
  });

  it("is tenant-isolated: another org cannot see or touch the entry", async () => {
    const repo = createExamRosterRepo(db);
    const mine = await repo.registerEntry(ctx, {
      examId,
      registrationKey: `iso-${randomUUID().slice(0, 8)}`,
      snapshot: {},
      now: new Date(),
    });
    expect(await repo.findById(otherOrgCtx, mine.id)).toBeNull();
    expect(await repo.listByExam(otherOrgCtx, examId)).toEqual([]);
    expect(
      await repo.updateRegistrationKey(
        otherOrgCtx,
        mine.id,
        "hijack",
        new Date(),
      ),
    ).toBeNull();
    expect(await repo.revokeEntry(otherOrgCtx, mine.id, new Date())).toBeNull();
    expect((await repo.findById(ctx, mine.id))!.status).toBe("registered");
  });

  it("keeps the frozen snapshot write-once: the key-correction path never rewrites it", async () => {
    const repo = createExamRosterRepo(db);
    const registered = await repo.registerEntry(ctx, {
      examId,
      registrationKey: `wo-${randomUUID().slice(0, 8)}`,
      snapshot: { name: "李四", seat: "12" },
      now: new Date(),
    });
    // The only update surface is the registration key (locator correction);
    // the repo offers no snapshot-mutating writer at all.
    const corrected = await repo.updateRegistrationKey(
      ctx,
      registered.id,
      `${registered.registrationKey}-fixed`,
      new Date(),
    );
    expect(corrected!.registrationKey).toBe(
      `${registered.registrationKey}-fixed`,
    );
    expect(corrected!.snapshot).toEqual({ name: "李四", seat: "12" });
  });

  it("revokes via CAS: the first revoke wins and the entry is terminal", async () => {
    const repo = createExamRosterRepo(db);
    const entry = await repo.registerEntry(ctx, {
      examId,
      registrationKey: `rv-${randomUUID().slice(0, 8)}`,
      snapshot: {},
      now: new Date(),
    });
    const first = await repo.revokeEntry(ctx, entry.id, new Date());
    expect(first!.status).toBe("revoked");
    expect(first!.revokedAt).not.toBeNull();
    // Second revoke (or key correction) on the revoked row: no-op → null.
    expect(await repo.revokeEntry(ctx, entry.id, new Date())).toBeNull();
    expect(
      await repo.updateRegistrationKey(
        ctx,
        entry.id,
        "after-revoke",
        new Date(),
      ),
    ).toBeNull();
  });
});

describe("admissionCredentialRepo (real PostgreSQL, #645 D3 / Q2-a)", () => {
  async function seedRosterEntry(): Promise<string> {
    const entry = await createExamRosterRepo(db).registerEntry(ctx, {
      examId,
      registrationKey: `cred-${randomUUID().slice(0, 8)}`,
      snapshot: { name: "考生" },
      now: new Date(),
    });
    return entry.id;
  }

  function digest(seed: string): string {
    // Deterministic 64-char hex standing in for a SHA-256 digest.
    return seed.padEnd(64, "0").slice(0, 64);
  }

  it("issues idempotently by (org, operationId): a retry returns the existing credential", async () => {
    const repo = createAdmissionCredentialRepo(db);
    const rosterEntryId = await seedRosterEntry();
    const operationId = `op-${randomUUID()}`;
    const issuedAt = new Date();
    const first = await repo.issue(ctx, {
      examId,
      rosterEntryId,
      tokenDigest: digest(randomUUID()),
      issuedAt,
      expiresAt: new Date(issuedAt.getTime() + 3_600_000),
      issuedBy: adminUserId,
      operationId,
    });
    expect(first.newlyIssued).toBe(true);

    const retry = await repo.issue(ctx, {
      examId,
      rosterEntryId,
      tokenDigest: digest(randomUUID()),
      issuedAt,
      expiresAt: new Date(issuedAt.getTime() + 3_600_000),
      issuedBy: adminUserId,
      operationId,
    });
    expect(retry.newlyIssued).toBe(false);
    expect(retry.row.id).toBe(first.row.id);
    expect(retry.row.tokenDigest).toBe(first.row.tokenDigest);
  });

  it("consumes exactly once via the single-statement CAS (revoked credentials never consume)", async () => {
    const repo = createAdmissionCredentialRepo(db);
    const rosterEntryId = await seedRosterEntry();
    const tokenDigest = digest(randomUUID());
    const { row } = await repo.issue(ctx, {
      examId,
      rosterEntryId,
      tokenDigest,
      issuedAt: new Date(),
      expiresAt: new Date(Date.now() + 3_600_000),
      issuedBy: adminUserId,
      operationId: `op-${randomUUID()}`,
    });

    const winner = await repo.consumeByTokenDigest(ctx, {
      tokenDigest,
      now: new Date(),
    });
    expect(winner!.id).toBe(row.id);
    expect(winner!.consumedAt).not.toBeNull();

    // Second consumption of the same digest loses (single active session).
    expect(
      await repo.consumeByTokenDigest(ctx, { tokenDigest, now: new Date() }),
    ).toBeNull();

    // A revoked credential is never consumable.
    const revoked = await repo.issue(ctx, {
      examId,
      rosterEntryId,
      tokenDigest: digest(randomUUID()),
      issuedAt: new Date(),
      expiresAt: new Date(Date.now() + 3_600_000),
      issuedBy: adminUserId,
      operationId: `op-${randomUUID()}`,
    });
    await repo.revokeById(ctx, revoked.row.id, new Date());
    expect(
      await repo.consumeByTokenDigest(ctx, {
        tokenDigest: revoked.row.tokenDigest,
        now: new Date(),
      }),
    ).toBeNull();
  });

  it("revokes via CAS and stays tenant-isolated", async () => {
    const repo = createAdmissionCredentialRepo(db);
    const rosterEntryId = await seedRosterEntry();
    const { row } = await repo.issue(ctx, {
      examId,
      rosterEntryId,
      tokenDigest: digest(randomUUID()),
      issuedAt: new Date(),
      expiresAt: new Date(Date.now() + 3_600_000),
      issuedBy: adminUserId,
      operationId: `op-${randomUUID()}`,
    });

    expect(await repo.revokeById(otherOrgCtx, row.id, new Date())).toBeNull();
    const revoked = await repo.revokeById(ctx, row.id, new Date());
    expect(revoked!.revokedAt).not.toBeNull();
    // CAS: revoking twice is a no-op for the loser.
    expect(await repo.revokeById(ctx, row.id, new Date())).toBeNull();
  });
});

describe("admissionSessionRepo (real PostgreSQL, #645 D3)", () => {
  async function seedSessionFixture(): Promise<{
    rosterEntryId: string;
    credentialId: string;
    profileId: string;
  }> {
    const rosterRepo = createExamRosterRepo(db);
    const credentialRepo = createAdmissionCredentialRepo(db);
    const entry = await rosterRepo.registerEntry(ctx, {
      examId,
      registrationKey: `sess-${randomUUID().slice(0, 8)}`,
      snapshot: {},
      now: new Date(),
    });
    const { row: credential } = await credentialRepo.issue(ctx, {
      examId,
      rosterEntryId: entry.id,
      tokenDigest: randomUUID().repeat(2).replace(/-/g, "").slice(0, 64),
      issuedAt: new Date(),
      expiresAt: new Date(Date.now() + 3_600_000),
      issuedBy: adminUserId,
      operationId: `op-${randomUUID()}`,
    });

    // The materialized roster profile (S4-c owns the production writer; the
    // fixture mirrors its exact shape: unbound, source='roster').
    const now = new Date();
    const profileId = randomUUID();
    await db.insert(schema.candidateProfiles).values({
      id: profileId,
      organizationId: orgId,
      userId: null,
      fields: {},
      source: "roster",
      createdAt: now,
      updatedAt: now,
    });
    return { rosterEntryId: entry.id, credentialId: credential.id, profileId };
  }

  it("creates a session row and revokes it exactly once via CAS", async () => {
    const sessionRepo = createAdmissionSessionRepo(db);
    const fixture = await seedSessionFixture();
    const issuedAt = new Date();
    const session = await sessionRepo.create(ctx, {
      examId,
      rosterEntryId: fixture.rosterEntryId,
      candidateProfileId: fixture.profileId,
      tokenDigest: randomUUID().repeat(2).replace(/-/g, "").slice(0, 64),
      issuedAt,
      expiresAt: new Date(issuedAt.getTime() + 86_400_000),
      createdByCredentialId: fixture.credentialId,
    });
    expect(session.revokedAt).toBeNull();
    expect(session.boundAttemptId).toBeNull();

    expect(await sessionRepo.findById(otherOrgCtx, session.id)).toBeNull();
    const first = await sessionRepo.revokeById(ctx, session.id, new Date());
    expect(first!.revokedAt).not.toBeNull();
    expect(
      await sessionRepo.revokeById(ctx, session.id, new Date()),
    ).toBeNull();
    expect(
      await sessionRepo.revokeById(otherOrgCtx, session.id, new Date()),
    ).toBeNull();
  });
});

describe("roster materialization (single roster-profile write path, N-01)", () => {
  it("materializes an account-less profile with source='roster' and claims the entry", async () => {
    const rosterRepo = createExamRosterRepo(db);
    const entry = await rosterRepo.registerEntry(ctx, {
      examId,
      registrationKey: `mat-${randomUUID().slice(0, 8)}`,
      snapshot: { name: "物化考生" },
      now: new Date(),
    });
    const { candidateProfileId } = await rosterRepo.materializeProfile(ctx, {
      rosterEntryId: entry.id,
      now: new Date(),
    });

    const profile = await db
      .select()
      .from(schema.candidateProfiles)
      .where(eq(schema.candidateProfiles.id, candidateProfileId));
    expect(profile[0]!.userId).toBeNull();
    // N-01: the single materialization write path passes the constant
    // explicitly — the stored provenance is 'roster'.
    expect(profile[0]!.source).toBe("roster");

    const claimed = await rosterRepo.findById(ctx, entry.id);
    expect(claimed!.status).toBe("claimed");
    expect(claimed!.candidateProfileId).toBe(candidateProfileId);
  });

  it("materialization is idempotent: a second call returns the SAME profile id", async () => {
    const rosterRepo = createExamRosterRepo(db);
    const entry = await rosterRepo.registerEntry(ctx, {
      examId,
      registrationKey: `idem-${randomUUID().slice(0, 8)}`,
      snapshot: {},
      now: new Date(),
    });
    const first = await rosterRepo.materializeProfile(ctx, {
      rosterEntryId: entry.id,
      now: new Date(),
    });
    const second = await rosterRepo.materializeProfile(ctx, {
      rosterEntryId: entry.id,
      now: new Date(),
    });
    expect(second.candidateProfileId).toBe(first.candidateProfileId);

    // Exactly ONE roster profile row exists for the entry.
    const profiles = await db
      .select()
      .from(schema.candidateProfiles)
      .where(eq(schema.candidateProfiles.id, first.candidateProfileId));
    expect(profiles).toHaveLength(1);
  });

  it("refuses to materialize a revoked roster entry", async () => {
    const rosterRepo = createExamRosterRepo(db);
    const entry = await rosterRepo.registerEntry(ctx, {
      examId,
      registrationKey: `rev-mat-${randomUUID().slice(0, 8)}`,
      snapshot: {},
      now: new Date(),
    });
    await rosterRepo.revokeEntry(ctx, entry.id, new Date());
    await expect(
      rosterRepo.materializeProfile(ctx, {
        rosterEntryId: entry.id,
        now: new Date(),
      }),
    ).rejects.toThrow(/revoked/);
  });
});

describe("credential TTL inside the CAS predicate (F-08)", () => {
  it("an EXPIRED credential is rejected by the consume CAS itself (no preview TOCTOU)", async () => {
    const repo = createAdmissionCredentialRepo(db);
    const rosterRepo = createExamRosterRepo(db);
    const entry = await rosterRepo.registerEntry(ctx, {
      examId,
      registrationKey: `ttl-${randomUUID().slice(0, 8)}`,
      snapshot: {},
      now: new Date(),
    });
    const issuedAt = new Date(Date.now() - 7_200_000);
    const { row } = await repo.issue(ctx, {
      examId,
      rosterEntryId: entry.id,
      tokenDigest: randomUUID().replace(/-/g, "").repeat(2).slice(0, 64),
      issuedAt,
      expiresAt: new Date(Date.now() - 3_600_000), // already expired
      issuedBy: adminUserId,
      operationId: `op-${randomUUID()}`,
    });

    // The CAS predicate itself carries `expires_at > now`: an expired row is
    // NOT consumed and no session can be minted from it.
    const consumed = await repo.consumeByTokenDigest(ctx, {
      tokenDigest: row.tokenDigest,
      now: new Date(),
    });
    expect(consumed).toBeNull();
    const reread = await repo.findById(ctx, row.id);
    expect(reread!.consumedAt).toBeNull();
  });

  it("expiry and consumption share one statement: a live credential still consumes exactly once", async () => {
    const repo = createAdmissionCredentialRepo(db);
    const rosterRepo = createExamRosterRepo(db);
    const entry = await rosterRepo.registerEntry(ctx, {
      examId,
      registrationKey: `ttl-live-${randomUUID().slice(0, 8)}`,
      snapshot: {},
      now: new Date(),
    });
    const { row } = await repo.issue(ctx, {
      examId,
      rosterEntryId: entry.id,
      tokenDigest: randomUUID().replace(/-/g, "").repeat(2).slice(0, 64),
      issuedAt: new Date(),
      expiresAt: new Date(Date.now() + 3_600_000),
      issuedBy: adminUserId,
      operationId: `op-${randomUUID()}`,
    });
    const first = await repo.consumeByTokenDigest(ctx, {
      tokenDigest: row.tokenDigest,
      now: new Date(),
    });
    expect(first!.id).toBe(row.id);
    expect(
      await repo.consumeByTokenDigest(ctx, {
        tokenDigest: row.tokenDigest,
        now: new Date(),
      }),
    ).toBeNull();
  });
});
