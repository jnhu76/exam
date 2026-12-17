import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { getIsolatedTestDb } from "@exam/db/testDb";
import { schema } from "@exam/db/schema/pg";
import type { Database } from "@exam/db/types";
import { ExternalResultProjectionSchema } from "@exam/contracts";
import type { runExternalResultConvergenceScan } from "./convergenceScan.js";

/**
 * The convergence scan's enqueue authority on the REAL PostgreSQL store
 * (ADR-031 D8.3 :1559-1597, Acceptance 9/17, #645).
 *
 * The scan is the ONLY writer of external_result_outbox (D8.3 :1577-1586:
 * no business command may enqueue, so the three publication modes, manual
 * grading completion and late bindings all share this one enqueue path).
 * Proven here, per clause:
 *
 *   - due item 1 is the shared visibility authority: the scan calls
 *     resolveCandidateResultVisibility(exam, attempt, "own") per candidate —
 *     manual-unpublished and after_grading pending_manual results never
 *     flow out, publishing makes them due on the NEXT round, and the SQL
 *     never recomputes visibility (Q3 adjudication);
 *   - the candidate set is binding-driven (the query repository's
 *     binding-anchored SQL), so LATE bindings — created after the result
 *     became visible — enqueue on a later round, matching the Pull read
 *     scope (D8.3 :1593-1594);
 *   - one row per (attempt, issuer): two issuers bound to the same
 *     candidate and exam each get their own row frozen with their own
 *     externalExamKey/externalSubject (D8.3 :1590-1592);
 *   - the enqueued payload is the nine-field canonical projection frozen at
 *     enqueue time — it parses against the strict @exam/contracts schema
 *     and carries no internal identifier and no PII (D8.2 :1529-1540,
 *     Acceptance 9);
 *   - a pair that already has an effective delivery row is left alone
 *     (ON CONFLICT on the six-column identity), and a cancelled row whose
 *     due condition turned true again is re-armed to pending on the SAME
 *     deliveryId and payload (D8.3 :1580-1581, Acceptance 17);
 *   - due item 4 is filtered scan-side: a disabled issuer or an issuer
 *     without a webhook endpoint delivers nothing, and with the deployment
 *     `integration.external_result` ceiling off the scan is a no-op.
 *
 * PROTOCOL: the scan contract is acquired with a per-test dynamic import
 * behind an explicit missing-contract precondition assertion (see
 * requireContractModule) so the red failure lands exactly at the
 * missing-contract assertion; every case seeds its fixtures directly
 * through the schema and asserts only what PostgreSQL returns.
 * The scan performs no business-transaction write by construction — its
 * only write path is the outbox repository's enqueueDue.
 */

type RunScan = typeof runExternalResultConvergenceScan;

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

interface ScanWorld {
  orgId: string;
  examId: string;
  profileId: string;
  enrollmentId: string;
  attemptId: string;
  issuerId: string;
  issuerKey: string;
  externalExamKey: string;
  externalSubject: string;
  examBindingId: string;
  identityBindingId: string;
}

/** The grading-completion instant every fixture attempt carries. */
const GRADED_AT = new Date("2026-06-30T12:00:00.000Z");

/** Candidate profile PII that must never surface in a payload. */
const PROFILE_PII_FIELDS = { name: "王小明", studentNo: "S-2026-001" };

const NINE_PROJECTION_KEYS = [
  "attemptNo",
  "completedAt",
  "externalExamKey",
  "externalSubject",
  "issuer",
  "passed",
  "resultVersion",
  "schemaVersion",
  "totalScore",
] as const;

/** The canonical nine-field projection expected for a world's attempt. */
function expectedPayload(lane: IssuerLane): Record<string, unknown> {
  return {
    schemaVersion: 1,
    issuer: lane.issuerKey,
    externalSubject: lane.externalSubject,
    externalExamKey: lane.externalExamKey,
    attemptNo: 1,
    totalScore: 88.5,
    passed: true,
    resultVersion: 1,
    completedAt: GRADED_AT.toISOString(),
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
    name: "External Result Scan Org",
    displayName: "External Result Scan Org",
    slug: `ers-${orgId.slice(0, 8)}`,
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
  // Protocol identifiers are derived from an independent token, NOT from
  // the row's internal UUID — the payload assertions below forbid internal
  // ids (including issuerId) verbatim, so a key that embedded one would
  // false-positive against a correct payload.
  const laneToken = randomUUID().replace(/-/g, "");
  const issuerId = randomUUID();
  const issuerKey = `issuer-${laneToken}`;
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
    externalExamKey: `exam-key-${laneToken.slice(0, 8)}`,
    externalSubject: `subject-${laneToken.slice(0, 8)}`,
  };
}

async function seedCourse(db: Database, orgId: string): Promise<string> {
  const courseId = randomUUID();
  const now = new Date();
  await db.insert(schema.courses).values({
    id: courseId,
    organizationId: orgId,
    name: "External result scan course",
    code: `ers-${courseId.slice(0, 8)}`,
    description: "",
    createdAt: now,
    updatedAt: now,
  });
  return courseId;
}

async function seedExam(
  db: Database,
  orgId: string,
  opts: {
    resultPublicationMode?: "immediate" | "manual" | "after_grading";
    resultsPublishedAt?: Date | null;
  } = {},
): Promise<string> {
  const examId = randomUUID();
  const now = new Date();
  await db.insert(schema.exams).values({
    id: examId,
    organizationId: orgId,
    title: "External result scan exam",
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
    resultsPublishedAt: opts.resultsPublishedAt ?? null,
    createdAt: now,
    updatedAt: now,
  });
  return examId;
}

async function seedCandidateProfile(
  db: Database,
  orgId: string,
  opts: { source?: "federated" | "provisional" } = {},
): Promise<string> {
  const profileId = randomUUID();
  const now = new Date();
  await db.insert(schema.candidateProfiles).values({
    id: profileId,
    organizationId: orgId,
    userId: null,
    fields: PROFILE_PII_FIELDS,
    source: opts.source ?? "federated",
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

/** Seeds one graded attempt at the requested grading status. */
async function seedAttempt(
  db: Database,
  input: {
    orgId: string;
    examId: string;
    enrollmentId: string;
    candidateProfileId: string;
    attemptNo: number;
    gradingStatus?: "auto_graded" | "pending_manual" | "fully_graded";
  },
): Promise<string> {
  const attemptId = randomUUID();
  const now = new Date();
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
    startedAt: now,
    submittedAt: now,
    gradedAt: GRADED_AT,
    gradingStatus: input.gradingStatus ?? "fully_graded",
    createdAt: now,
    updatedAt: now,
  });
  return attemptId;
}

async function seedExamBinding(
  db: Database,
  orgId: string,
  examId: string,
  lane: IssuerLane,
): Promise<string> {
  const bindingId = randomUUID();
  const now = new Date();
  await db.insert(schema.externalExamBindings).values({
    id: bindingId,
    organizationId: orgId,
    issuerId: lane.issuerId,
    externalExamKey: lane.externalExamKey,
    examId,
    status: "active",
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
): Promise<string> {
  const bindingId = randomUUID();
  const now = new Date();
  await db.insert(schema.externalIdentityBindings).values({
    id: bindingId,
    organizationId: orgId,
    issuerId: lane.issuerId,
    externalSubject: lane.externalSubject,
    candidateProfileId: profileId,
    status: "active",
    origin: "staff",
    createdBy: "seed",
    createdAt: now,
    updatedAt: now,
  });
  return bindingId;
}

/**
 * One fully bound, fully visible delivery lane: org + manual-mode-free exam
 * (immediate by default) + candidate profile + enrollment + graded attempt
 * + enabled issuer with a webhook + both bindings active.
 */
async function createScanWorld(
  db: Database,
  opts: {
    resultPublicationMode?: "immediate" | "manual" | "after_grading";
    resultsPublishedAt?: Date | null;
    gradingStatus?: "auto_graded" | "pending_manual" | "fully_graded";
  } & IssuerOverrides = {},
): Promise<ScanWorld> {
  const orgId = await createOrg(db);
  const examId = await seedExam(db, orgId, {
    resultPublicationMode: opts.resultPublicationMode ?? "immediate",
    resultsPublishedAt: opts.resultsPublishedAt ?? null,
  });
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
    gradingStatus: opts.gradingStatus ?? "fully_graded",
  });
  const lane = await createIssuer(db, orgId, {
    status: opts.status ?? "enabled",
    // Tri-state: undefined keeps the helper's default URL, null means
    // "webhook-less issuer" — never collapse null into the default.
    ...(opts.webhookEndpointUrl === undefined
      ? {}
      : { webhookEndpointUrl: opts.webhookEndpointUrl }),
  });
  const examBindingId = await seedExamBinding(db, orgId, examId, lane);
  const identityBindingId = await seedIdentityBinding(
    db,
    orgId,
    profileId,
    lane,
  );
  return {
    orgId,
    examId,
    profileId,
    enrollmentId,
    attemptId,
    issuerId: lane.issuerId,
    issuerKey: lane.issuerKey,
    externalExamKey: lane.externalExamKey,
    externalSubject: lane.externalSubject,
    examBindingId,
    identityBindingId,
  };
}

type SeedDeliveryOverrides = {
  status: "cancelled" | "sent";
  cancelReason?: "exam_binding_revoked" | "identity_binding_unbound";
  payload?: Record<string, unknown>;
};

/**
 * Inserts an outbox row directly so scenarios can start from any state.
 * State-machine invariants (lock/reason/sent_at evidence) are enforced at
 * the seed layer so tests never violate the table CHECKs.
 */
async function seedDeliveryRow(
  db: Database,
  world: ScanWorld,
  overrides: SeedDeliveryOverrides,
): Promise<string> {
  const rowId = randomUUID();
  const ts = new Date();
  const cancelled = overrides.status === "cancelled";
  await db.insert(schema.externalResultOutbox).values({
    id: rowId,
    organizationId: world.orgId,
    issuerId: world.issuerId,
    payload: overrides.payload ?? expectedPayload(world),
    externalSubject: world.externalSubject,
    externalExamKey: world.externalExamKey,
    attemptNo: 1,
    resultVersion: 1,
    status: overrides.status,
    attemptCount: cancelled ? 3 : 1,
    maxAttempts: 24,
    lockedAt: null,
    lockedBy: null,
    nextAttemptAt: null,
    sentAt: cancelled ? null : ts,
    lastStatusCode: cancelled ? null : 200,
    lastError: null,
    cancelReason:
      overrides.cancelReason ?? (cancelled ? "identity_binding_unbound" : null),
    createdAt: new Date(ts.getTime() - 60_000),
    updatedAt: ts,
  });
  return rowId;
}

async function findDeliveryRow(
  db: Database,
  input: {
    orgId: string;
    issuerId: string;
    externalExamKey: string;
    externalSubject: string;
    attemptNo?: number;
    resultVersion?: number;
  },
) {
  const [row] = await db
    .select()
    .from(schema.externalResultOutbox)
    .where(
      and(
        eq(schema.externalResultOutbox.organizationId, input.orgId),
        eq(schema.externalResultOutbox.issuerId, input.issuerId),
        eq(schema.externalResultOutbox.externalExamKey, input.externalExamKey),
        eq(schema.externalResultOutbox.externalSubject, input.externalSubject),
        eq(schema.externalResultOutbox.attemptNo, input.attemptNo ?? 1),
        eq(schema.externalResultOutbox.resultVersion, input.resultVersion ?? 1),
      ),
    );
  return row ?? null;
}

async function listOrgDeliveries(db: Database, orgId: string) {
  return db
    .select()
    .from(schema.externalResultOutbox)
    .where(eq(schema.externalResultOutbox.organizationId, orgId));
}

describe("external result convergence scan", () => {
  let db: Database;
  let cleanup: (() => Promise<void>) | undefined;
  let runScan: RunScan;

  beforeAll(async () => {
    const result = await getIsolatedTestDb("api-external-result-scan");
    db = result.db;
    cleanup = result.cleanup;
  }, 30_000);

  afterAll(async () => {
    await cleanup?.();
  }, 30_000);

  /**
   * Runs one scan round for the given organization. The per-test dynamic
   * import is the contract acquisition point (red-first protocol).
   */
  async function scanOrganization(
    orgId: string,
    opts: { externalResultsEnabled?: boolean; maxAttempts?: number } = {},
  ): Promise<void> {
    requireContractModule(
      "runExternalResultConvergenceScan",
      "./convergenceScan.ts",
    );
    const mod = await import("./convergenceScan.js");
    await mod.runExternalResultConvergenceScan(
      { organizationId: orgId },
      {
        db,
        externalResultsEnabled: opts.externalResultsEnabled ?? true,
        maxAttempts: opts.maxAttempts ?? 24,
      },
    );
  }

  it("enqueues a visible immediate-mode result with the nine-field frozen payload", async () => {
    const world = await createScanWorld(db);

    await scanOrganization(world.orgId);

    const row = await findDeliveryRow(db, world);
    expect(row).not.toBeNull();
    expect(row!.status).toBe("pending");
    expect(row!.attemptCount).toBe(0);

    // The payload is the canonical projection frozen at enqueue time.
    expect(row!.payload).toEqual(expectedPayload(world));
    expect(ExternalResultProjectionSchema.parse(row!.payload)).toBeDefined();
    expect(Object.keys(row!.payload as object).sort()).toEqual(
      NINE_PROJECTION_KEYS as unknown as string[],
    );

    // No internal identifier (D8.2 :1529-1536) and no PII (D8.2 :1537-1540)
    // can ride along: the serialized payload must not contain any internal
    // UUID of the fixture world nor any profile field value.
    const serialized = JSON.stringify(row!.payload);
    for (const forbidden of [
      world.orgId,
      world.examId,
      world.attemptId,
      world.profileId,
      world.enrollmentId,
      world.issuerId,
      world.examBindingId,
      world.identityBindingId,
      PROFILE_PII_FIELDS.name,
      PROFILE_PII_FIELDS.studentNo,
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it("freezes the deployment maxAttempts onto the newly enqueued row (D8.4 :1641 threading)", async () => {
    // The row's max_attempts is what the delivery loop's dead-letter
    // boundary reads, so the scan must carry the CALLER's configured
    // EXTERNAL_RESULT_MAX_ATTEMPTS onto the row — a distinctive value
    // proves it is not a repository-hardcoded default.
    const world = await createScanWorld(db);

    await scanOrganization(world.orgId, { maxAttempts: 7 });

    const row = await findDeliveryRow(db, world);
    expect(row).not.toBeNull();
    expect(row!.status).toBe("pending");
    expect(row!.maxAttempts).toBe(7);
  });

  it("does not deliver an unpublished manual-mode result; publishing makes it due on the next round", async () => {
    const world = await createScanWorld(db, {
      resultPublicationMode: "manual",
    });

    await scanOrganization(world.orgId);
    expect(await findDeliveryRow(db, world)).toBeNull();

    // The exam is published through its own authoritative write — the scan
    // observes the durable fact on the next round (D8.3 :1577-1583).
    const now = new Date();
    await db
      .update(schema.exams)
      .set({ resultsPublishedAt: now, updatedAt: now })
      .where(eq(schema.exams.id, world.examId));

    await scanOrganization(world.orgId);
    const row = await findDeliveryRow(db, world);
    expect(row).not.toBeNull();
    expect(row!.status).toBe("pending");
  });

  it("does not deliver an after_grading result while manual grading is pending", async () => {
    const world = await createScanWorld(db, {
      resultPublicationMode: "after_grading",
      gradingStatus: "pending_manual",
    });

    await scanOrganization(world.orgId);

    expect(await findDeliveryRow(db, world)).toBeNull();
  });

  it("enqueues an after_grading result once manual grading is fully done", async () => {
    const world = await createScanWorld(db, {
      resultPublicationMode: "after_grading",
      gradingStatus: "fully_graded",
    });

    await scanOrganization(world.orgId);

    const row = await findDeliveryRow(db, world);
    expect(row).not.toBeNull();
    expect(row!.payload).toEqual(expectedPayload(world));
  });

  it("enqueues a late binding on a later round (result already visible when the binding lands)", async () => {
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

    // First round: no binding for this issuer-candidate-exam pair yet.
    await scanOrganization(orgId);
    expect(await listOrgDeliveries(db, orgId)).toEqual([]);

    // The binding (and the issuer's webhook) arrive after the result is
    // already visible — the next round converges (D8.3 :1593-1594).
    const lane = await createIssuer(db, orgId);
    await seedExamBinding(db, orgId, examId, lane);
    await seedIdentityBinding(db, orgId, profileId, lane);

    await scanOrganization(orgId);
    const row = await findDeliveryRow(db, {
      orgId,
      issuerId: lane.issuerId,
      externalExamKey: lane.externalExamKey,
      externalSubject: lane.externalSubject,
    });
    expect(row).not.toBeNull();
    expect(row!.status).toBe("pending");
    expect(row!.payload).toEqual(expectedPayload(lane));
    expect(row!.attemptNo).toBe(1);
  });

  it("delivers nothing for a graded visible provisional candidate without an external identity binding (D2.8 :813-814)", async () => {
    // INVARIANT (D2.8 :813-814): provisional candidates never enter external
    // result delivery unless an external identity is bound afterwards
    // (D2.6 — then D8.3's enqueue rules apply). The candidate set is
    // binding-driven (D8.3 :1587-1589), so the missing identity binding
    // alone keeps the candidate out of the scan: every other due condition
    // holds here — immediate mode, graded + fully_graded (visible), enabled
    // issuer with a webhook, active exam binding.
    const orgId = await createOrg(db);
    const examId = await seedExam(db, orgId);
    const profileId = await seedCandidateProfile(db, orgId, {
      source: "provisional",
    });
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
    const lane = await createIssuer(db, orgId);
    await seedExamBinding(db, orgId, examId, lane);
    // Deliberately NO seedIdentityBinding: the provisional candidate holds
    // no external identity binding with this issuer.

    await scanOrganization(orgId);

    expect(await listOrgDeliveries(db, orgId)).toEqual([]);
    expect(
      await findDeliveryRow(db, {
        orgId,
        issuerId: lane.issuerId,
        externalExamKey: lane.externalExamKey,
        externalSubject: lane.externalSubject,
      }),
    ).toBeNull();
  });

  it("enqueues one row per issuer when two issuers bind the same candidate and exam", async () => {
    const world = await createScanWorld(db);
    const secondLane = await createIssuer(db, world.orgId);
    await seedExamBinding(db, world.orgId, world.examId, secondLane);
    await seedIdentityBinding(db, world.orgId, world.profileId, secondLane);

    await scanOrganization(world.orgId);

    const deliveries = await listOrgDeliveries(db, world.orgId);
    expect(deliveries).toHaveLength(2);
    const byIssuer = new Map(deliveries.map((row) => [row.issuerId, row]));
    const first = byIssuer.get(world.issuerId);
    const second = byIssuer.get(secondLane.issuerId);
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    // Each row is frozen with its OWN issuer lane (D8.3 :1590-1592).
    expect(first!.payload).toEqual(expectedPayload(world));
    expect(second!.payload).toEqual(expectedPayload(secondLane));
    expect(first!.externalExamKey).toBe(world.externalExamKey);
    expect(second!.externalExamKey).toBe(secondLane.externalExamKey);
    expect(first!.id).not.toBe(second!.id);
  });

  it("re-arms a cancelled row on the same deliveryId and payload when due turns true again", async () => {
    const world = await createScanWorld(db);
    const frozenPayload = expectedPayload(world);
    const rowId = await seedDeliveryRow(db, world, {
      status: "cancelled",
      cancelReason: "identity_binding_unbound",
      payload: frozenPayload,
    });

    await scanOrganization(world.orgId);

    const row = await findDeliveryRow(db, world);
    expect(row).not.toBeNull();
    // Same delivery id (the JWS jti stays stable across re-arm) and the
    // frozen payload is NOT rewritten (D8.2 :1556-1557, Acceptance 17).
    expect(row!.id).toBe(rowId);
    expect(row!.status).toBe("pending");
    expect(row!.cancelReason).toBeNull();
    expect(row!.payload).toEqual(frozenPayload);
    expect(row!.lockedBy).toBeNull();
    expect(row!.lockedAt).toBeNull();
  });

  it("gains no second row for a due pair that already has an effective delivery row", async () => {
    const world = await createScanWorld(db);
    const rowId = await seedDeliveryRow(db, world, { status: "sent" });

    await scanOrganization(world.orgId);

    const deliveries = await listOrgDeliveries(db, world.orgId);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.id).toBe(rowId);
    expect(deliveries[0]!.status).toBe("sent");
    expect(deliveries[0]!.payload).toEqual(expectedPayload(world));
  });

  it("filters due item 4 scan-side: disabled issuers and issuers without a webhook deliver nothing", async () => {
    const disabledWorld = await createScanWorld(db, { status: "disabled" });
    const webhooklessWorld = await createScanWorld(db, {
      webhookEndpointUrl: null,
    });

    await scanOrganization(disabledWorld.orgId);
    await scanOrganization(webhooklessWorld.orgId);

    expect(await findDeliveryRow(db, disabledWorld)).toBeNull();
    expect(await findDeliveryRow(db, webhooklessWorld)).toBeNull();
  });

  it("is a no-op when the deployment ceiling for integration.external_result is off", async () => {
    const world = await createScanWorld(db);

    await scanOrganization(world.orgId, { externalResultsEnabled: false });
    expect(await findDeliveryRow(db, world)).toBeNull();

    // The ceiling is what gated the scan — turning it on converges.
    await scanOrganization(world.orgId, { externalResultsEnabled: true });
    expect(await findDeliveryRow(db, world)).not.toBeNull();
  });
});
