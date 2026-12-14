import { randomUUID } from "node:crypto";
import type { RequestContext } from "@exam/domain";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, count, eq } from "drizzle-orm";
import { createDatabase } from "../database.js";
import { schema } from "../schema/pg.js";
import { getWorkerScopedTestDb } from "../testDb.js";
import { executeInTransaction, type Database } from "../types.js";
import { createAdmissionCredentialRepo } from "./admissionCredentialRepo.js";
import { createAdmissionSessionRepo } from "./admissionSessionRepo.js";
import { createCandidateRepo } from "./candidateRepo.js";

/**
 * ADR-031 D2.1 / D2.4 / D2.5 / SI6 (#645, migration 0055) — the provisional
 * redemption transaction under REAL concurrency.
 *
 * One ticket is at most one candidate: the credential CAS is the sole
 * arbiter, and the winner's transaction inserts exactly ONE provisional
 * profile and ONE unrostered session attributed to that credential. The
 * loser creates neither. This is the storage-level contract the C3.2d route
 * composes (audit and enrollment are route-layer concerns).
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
let connectionA: Awaited<ReturnType<typeof createDatabase>>;
let connectionB: Awaited<ReturnType<typeof createDatabase>>;
let orgId: string;
let examId: string;
let issuedBy: string;
let ctx: RequestContext;

const digest = () => randomUUID().replace(/-/g, "").repeat(2).slice(0, 64);

beforeAll(async () => {
  const isolated = await getWorkerScopedTestDb();
  db = isolated.db;
  cleanup = isolated.cleanup;
  connectionA = await createDatabase(isolated.databaseUrl, isolated.schemaName);
  connectionB = await createDatabase(isolated.databaseUrl, isolated.schemaName);

  const now = new Date();
  orgId = randomUUID();
  issuedBy = randomUUID();
  await db.insert(schema.organizations).values({
    id: orgId,
    name: "Provisional Redemption Org",
    displayName: "Provisional Redemption Org",
    slug: `pr-${orgId.slice(0, 8)}`,
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(schema.users).values({
    id: issuedBy,
    organizationId: orgId,
    username: `pr-${issuedBy.slice(0, 8)}`,
    passwordHash: "x",
    name: "Provisional issuer",
    role: "Admin",
    isActive: true,
    createdAt: now,
    updatedAt: now,
  });
  const courseId = randomUUID();
  await db.insert(schema.courses).values({
    id: courseId,
    organizationId: orgId,
    name: "Provisional Redemption Course",
    code: `PR-${courseId.slice(0, 4)}`,
    description: "",
    createdAt: now,
    updatedAt: now,
  });
  examId = randomUUID();
  await db.insert(schema.exams).values({
    id: examId,
    organizationId: orgId,
    title: "Provisional Redemption Exam",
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
  ctx = createContext(orgId);
}, 120_000);

afterAll(async () => {
  await connectionA.sql.end();
  await connectionB.sql.end();
  await cleanup?.();
}, 30_000);

describe("provisional redemption concurrency (0055)", () => {
  it("converges on exactly one winner, one provisional profile and one unrostered session", async () => {
    const now = new Date();
    const credentialId = randomUUID();
    const tokenDigest = digest();
    await db.insert(schema.admissionCredentials).values({
      id: credentialId,
      organizationId: orgId,
      examId,
      rosterEntryId: null as never,
      tokenDigest,
      issuedAt: now,
      expiresAt: new Date(now.getTime() + 3_600_000),
      issuedBy,
      operationId: `pr-${credentialId}`,
      createdAt: now,
      updatedAt: now,
    });

    let readyCount = 0;
    let signalReady!: () => void;
    const bothReady = new Promise<void>((resolve) => {
      signalReady = resolve;
    });

    const redeem = (connection: typeof connectionA) =>
      executeInTransaction(connection.db, async (tx) => {
        readyCount += 1;
        if (readyCount === 2) signalReady();
        await bothReady;

        const consumed = await createAdmissionCredentialRepo(
          tx,
        ).consumeByTokenDigest({ organizationId: orgId }, { tokenDigest, now });
        if (!consumed) return null;

        const profile = await createCandidateRepo(tx).createUnboundProfile(
          { organizationId: orgId },
          { source: "provisional", now },
        );
        const session = await createAdmissionSessionRepo(tx).create(
          { organizationId: orgId },
          {
            examId,
            rosterEntryId: null,
            candidateProfileId: profile.id,
            tokenDigest: digest(),
            issuedAt: now,
            expiresAt: new Date(now.getTime() + 3_600_000),
            createdByCredentialId: consumed.id,
          },
        );
        return { profileId: profile.id, sessionId: session.id };
      });

    const [first, second] = await Promise.all([
      redeem(connectionA),
      redeem(connectionB),
    ]);

    const winners = [first, second].filter((result) => result !== null);
    expect(winners).toHaveLength(1);
    const winner = winners[0]!;

    const profiles = await db
      .select()
      .from(schema.candidateProfiles)
      .where(
        and(
          eq(schema.candidateProfiles.organizationId, orgId),
          eq(schema.candidateProfiles.source, "provisional"),
        ),
      );
    expect(profiles).toHaveLength(1);
    expect(profiles[0]!.id).toBe(winner.profileId);
    expect(profiles[0]!.userId).toBeNull();
    expect(profiles[0]!.fields).toEqual({});

    const sessions = await db
      .select()
      .from(schema.admissionSessions)
      .where(eq(schema.admissionSessions.examId, examId));
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.id).toBe(winner.sessionId);
    expect(sessions[0]!.rosterEntryId).toBeNull();
    expect(sessions[0]!.candidateProfileId).toBe(winner.profileId);
    expect(sessions[0]!.createdByCredentialId).toBe(credentialId);

    const credentialRows = await db
      .select()
      .from(schema.admissionCredentials)
      .where(eq(schema.admissionCredentials.id, credentialId));
    expect(credentialRows[0]!.consumedAt).not.toBeNull();
    expect(credentialRows[0]!.revokedAt).toBeNull();

    const totals = await db
      .select({ value: count() })
      .from(schema.candidateProfiles)
      .where(
        and(
          eq(schema.candidateProfiles.organizationId, orgId),
          eq(schema.candidateProfiles.source, "provisional"),
        ),
      );
    expect(Number(totals[0]?.value ?? 0)).toBe(1);
  }, 30_000);
});
