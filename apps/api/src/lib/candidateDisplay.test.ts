import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CANDIDATE_DISPLAY_PLACEHOLDER } from "@exam/domain";
import type { Database, TenantContext } from "@exam/db/types";
import { getIsolatedTestDb } from "@exam/db/testDb";
import { schema } from "@exam/db/schema/pg";
import {
  createCandidateDisplayProjector,
  resolveCandidateActorNames,
} from "./candidateDisplay.js";

/**
 * Audit actor-name resolution for `candidate:<profileId>` actors
 * (ADR-030 D6-2 / ADR-031 D2.5):
 *
 *   1. a bound same-org account projects `users.name`;
 *   2. an unbound profile projects its frozen roster snapshot;
 *   3. ambiguous snapshots (the same profile carries multiple DIFFERENT
 *      roster snapshots) project the explicit placeholder — never one
 *      arbitrary row.
 *
 * The resolution map must carry an entry for every requested candidate actor
 * (no dropped rows) and must not invent a name for non-candidate actors.
 */
const NOW = new Date("2026-01-01T00:00:00.000Z");

let db: Database;
let cleanup: (() => Promise<void>) | undefined;
let orgId: string;
let courseId: string;
let examA: string;
let examB: string;
let ctx: TenantContext;
let boundProfileId: string;
let boundWithSnapshotProfileId: string;
let singleSnapshotProfileId: string;
let ambiguousSnapshotProfileId: string;
let noSnapshotProfileId: string;
let provisionalProfileId: string;
let federatedProfileId: string;

async function insertExam(id: string, title: string): Promise<void> {
  await db.insert(schema.exams).values({
    id,
    organizationId: orgId,
    title,
    description: "",
    courseId,
    status: "open",
    timingMode: "timed_window",
    durationMinutes: 60,
    openAt: new Date(NOW.getTime() - 86_400_000),
    closeAt: new Date(NOW.getTime() + 86_400_000),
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
      requireSingleActiveDevice: false,
      batchSize: 10,
      batchInterval: 3,
      restrictIp: false,
      requireLockdown: false,
      showResultImmediately: true,
    },
    retakePolicy: "unlimited",
    scoreStrategy: "highest",
    maxAttempts: 1,
    createdAt: NOW,
    updatedAt: NOW,
  });
}

async function insertRosterEntry(
  examId: string,
  candidateProfileId: string,
  registrationKey: string,
  snapshotName: string,
): Promise<void> {
  await db.insert(schema.examRosterEntries).values({
    id: randomUUID(),
    organizationId: orgId,
    examId,
    registrationKey,
    snapshot: { name: snapshotName },
    candidateProfileId,
    status: "claimed",
    revokedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
  });
}

beforeAll(async () => {
  const isolated = await getIsolatedTestDb("candidate-display");
  db = isolated.db;
  cleanup = isolated.cleanup;
  orgId = randomUUID();
  ctx = { organizationId: orgId };

  await db.insert(schema.organizations).values({
    id: orgId,
    name: "Candidate Display Org",
    displayName: "Candidate Display Org",
    slug: `candidate-display-${orgId.slice(0, 8)}`,
    createdAt: NOW,
    updatedAt: NOW,
  });

  courseId = randomUUID();
  await db.insert(schema.courses).values({
    id: courseId,
    organizationId: orgId,
    name: "Candidate Display Course",
    code: `CD-${courseId.slice(0, 8)}`,
    description: "",
    createdAt: NOW,
    updatedAt: NOW,
  });
  examA = randomUUID();
  examB = randomUUID();
  await insertExam(examA, "Candidate Display Exam A");
  await insertExam(examB, "Candidate Display Exam B");

  const boundUserId = randomUUID();
  const boundWithSnapshotUserId = randomUUID();
  await db.insert(schema.users).values([
    {
      id: boundUserId,
      organizationId: orgId,
      username: `bound-${boundUserId}`,
      passwordHash: "hash",
      name: "绑定账号姓名",
      role: "Candidate",
      isActive: true,
      createdAt: NOW,
      updatedAt: NOW,
    },
    {
      id: boundWithSnapshotUserId,
      organizationId: orgId,
      username: `bound-snap-${boundWithSnapshotUserId}`,
      passwordHash: "hash",
      name: "绑定账号姓名",
      role: "Candidate",
      isActive: true,
      createdAt: NOW,
      updatedAt: NOW,
    },
  ]);

  boundProfileId = randomUUID();
  boundWithSnapshotProfileId = randomUUID();
  singleSnapshotProfileId = randomUUID();
  ambiguousSnapshotProfileId = randomUUID();
  noSnapshotProfileId = randomUUID();
  provisionalProfileId = randomUUID();
  federatedProfileId = randomUUID();
  await db.insert(schema.candidateProfiles).values([
    {
      id: boundProfileId,
      organizationId: orgId,
      userId: boundUserId,
      fields: {},
      source: "account",
      createdAt: NOW,
      updatedAt: NOW,
    },
    {
      id: boundWithSnapshotProfileId,
      organizationId: orgId,
      userId: boundWithSnapshotUserId,
      fields: {},
      source: "account",
      createdAt: NOW,
      updatedAt: NOW,
    },
    {
      id: singleSnapshotProfileId,
      organizationId: orgId,
      userId: null,
      fields: {},
      source: "roster",
      createdAt: NOW,
      updatedAt: NOW,
    },
    {
      id: ambiguousSnapshotProfileId,
      organizationId: orgId,
      userId: null,
      fields: {},
      source: "roster",
      createdAt: NOW,
      updatedAt: NOW,
    },
    {
      id: noSnapshotProfileId,
      organizationId: orgId,
      userId: null,
      fields: {},
      source: "roster",
      createdAt: NOW,
      updatedAt: NOW,
    },
    {
      id: provisionalProfileId,
      organizationId: orgId,
      userId: null,
      fields: {},
      source: "provisional",
      createdAt: NOW,
      updatedAt: NOW,
    },
    {
      id: federatedProfileId,
      organizationId: orgId,
      userId: null,
      fields: {},
      source: "federated",
      createdAt: NOW,
      updatedAt: NOW,
    },
  ]);

  await insertRosterEntry(
    examA,
    singleSnapshotProfileId,
    `single-${singleSnapshotProfileId}`,
    "名册冻结姓名",
  );
  // The account name outranks every roster snapshot.
  await insertRosterEntry(
    examA,
    boundWithSnapshotProfileId,
    `bound-${boundWithSnapshotProfileId}`,
    "不应使用的快照姓名",
  );
  // Same profile, two DIFFERENT frozen snapshots in two exams → ambiguous.
  await insertRosterEntry(
    examA,
    ambiguousSnapshotProfileId,
    `amb-a-${ambiguousSnapshotProfileId}`,
    "歧义快照甲",
  );
  await insertRosterEntry(
    examB,
    ambiguousSnapshotProfileId,
    `amb-b-${ambiguousSnapshotProfileId}`,
    "歧义快照乙",
  );
}, 30_000);

afterAll(async () => {
  await cleanup?.();
}, 30_000);

describe("createCandidateDisplayProjector", () => {
  it("does not read roster snapshots when the account name already wins", async () => {
    // Any DB access would throw: the first priority must short-circuit before
    // `createExamRosterRepo(db).listByExam`.
    const explosiveDb = new Proxy(
      {},
      {
        get() {
          throw new Error(
            "account-only projection must not read exam roster rows",
          );
        },
      },
    ) as Database;
    const projector = createCandidateDisplayProjector(explosiveDb, ctx);
    await expect(
      projector.nameFor(examA, boundProfileId, "绑定账号姓名", "account"),
    ).resolves.toBe("绑定账号姓名");
  });

  it("maps the placeholder from the caller-supplied profile source", async () => {
    const projector = createCandidateDisplayProjector(db, ctx);
    await expect(
      projector.nameFor(examA, noSnapshotProfileId, null, "roster"),
    ).resolves.toBe(CANDIDATE_DISPLAY_PLACEHOLDER);
    await expect(
      projector.nameFor(examA, provisionalProfileId, null, "provisional"),
    ).resolves.toBe("临时考生");
    await expect(
      projector.nameFor(examA, federatedProfileId, null, "federated"),
    ).resolves.toBe("外部考生");
  });
});

describe("resolveCandidateActorNames", () => {
  it("resolves account names for bound profiles and the frozen snapshot for unbound profiles", async () => {
    const actorIds = [
      `candidate:${boundProfileId}`,
      `candidate:${singleSnapshotProfileId}`,
      `candidate:${noSnapshotProfileId}`,
      `candidate:${provisionalProfileId}`,
      `candidate:${federatedProfileId}`,
      `user:${randomUUID()}`,
    ];
    const resolved = await resolveCandidateActorNames(db, ctx, actorIds);

    expect(resolved.get(`candidate:${boundProfileId}`)).toBe("绑定账号姓名");
    expect(resolved.get(`candidate:${singleSnapshotProfileId}`)).toBe(
      "名册冻结姓名",
    );
    expect(resolved.get(`candidate:${noSnapshotProfileId}`)).toBe(
      CANDIDATE_DISPLAY_PLACEHOLDER,
    );
    expect(resolved.get(`candidate:${provisionalProfileId}`)).toBe("临时考生");
    expect(resolved.get(`candidate:${federatedProfileId}`)).toBe("外部考生");
    // Every requested candidate actor keeps an entry (no dropped rows);
    // non-candidate actors are not projected by this resolver.
    expect(resolved.size).toBe(5);
    for (const actorId of actorIds.slice(0, 5)) {
      expect(resolved.has(actorId)).toBe(true);
    }
  });

  it("prefers the account name over a roster snapshot for a bound profile", async () => {
    const resolved = await resolveCandidateActorNames(db, ctx, [
      `candidate:${boundWithSnapshotProfileId}`,
    ]);
    expect(resolved.get(`candidate:${boundWithSnapshotProfileId}`)).toBe(
      "绑定账号姓名",
    );
  });

  it("uses the explicit placeholder when one profile has multiple different snapshots", async () => {
    const resolved = await resolveCandidateActorNames(db, ctx, [
      `candidate:${ambiguousSnapshotProfileId}`,
    ]);
    const name = resolved.get(`candidate:${ambiguousSnapshotProfileId}`);
    expect(name).toBe(CANDIDATE_DISPLAY_PLACEHOLDER);
    expect(name).not.toBe("歧义快照甲");
    expect(name).not.toBe("歧义快照乙");
    expect(name).not.toBe("-");
  });
});
