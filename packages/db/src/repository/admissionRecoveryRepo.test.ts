import { randomUUID } from "node:crypto";
import type { RequestContext } from "@exam/domain";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { schema } from "../schema/pg.js";
import { getWorkerScopedTestDb } from "../testDb.js";
import type { Database } from "../types.js";
import { createAdmissionRecoveryRepo } from "./admissionRecoveryRepo.js";
import { createAdmissionSessionRepo } from "./admissionSessionRepo.js";

/**
 * ADR-031 D1 / D2.7 / D13-4 (#645, migration 0055) — provisional recovery
 * requests in the REAL PostgreSQL store.
 *
 * The three locator columns are nullable with the D1 null-pattern CHECKs:
 * a provisional request binds `candidate_profile_id` + `previous_session_id`
 * at creation and leaves `roster_entry_id` empty; a federated proposal may
 * leave all three empty until D7.1 binds them. Approval records the operator's
 * `verification_basis`, and the enable-clearance query reports approved but
 * unclaimed, unexpired provisional requests.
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

let db: Database;
let cleanup: (() => Promise<void>) | undefined;
let orgId: string;
let issuedBy: string;
let ctx: RequestContext;

const repo = () => createAdmissionRecoveryRepo(db);
const digest = () => randomUUID().replace(/-/g, "").repeat(2).slice(0, 64);

async function createExam(): Promise<string> {
  const now = new Date();
  const courseId = randomUUID();
  await db.insert(schema.courses).values({
    id: courseId,
    organizationId: orgId,
    name: "Recovery Slice Course",
    code: `RS-${courseId.slice(0, 4)}`,
    description: "",
    createdAt: now,
    updatedAt: now,
  });
  const id = randomUUID();
  await db.insert(schema.exams).values({
    id,
    organizationId: orgId,
    title: "Recovery Slice Exam",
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
    registrationKey: `rs-${id.slice(0, 8)}`,
    snapshot: { name: "Recovery roster candidate" },
    status: "registered",
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

async function createProfile(
  source: "roster" | "provisional",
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
    operationId: `rs-${id}`,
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
}): Promise<string> {
  const now = new Date();
  const session = await createAdmissionSessionRepo(db).create(ctx, {
    examId: input.examId,
    rosterEntryId: input.rosterEntryId,
    candidateProfileId: input.candidateProfileId,
    tokenDigest: digest(),
    issuedAt: now,
    expiresAt: new Date(now.getTime() + 3_600_000),
    createdByCredentialId: input.createdByCredentialId,
  });
  return session.id;
}

async function createRequest(input: {
  examId: string;
  rosterEntryId: string | null;
  candidateProfileId: string | null;
  previousSessionId: string | null;
  expiresAt?: Date;
}): Promise<string> {
  const now = new Date();
  const row = await repo().create(ctx, {
    id: randomUUID(),
    examId: input.examId,
    rosterEntryId: input.rosterEntryId,
    candidateProfileId: input.candidateProfileId,
    previousSessionId: input.previousSessionId,
    deviceTokenDigest: digest(),
    now,
    expiresAt: input.expiresAt ?? new Date(now.getTime() + 3_600_000),
  });
  return row.id;
}

beforeAll(async () => {
  const isolated = await getWorkerScopedTestDb();
  db = isolated.db;
  cleanup = isolated.cleanup;

  const now = new Date();
  orgId = randomUUID();
  issuedBy = randomUUID();
  await db.insert(schema.organizations).values({
    id: orgId,
    name: "Recovery Slice Org",
    displayName: "Recovery Slice Org",
    slug: `rs-${orgId.slice(0, 8)}`,
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(schema.users).values({
    id: issuedBy,
    organizationId: orgId,
    username: `rs-${issuedBy.slice(0, 8)}`,
    passwordHash: "x",
    name: "Recovery operator",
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

describe("admissionRecoveryRepo provisional requests (0055)", () => {
  it("creates a provisional request with a NULL roster_entry_id and the bound candidate/session", async () => {
    const examId = await createExam();
    const profileId = await createProfile("provisional");
    const credentialId = await createCredential(examId, null);
    const previousSessionId = await createSession({
      examId,
      rosterEntryId: null,
      candidateProfileId: profileId,
      createdByCredentialId: credentialId,
    });

    const requestId = await createRequest({
      examId,
      rosterEntryId: null,
      candidateProfileId: profileId,
      previousSessionId,
    });

    const rows = await db
      .select()
      .from(schema.admissionSessionRecoveryRequests)
      .where(eq(schema.admissionSessionRecoveryRequests.id, requestId));
    expect(rows[0]).toMatchObject({
      rosterEntryId: null,
      candidateProfileId: profileId,
      previousSessionId,
      verificationBasis: null,
    });
  });

  // The all-NULL federated proposal locator shape is a migration-level fact
  // (D1 CHECKs) pinned by the 0055 migration test; the PR-3 repository write
  // path only composes the provisional two-locator shape.

  it("approve persists the operator's verification_basis", async () => {
    const examId = await createExam();
    const profileId = await createProfile("provisional");
    const credentialId = await createCredential(examId, null);
    const previousSessionId = await createSession({
      examId,
      rosterEntryId: null,
      candidateProfileId: profileId,
      createdByCredentialId: credentialId,
    });
    const requestId = await createRequest({
      examId,
      rosterEntryId: null,
      candidateProfileId: profileId,
      previousSessionId,
    });

    const now = new Date();
    const approved = await repo().approve(ctx, {
      examId,
      requestId,
      approvedBy: issuedBy,
      now,
      verificationBasis: "operator matched the consumed ticket to the device",
    });
    expect(approved).not.toBeNull();
    expect(approved?.verificationBasis).toBe(
      "operator matched the consumed ticket to the device",
    );

    const rows = await db
      .select()
      .from(schema.admissionSessionRecoveryRequests)
      .where(eq(schema.admissionSessionRecoveryRequests.id, requestId));
    expect(rows[0]?.verificationBasis).toBe(
      "operator matched the consumed ticket to the device",
    );
    expect(rows[0]?.approvedAt).not.toBeNull();
  });

  it("hasPendingUnrosteredByExam counts approved, unconsumed, unexpired provisional requests only", async () => {
    const now = new Date();

    const pendingExam = await createExam();
    const pendingProfileId = await createProfile("provisional");
    const pendingCredentialId = await createCredential(pendingExam, null);
    const pendingPrevious = await createSession({
      examId: pendingExam,
      rosterEntryId: null,
      candidateProfileId: pendingProfileId,
      createdByCredentialId: pendingCredentialId,
    });
    const pendingRequestId = await createRequest({
      examId: pendingExam,
      rosterEntryId: null,
      candidateProfileId: pendingProfileId,
      previousSessionId: pendingPrevious,
    });
    await repo().approve(ctx, {
      examId: pendingExam,
      requestId: pendingRequestId,
      approvedBy: issuedBy,
      now,
      verificationBasis: "ticket verified",
    });
    await expect(
      repo().hasPendingUnrosteredByExam(ctx, pendingExam, now),
    ).resolves.toBe(true);

    // Approved but UNCLAIMED is the blocking state; a consumed request drops
    // out of the clearance query.
    const claimedSessionId = await createSession({
      examId: pendingExam,
      rosterEntryId: null,
      candidateProfileId: pendingProfileId,
      createdByCredentialId: pendingCredentialId,
    });
    // D7.1 (0056): the column is nullable on the row type — this scenario's
    // request is device-initiated, so its digest is always set.
    const pendingDigest = (
      await db
        .select()
        .from(schema.admissionSessionRecoveryRequests)
        .where(eq(schema.admissionSessionRecoveryRequests.id, pendingRequestId))
    )[0]!.deviceTokenDigest;
    if (pendingDigest === null) {
      throw new Error("pending request has no device token digest");
    }
    await repo().consumeByRequestId({
      requestId: pendingRequestId,
      deviceTokenDigest: pendingDigest,
      newSessionId: claimedSessionId,
      now,
    });
    await expect(
      repo().hasPendingUnrosteredByExam(ctx, pendingExam, now),
    ).resolves.toBe(false);

    const expiredExam = await createExam();
    const expiredProfileId = await createProfile("provisional");
    const expiredCredentialId = await createCredential(expiredExam, null);
    const expiredPrevious = await createSession({
      examId: expiredExam,
      rosterEntryId: null,
      candidateProfileId: expiredProfileId,
      createdByCredentialId: expiredCredentialId,
    });
    const expiredRequestId = await createRequest({
      examId: expiredExam,
      rosterEntryId: null,
      candidateProfileId: expiredProfileId,
      previousSessionId: expiredPrevious,
    });
    // The table CHECK pins expires_at >= created_at, so age BOTH columns
    // before the approval stamp (an already-expired pending request).
    await db
      .update(schema.admissionSessionRecoveryRequests)
      .set({
        createdAt: new Date(now.getTime() - 7_200_000),
        updatedAt: new Date(now.getTime() - 7_200_000),
      })
      .where(eq(schema.admissionSessionRecoveryRequests.id, expiredRequestId));
    await db
      .update(schema.admissionSessionRecoveryRequests)
      .set({
        expiresAt: new Date(now.getTime() - 3_600_000),
        approvedAt: now,
        approvedBy: issuedBy,
        updatedAt: now,
      })
      .where(eq(schema.admissionSessionRecoveryRequests.id, expiredRequestId));
    await expect(
      repo().hasPendingUnrosteredByExam(ctx, expiredExam, now),
    ).resolves.toBe(false);

    const rosterExam = await createExam();
    const rosterEntryId = await createRosterEntry(rosterExam);
    const rosterProfileId = await createProfile("roster");
    const rosterCredentialId = await createCredential(
      rosterExam,
      rosterEntryId,
    );
    const rosterPrevious = await createSession({
      examId: rosterExam,
      rosterEntryId,
      candidateProfileId: rosterProfileId,
      createdByCredentialId: rosterCredentialId,
    });
    const rosterRequestId = await createRequest({
      examId: rosterExam,
      rosterEntryId,
      candidateProfileId: rosterProfileId,
      previousSessionId: rosterPrevious,
    });
    await repo().approve(ctx, {
      examId: rosterExam,
      requestId: rosterRequestId,
      approvedBy: issuedBy,
      now,
      verificationBasis: "roster entry verified",
    });
    await expect(
      repo().hasPendingUnrosteredByExam(ctx, rosterExam, now),
    ).resolves.toBe(false);
  }, 20_000);
});

describe("admissionRecoveryRepo federated handoff (0056)", () => {
  /**
   * D7.1 proposal row (staff proposes a federated handoff): roster locator
   * empty, candidate + previous session bound, `requested_by` records the
   * proposer, the one-time handoff code exists only as its digest, and the
   * device digest stays empty until the candidate's new device initiates.
   */
  async function createHandoffProposal(input: {
    examId: string;
    candidateProfileId: string;
    previousSessionId: string;
    handoffCodeDigest: string;
    expiresAt?: Date;
  }): Promise<string> {
    const now = new Date();
    const row = await repo().create(ctx, {
      id: randomUUID(),
      examId: input.examId,
      rosterEntryId: null,
      candidateProfileId: input.candidateProfileId,
      previousSessionId: input.previousSessionId,
      requestedBy: issuedBy,
      handoffCodeDigest: input.handoffCodeDigest,
      deviceTokenDigest: null,
      now,
      expiresAt: input.expiresAt ?? new Date(now.getTime() + 300_000),
    });
    return row.id;
  }

  it("creates a federated handoff proposal with requested_by and the handoff digest, device digest pending", async () => {
    const examId = await createExam();
    const profileId = await createProfile("provisional");
    const credentialId = await createCredential(examId, null);
    const previousSessionId = await createSession({
      examId,
      rosterEntryId: null,
      candidateProfileId: profileId,
      createdByCredentialId: credentialId,
    });
    const handoffCodeDigest = digest();

    const requestId = await createHandoffProposal({
      examId,
      candidateProfileId: profileId,
      previousSessionId,
      handoffCodeDigest,
    });

    const row = await repo().findByIdUnanchored(requestId);
    expect(row?.requestedBy).toBe(issuedBy);
    expect(row?.handoffCodeDigest).toBe(handoffCodeDigest);
    expect(row?.deviceTokenDigest).toBeNull();
    expect(row?.approvedAt).toBeNull();
    expect(row?.consumedAt).toBeNull();
  });

  it("findPendingByHandoffCodeDigest resolves only the unexpired, unapproved, unconsumed proposal", async () => {
    const examId = await createExam();
    const profileId = await createProfile("provisional");
    const credentialId = await createCredential(examId, null);
    const previousSessionId = await createSession({
      examId,
      rosterEntryId: null,
      candidateProfileId: profileId,
      createdByCredentialId: credentialId,
    });
    const now = new Date();

    const pendingDigest = digest();
    const consumedDigest = digest();
    const expiredDigest = digest();

    const insertProposal = (handoffCodeDigest: string) =>
      db
        .insert(schema.admissionSessionRecoveryRequests)
        .values({
          id: randomUUID(),
          organizationId: orgId,
          examId,
          rosterEntryId: null,
          candidateProfileId: profileId,
          previousSessionId,
          requestedBy: issuedBy,
          handoffCodeDigest,
          deviceTokenDigest: null,
          expiresAt: new Date(now.getTime() + 300_000),
          createdAt: now,
          updatedAt: now,
        })
        .returning();

    const consumed = (await insertProposal(consumedDigest))[0]!;
    const claimedSessionId = await createSession({
      examId,
      rosterEntryId: null,
      candidateProfileId: profileId,
      createdByCredentialId: credentialId,
    });
    await db
      .update(schema.admissionSessionRecoveryRequests)
      .set({
        approvedAt: now,
        approvedBy: issuedBy,
        consumedAt: now,
        newSessionId: claimedSessionId,
        updatedAt: now,
      })
      .where(eq(schema.admissionSessionRecoveryRequests.id, consumed.id));

    const expired = (await insertProposal(expiredDigest))[0]!;
    // The table CHECK pins expires_at >= created_at, so age BOTH columns
    // together (same approach as the provisional clearance test above).
    await db
      .update(schema.admissionSessionRecoveryRequests)
      .set({
        createdAt: new Date(now.getTime() - 7_200_000),
        updatedAt: new Date(now.getTime() - 7_200_000),
        expiresAt: new Date(now.getTime() - 3_600_000),
      })
      .where(eq(schema.admissionSessionRecoveryRequests.id, expired.id));

    await insertProposal(pendingDigest);

    const pending = await repo().findPendingByHandoffCodeDigest({
      handoffCodeDigest: pendingDigest,
      now,
    });
    expect(pending?.handoffCodeDigest).toBe(pendingDigest);
    expect(pending?.approvedAt).toBeNull();
    expect(pending?.consumedAt).toBeNull();

    expect(
      await repo().findPendingByHandoffCodeDigest({
        handoffCodeDigest: consumedDigest,
        now,
      }),
    ).toBeNull();
    expect(
      await repo().findPendingByHandoffCodeDigest({
        handoffCodeDigest: expiredDigest,
        now,
      }),
    ).toBeNull();
    expect(
      await repo().findPendingByHandoffCodeDigest({
        handoffCodeDigest: digest(),
        now,
      }),
    ).toBeNull();
  });
});
