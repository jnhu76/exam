import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { schema } from "../schema/pg.js";
import { getWorkerScopedTestDb } from "../testDb.js";
import type { Database } from "../types.js";
import type { createExternalResultQueryRepo } from "./externalResultQueryRepo.js";

/**
 * SQL semantics of the external-result convergence query repository
 * (ADR-031 D8.3 :1587-1597, D14 :2114-2115, #645) on the REAL PostgreSQL
 * store.
 *
 * PROTOCOL: the repository contract is acquired with a per-test dynamic
 * import behind an explicit missing-contract precondition assertion (see
 * requireContractModule), and the type-side import keeps every call
 * type-checked against the same module. Every case seeds its fixtures
 * directly through the schema and asserts only what PostgreSQL returns —
 * the suite holds only while the repository's SQL semantics hold on the
 * real store, never by mock.
 *
 * Proven here, per clause (D8.3 :1587-1597):
 *
 *   - the convergence candidate set starts FROM the bindings: rows are the
 *     graded attempts of (candidate, exam) pairs where the SAME issuer
 *     holds an active exam binding AND the candidate holds that issuer's
 *     active identity binding. D14 :2114-2115 pins the query plan to the
 *     binding-driven shape — graded attempts that no binding pair covers
 *     never enter the candidate set no matter how many of them exist, so
 *     the scan cost tracks the integration size, not the org's attempt
 *     volume, and exam_attempts is never the driving relation;
 *   - a revoked exam binding or a revoked identity binding drops the pair;
 *     the issuer pre-filter (due item 4) drops disabled issuers and
 *     issuers without a webhook endpoint;
 *   - rows are scoped to the context organization;
 *   - the visibility gate (due item 1) is NOT recomputed here — the SQL
 *     only bounds the candidate set to graded attempts; the scan applies
 *     resolveCandidateResultVisibility per attempt;
 *   - listDeliveryIssuers is the scan's per-organization issuer walk and
 *     getDeliveryTarget is the delivery loop's webhook_endpoint_url/enabled
 *     read point — the external-result module may not import
 *     externalIssuerRepo, so this repository owns both reads.
 */

type ExternalResultQueryRepo = ReturnType<typeof createExternalResultQueryRepo>;

/**
 * Red-first contract precondition: the C5.5 implementation module must
 * exist before any behavior can be exercised against it. While it is
 * absent the suite fails with THIS explicit assertion — the deliberate
 * missing-contract red — never with a bare module-resolution error, which
 * would be indistinguishable from a broken import path. The guard is
 * scoped: only the truly-absent implementation file takes the branch; a
 * present-but-broken module propagates its real import error unchanged.
 */
function requireContractModule(
  contractName: string,
  relativePath: string,
): void {
  expect(
    existsSync(new URL(relativePath, import.meta.url)),
    `${contractName} is not implemented yet — C5.5 red-first (missing contract: ${relativePath})`,
  ).toBe(true);
}

interface IssuerLane {
  issuerId: string;
  issuerKey: string;
  externalExamKey: string;
  externalSubject: string;
}

interface QueryWorld {
  orgId: string;
  examId: string;
  profileId: string;
  enrollmentId: string;
  attemptId: string;
  issuerId: string;
  issuerKey: string;
  externalExamKey: string;
  externalSubject: string;
}

/** The gradedAt every graded fixture attempt carries (stable ISO assertion). */
const GRADED_AT = new Date("2026-06-30T12:00:00.000Z");

type IssuerOverrides = {
  status?: "enabled" | "disabled";
  webhookEndpointUrl?: string | null;
};

async function createOrg(db: Database): Promise<string> {
  const orgId = randomUUID();
  const now = new Date();
  await db.insert(schema.organizations).values({
    id: orgId,
    name: "External Result Query Org",
    displayName: "External Result Query Org",
    slug: `erq-${orgId.slice(0, 8)}`,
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

async function seedExamBinding(
  db: Database,
  orgId: string,
  examId: string,
  lane: IssuerLane,
  status: "active" | "revoked" = "active",
): Promise<string> {
  const bindingId = randomUUID();
  const now = new Date();
  await db.insert(schema.externalExamBindings).values({
    id: bindingId,
    organizationId: orgId,
    issuerId: lane.issuerId,
    externalExamKey: lane.externalExamKey,
    examId,
    status,
    createdBy: "seed",
    createdAt: now,
    updatedAt: now,
  });
  return bindingId;
}

async function seedIdentityBinding(
  db: Database,
  orgId: string,
  profileId: string,
  lane: IssuerLane,
  status: "active" | "revoked" = "active",
): Promise<string> {
  const bindingId = randomUUID();
  const now = new Date();
  await db.insert(schema.externalIdentityBindings).values({
    id: bindingId,
    organizationId: orgId,
    issuerId: lane.issuerId,
    externalSubject: lane.externalSubject,
    candidateProfileId: profileId,
    status,
    origin: "staff",
    createdBy: "seed",
    createdAt: now,
    updatedAt: now,
  });
  return bindingId;
}

async function seedExam(
  db: Database,
  orgId: string,
  opts: {
    resultPublicationMode?: "immediate" | "manual" | "after_grading";
  } = {},
): Promise<string> {
  const examId = randomUUID();
  const now = new Date();
  await db.insert(schema.exams).values({
    id: examId,
    organizationId: orgId,
    title: "External result query exam",
    description: "",
    courseId: await seedCourse(db, orgId),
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
      showResultImmediately: false,
    },
    retakePolicy: "unlimited",
    scoreStrategy: "highest",
    maxAttempts: 3,
    resultPublicationMode: opts.resultPublicationMode ?? "immediate",
    createdAt: now,
    updatedAt: now,
  });
  return examId;
}

async function seedCourse(db: Database, orgId: string): Promise<string> {
  const courseId = randomUUID();
  const now = new Date();
  await db.insert(schema.courses).values({
    id: courseId,
    organizationId: orgId,
    name: "External result query course",
    code: `erq-${courseId.slice(0, 8)}`,
    description: "",
    createdAt: now,
    updatedAt: now,
  });
  return courseId;
}

async function seedCandidateProfile(
  db: Database,
  orgId: string,
): Promise<string> {
  const profileId = randomUUID();
  const now = new Date();
  await db.insert(schema.candidateProfiles).values({
    id: profileId,
    organizationId: orgId,
    userId: null,
    fields: {},
    source: "federated",
    createdAt: now,
    updatedAt: now,
  });
  return profileId;
}

async function seedEnrollment(
  db: Database,
  input: {
    orgId: string;
    examId: string;
    candidateProfileId: string;
    attemptCount: number;
  },
): Promise<string> {
  const enrollmentId = randomUUID();
  const now = new Date();
  await db.insert(schema.examEnrollments).values({
    id: enrollmentId,
    organizationId: input.orgId,
    examId: input.examId,
    candidateId: input.candidateProfileId,
    status: "completed",
    attemptCount: input.attemptCount,
    createdAt: now,
    updatedAt: now,
  });
  return enrollmentId;
}

/** Seeds one attempt row at the requested lifecycle/scoring state. */
async function seedAttempt(
  db: Database,
  input: {
    orgId: string;
    examId: string;
    enrollmentId: string;
    candidateProfileId: string;
    attemptNo: number;
    status?: "graded" | "submitted" | "in_progress";
    gradingStatus?: "auto_graded" | "pending_manual" | "fully_graded";
  },
): Promise<string> {
  const attemptId = randomUUID();
  const now = new Date();
  const status = input.status ?? "graded";
  const graded = status === "graded";
  await db.insert(schema.examAttempts).values({
    id: attemptId,
    organizationId: input.orgId,
    examId: input.examId,
    enrollmentId: input.enrollmentId,
    candidateId: input.candidateProfileId,
    attemptNo: input.attemptNo,
    status,
    questionSnapshot: [],
    answers: [],
    gradingResult: graded ? [] : null,
    score: graded ? 88.5 : null,
    passed: graded ? true : null,
    startedAt: now,
    submittedAt: status === "in_progress" ? null : now,
    gradedAt: graded ? GRADED_AT : null,
    gradingStatus: input.gradingStatus ?? (graded ? "fully_graded" : null),
    createdAt: now,
    updatedAt: now,
  });
  return attemptId;
}

/**
 * One fully bound delivery lane: org + exam + candidate profile + enrollment
 * + graded attempt + enabled issuer with a webhook + both bindings active.
 */
async function createBoundGradedWorld(
  db: Database,
  overrides: IssuerOverrides & {
    examBindingStatus?: "active" | "revoked";
    identityBindingStatus?: "active" | "revoked";
  } = {},
): Promise<QueryWorld> {
  const orgId = await createOrg(db);
  const examId = await seedExam(db, orgId);
  const profileId = await seedCandidateProfile(db, orgId);
  const enrollmentId = await seedEnrollment(db, {
    orgId,
    examId,
    candidateProfileId: profileId,
    attemptCount: 1,
  });
  const attemptId = await seedAttempt(db, {
    orgId,
    examId,
    enrollmentId,
    candidateProfileId: profileId,
    attemptNo: 1,
  });
  const lane = await createIssuer(db, orgId, overrides);
  await seedExamBinding(db, orgId, examId, lane, overrides.examBindingStatus);
  await seedIdentityBinding(
    db,
    orgId,
    profileId,
    lane,
    overrides.identityBindingStatus,
  );
  return { orgId, examId, profileId, enrollmentId, attemptId, ...lane };
}

describe("externalResultQueryRepo", () => {
  let db: Database;
  let cleanupDb: (() => Promise<void>) | undefined;
  let repo: ExternalResultQueryRepo;

  /**
   * The worker-scoped fixture is acquired once per file — its first call
   * performs the once-per-file reset boundary. Fixture seeding happens
   * BEFORE the per-test contract acquisition below, so a broken fixture
   * would surface as a SQL error, never as the expected missing-module
   * failure.
   */
  beforeAll(async () => {
    const result = await getWorkerScopedTestDb();
    db = result.db;
    cleanupDb = result.cleanup;
  }, 30_000);

  async function setupRepo(): Promise<ExternalResultQueryRepo> {
    requireContractModule(
      "externalResultQueryRepo",
      "./externalResultQueryRepo.ts",
    );
    const mod = await import("./externalResultQueryRepo.js");
    return mod.createExternalResultQueryRepo(db);
  }

  afterAll(async () => {
    await cleanupDb?.();
  }, 30_000);

  describe("listConvergenceCandidates (binding-driven candidate set)", () => {
    it("returns bound graded attempts joined with the binding triple, exam and attempt rows", async () => {
      const world = await createBoundGradedWorld(db);
      repo = await setupRepo();

      const candidates = await repo.listConvergenceCandidates(
        { organizationId: world.orgId },
        { issuerId: world.issuerId },
      );

      expect(candidates).toHaveLength(1);
      const candidate = candidates[0]!;
      expect(candidate.issuer.issuerKey).toBe(world.issuerKey);
      expect(candidate.examBinding.externalExamKey).toBe(world.externalExamKey);
      expect(candidate.examBinding.examId).toBe(world.examId);
      expect(candidate.identityBinding.externalSubject).toBe(
        world.externalSubject,
      );
      expect(candidate.identityBinding.candidateProfileId).toBe(
        world.profileId,
      );
      expect(candidate.exam.id).toBe(world.examId);
      expect(candidate.attempt.id).toBe(world.attemptId);
      expect(candidate.attempt.attemptNo).toBe(1);
    });

    it("never derives candidates from attempts alone: unbound graded attempts on a bound exam stay out", async () => {
      const world = await createBoundGradedWorld(db);
      // A volume of graded attempts that no binding pair covers — an
      // attempts-driven scan would return them; the binding-driven set must
      // not (D14 :2114-2115).
      for (let i = 0; i < 8; i += 1) {
        const unboundProfileId = await seedCandidateProfile(db, world.orgId);
        const unboundEnrollmentId = await seedEnrollment(db, {
          orgId: world.orgId,
          examId: world.examId,
          candidateProfileId: unboundProfileId,
          attemptCount: 1,
        });
        await seedAttempt(db, {
          orgId: world.orgId,
          examId: world.examId,
          enrollmentId: unboundEnrollmentId,
          candidateProfileId: unboundProfileId,
          attemptNo: 1,
        });
      }
      repo = await setupRepo();

      const candidates = await repo.listConvergenceCandidates(
        { organizationId: world.orgId },
        { issuerId: world.issuerId },
      );

      expect(candidates).toHaveLength(1);
      expect(candidates[0]!.attempt.id).toBe(world.attemptId);
    });

    it("drops the pair when the exam binding is revoked", async () => {
      const world = await createBoundGradedWorld(db, {
        examBindingStatus: "revoked",
      });
      repo = await setupRepo();

      const candidates = await repo.listConvergenceCandidates(
        { organizationId: world.orgId },
        { issuerId: world.issuerId },
      );

      expect(candidates).toEqual([]);
    });

    it("drops the pair when the identity binding is revoked", async () => {
      const world = await createBoundGradedWorld(db, {
        identityBindingStatus: "revoked",
      });
      repo = await setupRepo();

      const candidates = await repo.listConvergenceCandidates(
        { organizationId: world.orgId },
        { issuerId: world.issuerId },
      );

      expect(candidates).toEqual([]);
    });

    it("requires both binding sides to belong to the same issuer (intersection, not union)", async () => {
      const orgId = await createOrg(db);
      const examId = await seedExam(db, orgId);
      const profileId = await seedCandidateProfile(db, orgId);
      const enrollmentId = await seedEnrollment(db, {
        orgId,
        examId,
        candidateProfileId: profileId,
        attemptCount: 1,
      });
      await seedAttempt(db, {
        orgId,
        examId,
        enrollmentId,
        candidateProfileId: profileId,
        attemptNo: 1,
      });
      const examOnlyIssuer = await createIssuer(db, orgId);
      const identityOnlyIssuer = await createIssuer(db, orgId);
      await seedExamBinding(db, orgId, examId, examOnlyIssuer);
      await seedIdentityBinding(db, orgId, profileId, identityOnlyIssuer);
      repo = await setupRepo();

      const forExamOnlyIssuer = await repo.listConvergenceCandidates(
        { organizationId: orgId },
        { issuerId: examOnlyIssuer.issuerId },
      );
      const forIdentityOnlyIssuer = await repo.listConvergenceCandidates(
        { organizationId: orgId },
        { issuerId: identityOnlyIssuer.issuerId },
      );

      expect(forExamOnlyIssuer).toEqual([]);
      expect(forIdentityOnlyIssuer).toEqual([]);
    });

    it("bounds the candidate set to graded attempts", async () => {
      const world = await createBoundGradedWorld(db);
      await seedAttempt(db, {
        orgId: world.orgId,
        examId: world.examId,
        enrollmentId: world.enrollmentId,
        candidateProfileId: world.profileId,
        attemptNo: 2,
        status: "submitted",
        gradingStatus: "pending_manual",
      });
      repo = await setupRepo();

      const candidates = await repo.listConvergenceCandidates(
        { organizationId: world.orgId },
        { issuerId: world.issuerId },
      );

      expect(candidates).toHaveLength(1);
      expect(candidates[0]!.attempt.id).toBe(world.attemptId);
    });

    it("returns every graded attempt of the bound (candidate, exam) pair", async () => {
      const world = await createBoundGradedWorld(db);
      const secondAttemptId = await seedAttempt(db, {
        orgId: world.orgId,
        examId: world.examId,
        enrollmentId: world.enrollmentId,
        candidateProfileId: world.profileId,
        attemptNo: 2,
      });
      repo = await setupRepo();

      const candidates = await repo.listConvergenceCandidates(
        { organizationId: world.orgId },
        { issuerId: world.issuerId },
      );

      expect(candidates).toHaveLength(2);
      expect(candidates.map((c) => c.attempt.attemptNo).sort()).toEqual([1, 2]);
      expect(candidates.map((c) => c.attempt.id)).toContain(secondAttemptId);
    });

    it("pre-filters the issuer: disabled issuers and issuers without a webhook endpoint yield no candidates", async () => {
      const disabledWorld = await createBoundGradedWorld(db, {
        status: "disabled",
      });
      const webhooklessWorld = await createBoundGradedWorld(db, {
        webhookEndpointUrl: null,
      });
      repo = await setupRepo();

      const forDisabledIssuer = await repo.listConvergenceCandidates(
        { organizationId: disabledWorld.orgId },
        { issuerId: disabledWorld.issuerId },
      );
      const forWebhooklessIssuer = await repo.listConvergenceCandidates(
        { organizationId: webhooklessWorld.orgId },
        { issuerId: webhooklessWorld.issuerId },
      );

      expect(forDisabledIssuer).toEqual([]);
      expect(forWebhooklessIssuer).toEqual([]);
    });

    it("scopes candidates to the context organization", async () => {
      const world = await createBoundGradedWorld(db);
      const otherOrgId = await createOrg(db);
      repo = await setupRepo();

      const candidates = await repo.listConvergenceCandidates(
        { organizationId: otherOrgId },
        { issuerId: world.issuerId },
      );

      expect(candidates).toEqual([]);
    });
  });

  describe("listDeliveryIssuers (the scan's per-organization issuer walk)", () => {
    it("lists only enabled issuers with a webhook endpoint, scoped to the context organization", async () => {
      const orgId = await createOrg(db);
      const deliverable = await createIssuer(db, orgId);
      const webhookless = await createIssuer(db, orgId, {
        webhookEndpointUrl: null,
      });
      const disabled = await createIssuer(db, orgId, { status: "disabled" });
      const otherOrgId = await createOrg(db);
      await createIssuer(db, otherOrgId);
      repo = await setupRepo();

      const issuers = await repo.listDeliveryIssuers({
        organizationId: orgId,
      });

      expect(issuers.map((issuer) => issuer.id)).toEqual([
        deliverable.issuerId,
      ]);
      expect(issuers.map((issuer) => issuer.id)).not.toContain(
        webhookless.issuerId,
      );
      expect(issuers.map((issuer) => issuer.id)).not.toContain(
        disabled.issuerId,
      );
    });
  });

  describe("getDeliveryTarget (the delivery loop's webhook read point)", () => {
    it("returns the webhook endpoint and enabled flag for the issuer row", async () => {
      const orgId = await createOrg(db);
      const lane = await createIssuer(db, orgId);
      const disabledLane = await createIssuer(db, orgId, {
        status: "disabled",
      });
      repo = await setupRepo();

      const target = await repo.getDeliveryTarget(
        { organizationId: orgId },
        lane.issuerId,
      );
      const disabledTarget = await repo.getDeliveryTarget(
        { organizationId: orgId },
        disabledLane.issuerId,
      );
      const unknownTarget = await repo.getDeliveryTarget(
        { organizationId: orgId },
        randomUUID(),
      );

      expect(target).toEqual({
        webhookEndpointUrl: `https://upstream.example.com/hooks/${lane.issuerKey}`,
        enabled: true,
      });
      expect(disabledTarget).toEqual({
        webhookEndpointUrl: `https://upstream.example.com/hooks/${disabledLane.issuerKey}`,
        enabled: false,
      });
      expect(unknownTarget).toBeNull();
    });
  });
});

describe("findByIssuerResultKeyDigest + listVisibleForPull (the Pull read path, D8.6 :1706-1745)", () => {
  let db: Database;
  let cleanupDb: (() => Promise<void>) | undefined;
  let repo: ExternalResultQueryRepo;

  beforeAll(async () => {
    const result = await getWorkerScopedTestDb();
    db = result.db;
    cleanupDb = result.cleanup;
  }, 30_000);

  afterAll(async () => {
    await cleanupDb?.();
  }, 30_000);

  async function acquireRepo(): Promise<ExternalResultQueryRepo> {
    const mod = await import("./externalResultQueryRepo.js");
    return mod.createExternalResultQueryRepo(db);
  }

  /**
   * Seeds one graded attempt at an arbitrary gradedAt (cursor/ordering
   * control); `gradedAt: null` seeds the legacy/partial graded row the
   * visibility authority classifies not_graded.
   */
  async function seedGradedAttemptAt(input: {
    orgId: string;
    examId: string;
    enrollmentId: string;
    candidateProfileId: string;
    attemptNo: number;
    gradedAt: Date | null;
  }): Promise<string> {
    const attemptId = randomUUID();
    const now = new Date();
    const clockBase = input.gradedAt ?? GRADED_AT;
    await db.insert(schema.examAttempts).values({
      id: attemptId,
      organizationId: input.orgId,
      examId: input.examId,
      enrollmentId: input.enrollmentId,
      candidateId: input.candidateProfileId,
      attemptNo: input.attemptNo,
      status: "graded",
      questionSnapshot: [],
      answers: [],
      gradingResult: [],
      score: 88.5,
      passed: true,
      startedAt: new Date(clockBase.getTime() - 3_600_000),
      submittedAt: new Date(clockBase.getTime() - 60_000),
      gradedAt: input.gradedAt,
      gradingStatus: "fully_graded",
      createdAt: now,
      updatedAt: now,
    });
    return attemptId;
  }

  it("findByIssuerResultKeyDigest resolves exactly the owning issuer; unknown digests find nothing", async () => {
    const lane = await createIssuer(db, await createOrg(db));
    repo = await acquireRepo();

    const digest = randomUUID().replace(/-/g, "").repeat(2);
    await db
      .update(schema.externalIssuers)
      .set({ resultApiKeyDigest: digest })
      .where(eq(schema.externalIssuers.id, lane.issuerId));

    const matches = await repo.findByIssuerResultKeyDigest(digest);
    expect(matches).toHaveLength(1);
    expect(matches[0]!.id).toBe(lane.issuerId);
    expect(matches[0]!.organizationId).toBeDefined();
    expect(matches[0]!.issuerKey).toBe(lane.issuerKey);

    const unknown = await repo.findByIssuerResultKeyDigest(
      randomUUID().replace(/-/g, "").repeat(2),
    );
    expect(unknown).toEqual([]);
  });

  it("listVisibleForPull is binding-driven: another issuer's lane and another org's lane return nothing", async () => {
    const world = await createBoundGradedWorld(db);
    const otherOrgWorld = await createBoundGradedWorld(db);
    repo = await acquireRepo();

    const own = await repo.listVisibleForPull(
      { organizationId: world.orgId },
      {
        issuerId: world.issuerId,
        externalExamKey: world.externalExamKey,
        limit: 100,
      },
    );
    expect(own).toHaveLength(1);
    expect(own[0]!.attempt.id).toBe(world.attemptId);
    expect(own[0]!.issuer.issuerKey).toBe(world.issuerKey);
    expect(own[0]!.identityBinding.externalSubject).toBe(world.externalSubject);

    // Another issuer's externalExamKey under this context: unreachable.
    const foreign = await repo.listVisibleForPull(
      { organizationId: world.orgId },
      {
        issuerId: world.issuerId,
        externalExamKey: otherOrgWorld.externalExamKey,
        limit: 100,
      },
    );
    expect(foreign).toEqual([]);

    // The other org's own lane still answers under its own context.
    const otherOwn = await repo.listVisibleForPull(
      { organizationId: otherOrgWorld.orgId },
      {
        issuerId: otherOrgWorld.issuerId,
        externalExamKey: otherOrgWorld.externalExamKey,
        limit: 100,
      },
    );
    expect(otherOwn).toHaveLength(1);
  });

  it("unbound graded attempts and revoked bindings never enter the pull set", async () => {
    const world = await createBoundGradedWorld(db);
    repo = await acquireRepo();

    // A graded attempt of an UNBOUND candidate on the same bound exam.
    const strangerProfile = await seedCandidateProfile(db, world.orgId);
    const strangerEnrollment = await seedEnrollment(db, {
      orgId: world.orgId,
      examId: world.examId,
      candidateProfileId: strangerProfile,
      attemptCount: 1,
    });
    await seedGradedAttemptAt({
      orgId: world.orgId,
      examId: world.examId,
      enrollmentId: strangerEnrollment,
      candidateProfileId: strangerProfile,
      attemptNo: 1,
      gradedAt: GRADED_AT,
    });

    const revokedIdentity = await createBoundGradedWorld(db, {
      identityBindingStatus: "revoked",
    });
    const revokedExam = await createBoundGradedWorld(db, {
      examBindingStatus: "revoked",
    });

    const rows = await repo.listVisibleForPull(
      { organizationId: world.orgId },
      {
        issuerId: world.issuerId,
        externalExamKey: world.externalExamKey,
        limit: 100,
      },
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.attempt.id).toBe(world.attemptId);

    expect(
      await repo.listVisibleForPull(
        { organizationId: revokedIdentity.orgId },
        {
          issuerId: revokedIdentity.issuerId,
          externalExamKey: revokedIdentity.externalExamKey,
          limit: 100,
        },
      ),
    ).toEqual([]);
    expect(
      await repo.listVisibleForPull(
        { organizationId: revokedExam.orgId },
        {
          issuerId: revokedExam.issuerId,
          externalExamKey: revokedExam.externalExamKey,
          limit: 100,
        },
      ),
    ).toEqual([]);
  });

  it("orders by (gradedAt, externalSubject, attemptNo), limits, resumes after the cursor tuple, and filters by completedSince", async () => {
    const orderedWorld = await createBoundGradedWorld(db);
    repo = await acquireRepo();
    // Replace the world's default attempt (fixed GRADED_AT) with a trio whose
    // gradedAt ascends with attemptNo — the keyset ordering's happy shape.
    await db
      .delete(schema.examAttempts)
      .where(eq(schema.examAttempts.enrollmentId, orderedWorld.enrollmentId));
    const base = new Date("2026-06-30T10:00:00.000Z");
    const times = [
      new Date(base.getTime()),
      new Date(base.getTime() + 60_000),
      new Date(base.getTime() + 120_000),
    ];
    for (const [attemptNo, gradedAt] of times.entries()) {
      await seedGradedAttemptAt({
        orgId: orderedWorld.orgId,
        examId: orderedWorld.examId,
        enrollmentId: orderedWorld.enrollmentId,
        candidateProfileId: orderedWorld.profileId,
        attemptNo: attemptNo + 1,
        gradedAt,
      });
    }

    const page1 = await repo.listVisibleForPull(
      { organizationId: orderedWorld.orgId },
      {
        issuerId: orderedWorld.issuerId,
        externalExamKey: orderedWorld.externalExamKey,
        limit: 2,
      },
    );
    expect(page1.map((row) => row.attempt.attemptNo)).toEqual([1, 2]);

    const last = page1[page1.length - 1]!;
    const page2 = await repo.listVisibleForPull(
      { organizationId: orderedWorld.orgId },
      {
        issuerId: orderedWorld.issuerId,
        externalExamKey: orderedWorld.externalExamKey,
        limit: 2,
        cursor: {
          completedAt: last.attempt.gradedAt as Date,
          externalSubject: last.identityBinding.externalSubject,
          attemptNo: last.attempt.attemptNo,
        },
      },
    );
    expect(page2.map((row) => row.attempt.attemptNo)).toEqual([3]);

    const since = await repo.listVisibleForPull(
      { organizationId: orderedWorld.orgId },
      {
        issuerId: orderedWorld.issuerId,
        externalExamKey: orderedWorld.externalExamKey,
        limit: 100,
        completedSince: times[1]!,
      },
    );
    expect(since.map((row) => row.attempt.attemptNo)).toEqual([2, 3]);
  });

  it("graded attempts with a null graded_at are outside the pull set — no keyset tuple, never anchorable (#645 review)", async () => {
    const world = await createBoundGradedWorld(db);
    repo = await acquireRepo();

    // Legacy/partial graded rows: status='graded', graded_at IS NULL. The
    // visibility authority classifies them not_graded (invisible, EXSEM-018),
    // and they carry no position in the (gradedAt, externalSubject, attemptNo)
    // keyset order — the caller anchors every continuation on the last
    // examined row's tuple, so an unanchorable row must never enter the raw
    // candidate set.
    const legacy = await seedGradedAttemptAt({
      orgId: world.orgId,
      examId: world.examId,
      enrollmentId: world.enrollmentId,
      candidateProfileId: world.profileId,
      attemptNo: 2,
      gradedAt: null,
    });
    await seedGradedAttemptAt({
      orgId: world.orgId,
      examId: world.examId,
      enrollmentId: world.enrollmentId,
      candidateProfileId: world.profileId,
      attemptNo: 3,
      gradedAt: null,
    });

    const rows = await repo.listVisibleForPull(
      { organizationId: world.orgId },
      {
        issuerId: world.issuerId,
        externalExamKey: world.externalExamKey,
        limit: 100,
      },
    );
    expect(rows.map((row) => row.attempt.attemptNo)).toEqual([1]);

    // The unanchorable rows do not consume page capacity either — a page of
    // capacity 1 still delivers the one anchorable row, never a null-graded
    // row the caller could not anchor on.
    const capacity = await repo.listVisibleForPull(
      { organizationId: world.orgId },
      {
        issuerId: world.issuerId,
        externalExamKey: world.externalExamKey,
        limit: 1,
      },
    );
    expect(capacity.map((row) => row.attempt.attemptNo)).toEqual([1]);

    // Not a permanent loss: once grading completes, the row joins the set on
    // the next full sweep; the still-ungraded sibling stays out.
    await db
      .update(schema.examAttempts)
      .set({ gradedAt: GRADED_AT })
      .where(eq(schema.examAttempts.id, legacy));
    const sweep = await repo.listVisibleForPull(
      { organizationId: world.orgId },
      {
        issuerId: world.issuerId,
        externalExamKey: world.externalExamKey,
        limit: 100,
      },
    );
    expect(sweep.map((row) => row.attempt.attemptNo)).toEqual([1, 2]);
  });
});
