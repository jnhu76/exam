import { randomUUID } from "node:crypto";
import type { RequestContext } from "@exam/domain";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createDatabase } from "../database.js";
import { schema } from "../schema/pg.js";
import { getWorkerScopedTestDb } from "../testDb.js";
import { executeInTransaction, type Database } from "../types.js";
import { createAdmissionSessionRepo } from "./admissionSessionRepo.js";
import { createCandidateRepo } from "./candidateRepo.js";

/**
 * ADR-031 D1 / D2.4 / D2.5 / D2.7 / SI6 / SI7 (#645, migration 0055) —
 * provisional admission sessions in the REAL PostgreSQL store.
 *
 * The admission mode is a read-only row derivation (`kind`), never a column.
 * The D2.7 recovery lookup is "latest session created by this credential";
 * the enable-clearance queries distinguish still-active provisional sessions
 * from naturally ended ones and count non-account live attempts without
 * joining sessions. All "other non-revoked session" checks use ONLY
 * `revoked_at IS NULL` (D2.7 step 3), not natural expiry.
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
let issuedBy: string;
let ctx: RequestContext;

const repo = () => createAdmissionSessionRepo(db);
const digest = () => randomUUID().replace(/-/g, "").repeat(2).slice(0, 64);

async function createProfile(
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

async function createExam(): Promise<string> {
  const now = new Date();
  const courseId = randomUUID();
  await db.insert(schema.courses).values({
    id: courseId,
    organizationId: orgId,
    name: "Session Slice Course",
    code: `SS-${courseId.slice(0, 4)}`,
    description: "",
    createdAt: now,
    updatedAt: now,
  });
  const id = randomUUID();
  await db.insert(schema.exams).values({
    id,
    organizationId: orgId,
    title: "Session Slice Exam",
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

async function createRosterEntry(examId: string): Promise<string> {
  const id = randomUUID();
  const now = new Date();
  await db.insert(schema.examRosterEntries).values({
    id,
    organizationId: orgId,
    examId,
    registrationKey: `ss-${id.slice(0, 8)}`,
    snapshot: { name: "Session roster candidate" },
    status: "registered",
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

async function createCredential(
  examId: string,
  rosterEntryId: string | null,
): Promise<string> {
  const id = randomUUID();
  const now = new Date();
  await db.insert(schema.admissionCredentials).values({
    id,
    organizationId: orgId,
    examId,
    rosterEntryId: rosterEntryId as never,
    tokenDigest: digest(),
    issuedAt: now,
    expiresAt: new Date(now.getTime() + 3_600_000),
    issuedBy,
    operationId: `ss-${id}`,
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

async function createSession(input: {
  examId: string;
  rosterEntryId: string | null;
  candidateProfileId: string;
  createdByCredentialId: string;
  issuedAt?: Date;
  expiresAt?: Date;
  boundAttemptId?: string | null;
}) {
  const issuedAt = input.issuedAt ?? new Date();
  return repo().create(ctx, {
    examId: input.examId,
    rosterEntryId: input.rosterEntryId,
    candidateProfileId: input.candidateProfileId,
    tokenDigest: digest(),
    issuedAt,
    expiresAt: input.expiresAt ?? new Date(issuedAt.getTime() + 3_600_000),
    createdByCredentialId: input.createdByCredentialId,
    boundAttemptId: input.boundAttemptId ?? null,
  });
}

async function createAttempt(
  examId: string,
  candidateProfileId: string,
  status: "in_progress" | "disrupted" | "submitted" | "not_started",
  deadlineAt: Date = new Date(Date.now() + 3_600_000),
): Promise<string> {
  const now = new Date();
  const enrollmentId = randomUUID();
  await db.insert(schema.examEnrollments).values({
    id: enrollmentId,
    organizationId: orgId,
    examId,
    candidateId: candidateProfileId,
    status: "started",
    attemptCount: 0,
    createdAt: now,
    updatedAt: now,
  });
  const attemptId = randomUUID();
  await db.insert(schema.examAttempts).values({
    id: attemptId,
    organizationId: orgId,
    examId,
    enrollmentId,
    candidateId: candidateProfileId,
    attemptNo: 1,
    // `disrupted` requires a real interruption pointer (status check + FK);
    // insert in_progress first, then attach the interruption row.
    status: status === "disrupted" ? "in_progress" : status,
    questionSnapshot: [],
    answers: [],
    startedAt: now,
    deadlineAt,
    lastActivityAt: now,
    createdAt: now,
    updatedAt: now,
  });
  if (status === "disrupted") {
    const interruptionId = randomUUID();
    await db.insert(schema.attemptInterruptions).values({
      id: interruptionId,
      organizationId: orgId,
      attemptId,
      createdAt: now,
    });
    await db
      .update(schema.examAttempts)
      .set({
        status: "disrupted",
        currentInterruptionId: interruptionId,
        interruptedAt: now,
        updatedAt: now,
      })
      .where(eq(schema.examAttempts.id, attemptId));
  }
  return attemptId;
}

beforeAll(async () => {
  const isolated = await getWorkerScopedTestDb();
  db = isolated.db;
  cleanup = isolated.cleanup;
  databaseUrl = isolated.databaseUrl;
  schemaName = isolated.schemaName;

  const now = new Date();
  orgId = randomUUID();
  issuedBy = randomUUID();
  await db.insert(schema.organizations).values({
    id: orgId,
    name: "Session Slice Org",
    displayName: "Session Slice Org",
    slug: `ss-${orgId.slice(0, 8)}`,
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(schema.users).values({
    id: issuedBy,
    organizationId: orgId,
    username: `ss-${issuedBy.slice(0, 8)}`,
    passwordHash: "x",
    name: "Session issuer",
    role: "Admin",
    isActive: true,
    createdAt: now,
    updatedAt: now,
  });
  ctx = createContext(orgId);
}, 120_000);

afterAll(async () => {
  await cleanup?.();
}, 30_000);

describe("admissionSessionRepo provisional storage (0055)", () => {
  it("creates an unrostered session and derives kind without a discriminator column", async () => {
    const examId = await createExam();
    const profileId = await createProfile("provisional");
    const credentialId = await createCredential(examId, null);

    const session = await createSession({
      examId,
      rosterEntryId: null,
      candidateProfileId: profileId,
      createdByCredentialId: credentialId,
    });

    expect(session.rosterEntryId).toBeNull();
    expect(session.createdByCredentialId).toBe(credentialId);
    expect(session.kind).toBe("provisional");

    const rosterEntryId = await createRosterEntry(examId);
    const rosterCredentialId = await createCredential(examId, rosterEntryId);
    const rosterProfileId = await createProfile("roster");
    const rosterSession = await createSession({
      examId,
      rosterEntryId,
      candidateProfileId: rosterProfileId,
      createdByCredentialId: rosterCredentialId,
    });
    expect(rosterSession.rosterEntryId).toBe(rosterEntryId);
    expect(rosterSession.kind).toBe("roster");
  });

  it("findLatestByCredentialId returns the newest session created by that credential", async () => {
    const examId = await createExam();
    const profileId = await createProfile("provisional");
    const credentialId = await createCredential(examId, null);
    const otherCredentialId = await createCredential(examId, null);
    const now = new Date();

    const older = await createSession({
      examId,
      rosterEntryId: null,
      candidateProfileId: profileId,
      createdByCredentialId: credentialId,
      issuedAt: new Date(now.getTime() - 60_000),
    });
    const newer = await createSession({
      examId,
      rosterEntryId: null,
      candidateProfileId: profileId,
      createdByCredentialId: credentialId,
      issuedAt: now,
    });
    await createSession({
      examId,
      rosterEntryId: null,
      candidateProfileId: profileId,
      createdByCredentialId: otherCredentialId,
      issuedAt: new Date(now.getTime() + 60_000),
    });

    const latest = await repo().findLatestByCredentialId(ctx, credentialId);
    expect(latest?.id).toBe(newer.id);
    expect(latest?.id).not.toBe(older.id);
  });

  it("findByIdForUpdate is tenant-scoped and locks the row", async () => {
    const examId = await createExam();
    const profileId = await createProfile("provisional");
    const credentialId = await createCredential(examId, null);
    const session = await createSession({
      examId,
      rosterEntryId: null,
      candidateProfileId: profileId,
      createdByCredentialId: credentialId,
    });

    const locked = await repo().findByIdForUpdate(ctx, session.id);
    expect(locked?.id).toBe(session.id);
    expect(locked?.kind).toBe("provisional");
    expect(
      await repo().findByIdForUpdate(createContext(randomUUID()), session.id),
    ).toBeNull();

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
          const row = await createAdmissionSessionRepo(tx).findByIdForUpdate(
            ctx,
            session.id,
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
          createAdmissionSessionRepo(tx).revokeById(
            ctx,
            session.id,
            new Date(),
          ),
        { lockTimeoutMs: 100 },
      ).then(
        () => null,
        (err) => err,
      );
      expect(pgCode(blocked)).toBe("55P03");

      releaseA();
      expect((await holder)?.id).toBe(session.id);
    } finally {
      await connectionA.sql.end();
      await connectionB.sql.end();
    }
  }, 20_000);

  it("hasActiveUnrosteredByExam honours revocation, natural end and SI7 attempt continuity", async () => {
    const now = new Date();
    const emptyExam = await createExam();
    await expect(
      repo().hasActiveUnrosteredByExam(ctx, emptyExam, now),
    ).resolves.toBe(false);

    const activeExam = await createExam();
    const activeProfile = await createProfile("provisional");
    const activeCredential = await createCredential(activeExam, null);
    await createSession({
      examId: activeExam,
      rosterEntryId: null,
      candidateProfileId: activeProfile,
      createdByCredentialId: activeCredential,
    });
    await expect(
      repo().hasActiveUnrosteredByExam(ctx, activeExam, now),
    ).resolves.toBe(true);

    const revokedExam = await createExam();
    const revokedProfile = await createProfile("provisional");
    const revokedCredential = await createCredential(revokedExam, null);
    const revokedSession = await createSession({
      examId: revokedExam,
      rosterEntryId: null,
      candidateProfileId: revokedProfile,
      createdByCredentialId: revokedCredential,
    });
    await repo().revokeById(ctx, revokedSession.id, now);
    await expect(
      repo().hasActiveUnrosteredByExam(ctx, revokedExam, now),
    ).resolves.toBe(false);

    const expiredExam = await createExam();
    const expiredProfile = await createProfile("provisional");
    const expiredCredential = await createCredential(expiredExam, null);
    await createSession({
      examId: expiredExam,
      rosterEntryId: null,
      candidateProfileId: expiredProfile,
      createdByCredentialId: expiredCredential,
      issuedAt: new Date(now.getTime() - 7_200_000),
      expiresAt: new Date(now.getTime() - 3_600_000),
    });
    await expect(
      repo().hasActiveUnrosteredByExam(ctx, expiredExam, now),
    ).resolves.toBe(false);

    // SI3/SI7: a session bound to a LIVE attempt remains active past
    // expiresAt — the attempt deadline is the continuity authority.
    const liveExam = await createExam();
    const liveProfile = await createProfile("provisional");
    const liveCredential = await createCredential(liveExam, null);
    const liveAttemptId = await createAttempt(
      liveExam,
      liveProfile,
      "in_progress",
    );
    await createSession({
      examId: liveExam,
      rosterEntryId: null,
      candidateProfileId: liveProfile,
      createdByCredentialId: liveCredential,
      issuedAt: new Date(now.getTime() - 7_200_000),
      expiresAt: new Date(now.getTime() - 3_600_000),
      boundAttemptId: liveAttemptId,
    });
    await expect(
      repo().hasActiveUnrosteredByExam(ctx, liveExam, now),
    ).resolves.toBe(true);

    // The live attempt's deadline is the continuity authority: once it has
    // passed, the session is naturally ended even while expiresAt is still in
    // the future (isAdmissionSessionEnded).
    const deadlinePassedExam = await createExam();
    const deadlinePassedProfile = await createProfile("provisional");
    const deadlinePassedCredential = await createCredential(
      deadlinePassedExam,
      null,
    );
    const deadlinePassedAttemptId = await createAttempt(
      deadlinePassedExam,
      deadlinePassedProfile,
      "in_progress",
      new Date(now.getTime() - 3_600_000),
    );
    await createSession({
      examId: deadlinePassedExam,
      rosterEntryId: null,
      candidateProfileId: deadlinePassedProfile,
      createdByCredentialId: deadlinePassedCredential,
      expiresAt: new Date(now.getTime() + 3_600_000),
      boundAttemptId: deadlinePassedAttemptId,
    });
    await expect(
      repo().hasActiveUnrosteredByExam(ctx, deadlinePassedExam, now),
    ).resolves.toBe(false);

    // A TERMINAL bound attempt is not a live attempt: the entry window bounds
    // the session again.
    const terminalAttemptExam = await createExam();
    const terminalAttemptProfile = await createProfile("provisional");
    const terminalAttemptCredential = await createCredential(
      terminalAttemptExam,
      null,
    );
    const terminalAttemptId = await createAttempt(
      terminalAttemptExam,
      terminalAttemptProfile,
      "submitted",
    );
    await createSession({
      examId: terminalAttemptExam,
      rosterEntryId: null,
      candidateProfileId: terminalAttemptProfile,
      createdByCredentialId: terminalAttemptCredential,
      expiresAt: new Date(now.getTime() + 3_600_000),
      boundAttemptId: terminalAttemptId,
    });
    await expect(
      repo().hasActiveUnrosteredByExam(ctx, terminalAttemptExam, now),
    ).resolves.toBe(true);

    // A NON-TERMINAL bound status (not_started/queued) is still a live bound
    // attempt for isAdmissionSessionEnded: the attempt deadline is the
    // continuity authority, so an EXPIRED entry window must not end it.
    const reservedStatusExam = await createExam();
    const reservedStatusProfile = await createProfile("provisional");
    const reservedStatusCredential = await createCredential(
      reservedStatusExam,
      null,
    );
    const reservedStatusAttemptId = await createAttempt(
      reservedStatusExam,
      reservedStatusProfile,
      "not_started",
    );
    await createSession({
      examId: reservedStatusExam,
      rosterEntryId: null,
      candidateProfileId: reservedStatusProfile,
      createdByCredentialId: reservedStatusCredential,
      issuedAt: new Date(now.getTime() - 7_200_000),
      expiresAt: new Date(now.getTime() - 3_600_000),
      boundAttemptId: reservedStatusAttemptId,
    });
    await expect(
      repo().hasActiveUnrosteredByExam(ctx, reservedStatusExam, now),
    ).resolves.toBe(true);

    const rosterExam = await createExam();
    const rosterEntryId = await createRosterEntry(rosterExam);
    const rosterProfile = await createProfile("roster");
    const rosterCredential = await createCredential(rosterExam, rosterEntryId);
    await createSession({
      examId: rosterExam,
      rosterEntryId,
      candidateProfileId: rosterProfile,
      createdByCredentialId: rosterCredential,
    });
    await expect(
      repo().hasActiveUnrosteredByExam(ctx, rosterExam, now),
    ).resolves.toBe(false);
  }, 20_000);

  it("hasActiveNonAccountAttemptByExam reads profile.source + attempt.status without joining sessions", async () => {
    const provisionalExam = await createExam();
    const provisionalProfile = await createProfile("provisional");
    await createAttempt(provisionalExam, provisionalProfile, "in_progress");
    await expect(
      repo().hasActiveNonAccountAttemptByExam(ctx, provisionalExam),
    ).resolves.toBe(true);

    const disruptedExam = await createExam();
    const federatedProfile = await createProfile("federated");
    await createAttempt(disruptedExam, federatedProfile, "disrupted");
    await expect(
      repo().hasActiveNonAccountAttemptByExam(ctx, disruptedExam),
    ).resolves.toBe(true);

    const accountExam = await createExam();
    const accountProfile = await createProfile("account", issuedBy);
    await createAttempt(accountExam, accountProfile, "in_progress");
    await expect(
      repo().hasActiveNonAccountAttemptByExam(ctx, accountExam),
    ).resolves.toBe(false);

    const submittedExam = await createExam();
    const submittedProfile = await createProfile("provisional");
    await createAttempt(submittedExam, submittedProfile, "submitted");
    await expect(
      repo().hasActiveNonAccountAttemptByExam(ctx, submittedExam),
    ).resolves.toBe(false);
  }, 20_000);

  it("hasOtherNonRevokedByCandidateExam ignores natural expiry and excludes the known session", async () => {
    const examId = await createExam();
    const profileId = await createProfile("provisional");
    const credentialId = await createCredential(examId, null);
    const now = new Date();

    const excluded = await createSession({
      examId,
      rosterEntryId: null,
      candidateProfileId: profileId,
      createdByCredentialId: credentialId,
    });
    await expect(
      repo().hasOtherNonRevokedByCandidateExam(
        ctx,
        examId,
        profileId,
        excluded.id,
      ),
    ).resolves.toBe(false);

    // Naturally expired but NOT revoked: D2.7's clearance predicate is only
    // `revoked_at IS NULL`, so this still blocks.
    const other = await createSession({
      examId,
      rosterEntryId: null,
      candidateProfileId: profileId,
      createdByCredentialId: credentialId,
      issuedAt: new Date(now.getTime() - 7_200_000),
      expiresAt: new Date(now.getTime() - 3_600_000),
    });
    await expect(
      repo().hasOtherNonRevokedByCandidateExam(
        ctx,
        examId,
        profileId,
        excluded.id,
      ),
    ).resolves.toBe(true);

    await repo().revokeById(ctx, other.id, now);
    await expect(
      repo().hasOtherNonRevokedByCandidateExam(
        ctx,
        examId,
        profileId,
        excluded.id,
      ),
    ).resolves.toBe(false);

    // Another candidate's live session never counts for this candidate.
    const foreignProfile = await createProfile("provisional");
    await createSession({
      examId,
      rosterEntryId: null,
      candidateProfileId: foreignProfile,
      createdByCredentialId: await createCredential(examId, null),
    });
    await expect(
      repo().hasOtherNonRevokedByCandidateExam(
        ctx,
        examId,
        profileId,
        excluded.id,
      ),
    ).resolves.toBe(false);
  });

  it("still rejects a zero-origin session (NULL credential now caught by the D1 grant_origin CHECK)", async () => {
    const examId = await createExam();
    const profileId = await createProfile("provisional");
    const now = new Date();
    const rejected = await db
      .insert(schema.admissionSessions)
      .values({
        id: randomUUID(),
        organizationId: orgId,
        examId,
        rosterEntryId: null as never,
        candidateProfileId: profileId,
        tokenDigest: digest(),
        issuedAt: now,
        expiresAt: new Date(now.getTime() + 3_600_000),
        createdByCredentialId: null as never,
        createdAt: now,
        updatedAt: now,
      })
      .then(
        () => null,
        (err) => err,
      );
    // ADR-031 D1 (0056): the column relaxed to nullable for the federated
    // origin; a zero-origin session is still structurally impossible — now
    // via admission_sessions_grant_origin instead of the NOT NULL constraint.
    expect(pgCode(rejected)).toBe("23514");
  });
});

describe("admissionSessionRepo federated origin (0056)", () => {
  async function createIssuer(): Promise<string> {
    const id = randomUUID();
    const now = new Date();
    await db.insert(schema.externalIssuers).values({
      id,
      organizationId: orgId,
      issuerKey: `https://session-${id.slice(0, 8)}.example.com`,
      displayName: "Session slice issuer",
      algorithm: "RS256",
      publicKey: "-----BEGIN PUBLIC KEY-----\nss\n-----END PUBLIC KEY-----",
      keyFingerprint: randomUUID().replace(/-/g, "").repeat(2),
      status: "enabled",
      createdAt: now,
      updatedAt: now,
    });
    return id;
  }

  async function createGrant(): Promise<string> {
    const id = randomUUID();
    const now = new Date();
    await db.insert(schema.launchGrants).values({
      id,
      organizationId: orgId,
      issuerId: await createIssuer(),
      jti: `jti-${id.slice(0, 8)}`,
      externalSubject: `subject-${id.slice(0, 8)}`,
      externalExamKey: `exam-${id.slice(0, 8)}`,
      examId: await createExam(),
      candidateProfileId: null,
      iat: now,
      expiresAt: new Date(now.getTime() + 240_000),
      consumedAt: now,
      createdAt: now,
      updatedAt: now,
    });
    return id;
  }

  it("creates a federated session: launch_grant_id set, no credential, kind derived as federated", async () => {
    const examId = await createExam();
    // D6 JIT creates the unbound profile with source 'federated' through the
    // SAME repository write path as provisional admission.
    const profile = await createCandidateRepo(db).createUnboundProfile(ctx, {
      source: "federated",
      now: new Date(),
    });
    const grantId = await createGrant();

    const session = await repo().create(ctx, {
      examId,
      rosterEntryId: null,
      candidateProfileId: profile.id,
      tokenDigest: digest(),
      issuedAt: new Date(),
      expiresAt: new Date(Date.now() + 3_600_000),
      launchGrantId: grantId,
    });

    expect(session.launchGrantId).toBe(grantId);
    expect(session.createdByCredentialId).toBeNull();
    expect(session.rosterEntryId).toBeNull();
    expect(session.kind).toBe("federated");
  });

  it("derives kind 'federated' for an existing grant-origin row and carries launchGrantId on the row", async () => {
    const examId = await createExam();
    const profileId = await createProfile("federated");
    const grantId = await createGrant();
    const now = new Date();

    // Row written by the (future) launch transaction shape: exactly the
    // grant-origin branch of admission_sessions_grant_origin.
    const sessionId = randomUUID();
    await db.insert(schema.admissionSessions).values({
      id: sessionId,
      organizationId: orgId,
      examId,
      rosterEntryId: null,
      candidateProfileId: profileId,
      tokenDigest: digest(),
      issuedAt: now,
      expiresAt: new Date(now.getTime() + 3_600_000),
      createdByCredentialId: null,
      launchGrantId: grantId,
      createdAt: now,
      updatedAt: now,
    });

    const session = await repo().findById(ctx, sessionId);
    expect(session?.launchGrantId).toBe(grantId);
    expect(session?.createdByCredentialId).toBeNull();
    // SI6: the mode is a derived fact — a federated row must not read as
    // provisional just because its roster locator is empty.
    expect(session?.kind).toBe("federated");
  });

  it("rejects a multi-origin session (roster + credential + grant)", async () => {
    const examId = await createExam();
    const profileId = await createProfile("roster");
    const rosterEntryId = await createRosterEntry(examId);
    const credentialId = await createCredential(examId, rosterEntryId);
    const grantId = await createGrant();
    const now = new Date();

    const rejected = await db
      .insert(schema.admissionSessions)
      .values({
        id: randomUUID(),
        organizationId: orgId,
        examId,
        rosterEntryId,
        candidateProfileId: profileId,
        tokenDigest: digest(),
        issuedAt: now,
        expiresAt: new Date(now.getTime() + 3_600_000),
        createdByCredentialId: credentialId,
        launchGrantId: grantId,
        createdAt: now,
        updatedAt: now,
      })
      .then(
        () => null,
        (err) => err,
      );
    // D1: exactly one grant origin — the roster branch excludes launch_grant_id.
    expect(pgCode(rejected)).toBe("23514");
  });
});
