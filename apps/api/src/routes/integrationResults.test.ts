import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { FastifyPluginAsync } from "fastify";
import { hashToken } from "@exam/auth/tokens";
import { IntegrationResultsResponseSchema } from "@exam/contracts";
import { schema } from "@exam/db/schema/pg";
import { setupIsolatedTestDb } from "@exam/db/testIsolation";
import { resolveTestDbUrl } from "@exam/db/testDb";
import { resetResolvedProductConfigurationForTest } from "../product/compositionRoot.js";
import { resetRuntimeConfigForTest } from "../config/runtimeConfig.js";
import { buildTestApp, type TestContext } from "./testHelpers.js";
import { registerApiRouteModules } from "./registerApiRouteModules.js";

/**
 * GET /integration/results — the authenticated Pull API (ADR-031 D8.6
 * :1706-1760, #645 C5.9). The caller authenticates with `Authorization:
 * Bearer <pull api key>` (SHA-256 digest lookup on external_issuers,
 * zero/multi-hit fail-closed); the server resolves the visible range from
 * the due items 1–3 (own active exam binding + own active identity binding
 * + visible to the candidate right now, D8.6 :1726-1745) — never from the
 * request, never from delivery rows, and never behind the deployment
 * ceiling: the WHOLE FILE runs without `integration.external_result`
 * appended (D8.6 :1741-1745, R2 discipline).
 *
 * RED: routes/integrationResults.ts does not exist, nothing is mounted in
 * registerApiRouteModules, and the fourth authentication boundary is not
 * decorated — so every request below fails today with the canonical
 * unmatched-request 404. The assertions are the wire contracts the green
 * implementation must satisfy: the same-shape 401 INTEGRATION_UNAUTHORIZED
 * matrix, the canonical nine-field projection array, server-resolved scope
 * with empty-result non-disclosure, the publication gate, the
 * completedSince filter, the limit hard cap, keyset cursor continuation,
 * no-store, and the same-transaction integration.result.pull audit without
 * result content (D8.6 :1748-1753 / D12 :1951).
 */

const ORIGINAL_APPEND = process.env.PRODUCT_CAPABILITIES_APPEND;
const ORIGINAL_AUDIENCE = process.env.FEDERATION_AUDIENCE;

const AUDIENCE = "integration-results.exam.internal";

/** The gradedAt the default fixture attempt carries. */
const GRADED_AT = new Date("2026-06-30T12:00:00.000Z");
const DEFAULT_SCORE = 88.5;

let iso: Awaited<ReturnType<typeof setupIsolatedTestDb>>;
let ctx: TestContext;

/**
 * Pull must answer with admission capabilities only — deliberately WITHOUT
 * `integration.external_result`: the endpoint does no ceiling determination
 * (D8.6 :1741-1745), so every test below doubles as the revoked-ceiling
 * regression. Appending nothing external keeps the three result-signing
 * leaves unrequired at config resolution.
 */
function useFederatedCeilingWithoutExternalResult(): void {
  process.env.PRODUCT_CAPABILITIES_APPEND =
    "admission.roster,attempt.single_device,admission.provisional,admission.federated";
  process.env.FEDERATION_AUDIENCE = AUDIENCE;
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
}

function restoreEnv(): void {
  if (ORIGINAL_APPEND === undefined)
    delete process.env.PRODUCT_CAPABILITIES_APPEND;
  else process.env.PRODUCT_CAPABILITIES_APPEND = ORIGINAL_APPEND;
  if (ORIGINAL_AUDIENCE === undefined) delete process.env.FEDERATION_AUDIENCE;
  else process.env.FEDERATION_AUDIENCE = ORIGINAL_AUDIENCE;
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
}

interface IssuerLane {
  issuerId: string;
  issuerKey: string;
  /** High-entropy pull key whose SHA-256 digest is the seeded row's only trace. */
  apiKey: string;
}

async function seedPullIssuer(
  opts: { status?: "enabled" | "disabled"; digest?: string | null } = {},
): Promise<IssuerLane> {
  const issuerId = randomUUID();
  const issuerKey = `issuer-${issuerId.slice(0, 8)}`;
  const apiKey = `pull-${randomUUID().replace(/-/g, "")}${randomUUID().replace(/-/g, "")}`;
  const now = new Date();
  await ctx.db.insert(schema.externalIssuers).values({
    id: issuerId,
    organizationId: ctx.org.id,
    issuerKey,
    displayName: `Pull issuer ${issuerKey}`,
    algorithm: "RS256",
    publicKey: `-----BEGIN PUBLIC KEY-----\n${issuerKey}\n-----END PUBLIC KEY-----`,
    keyFingerprint: randomUUID().replace(/-/g, "").repeat(2),
    status: opts.status ?? "enabled",
    // Pull must answer without a configured webhook endpoint (D8.6 :1729-1731:
    // it does not depend on delivery rows or the webhook address).
    webhookEndpointUrl: null,
    resultApiKeyDigest:
      opts.digest === undefined ? hashToken(apiKey) : opts.digest,
    createdAt: now,
    updatedAt: now,
  });
  return { issuerId, issuerKey, apiKey };
}

async function seedCourse(): Promise<string> {
  const courseId = randomUUID();
  const now = new Date();
  await ctx.db.insert(schema.courses).values({
    id: courseId,
    organizationId: ctx.org.id,
    name: "Pull results course",
    code: `pull-${courseId.slice(0, 8)}`,
    description: "",
    createdAt: now,
    updatedAt: now,
  });
  return courseId;
}

async function seedExam(
  opts: {
    resultPublicationMode?: "immediate" | "manual" | "after_grading";
    resultsPublishedAt?: Date | null;
  } = {},
): Promise<string> {
  const examId = randomUUID();
  const now = new Date();
  await ctx.db.insert(schema.exams).values({
    id: examId,
    organizationId: ctx.org.id,
    title: `Pull results exam ${examId.slice(0, 4)}`,
    description: "",
    courseId: await seedCourse(),
    status: "published",
    timingMode: "timed_window",
    durationMinutes: 60,
    openAt: new Date(now.getTime() - 60_000),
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

async function seedCandidateProfile(): Promise<string> {
  const profileId = randomUUID();
  const now = new Date();
  await ctx.db.insert(schema.candidateProfiles).values({
    id: profileId,
    organizationId: ctx.org.id,
    userId: null,
    fields: {},
    source: "federated",
    createdAt: now,
    updatedAt: now,
  });
  return profileId;
}

async function seedEnrollment(
  examId: string,
  candidateProfileId: string,
  attemptCount: number,
): Promise<string> {
  const enrollmentId = randomUUID();
  const now = new Date();
  await ctx.db.insert(schema.examEnrollments).values({
    id: enrollmentId,
    organizationId: ctx.org.id,
    examId,
    candidateId: candidateProfileId,
    status: "completed",
    attemptCount,
    createdAt: now,
    updatedAt: now,
  });
  return enrollmentId;
}

async function seedGradedAttempt(input: {
  examId: string;
  enrollmentId: string;
  candidateProfileId: string;
  attemptNo: number;
  /** Null seeds the legacy/partial graded row the visibility gate hides. */
  gradedAt: Date | null;
  score?: number;
}): Promise<string> {
  const attemptId = randomUUID();
  const now = new Date();
  const clockBase = input.gradedAt ?? GRADED_AT;
  await ctx.db.insert(schema.examAttempts).values({
    id: attemptId,
    organizationId: ctx.org.id,
    examId: input.examId,
    enrollmentId: input.enrollmentId,
    candidateId: input.candidateProfileId,
    attemptNo: input.attemptNo,
    status: "graded",
    questionSnapshot: [],
    answers: [],
    gradingResult: [],
    score: input.score ?? DEFAULT_SCORE,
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

async function seedExamBinding(
  issuerId: string,
  examId: string,
  externalExamKey: string,
): Promise<void> {
  const now = new Date();
  await ctx.db.insert(schema.externalExamBindings).values({
    id: randomUUID(),
    organizationId: ctx.org.id,
    issuerId,
    externalExamKey,
    examId,
    status: "active",
    createdBy: "seed",
    createdAt: now,
    updatedAt: now,
  });
}

async function seedIdentityBinding(
  issuerId: string,
  candidateProfileId: string,
  externalSubject: string,
): Promise<void> {
  const now = new Date();
  await ctx.db.insert(schema.externalIdentityBindings).values({
    id: randomUUID(),
    organizationId: ctx.org.id,
    issuerId,
    externalSubject,
    candidateProfileId,
    status: "active",
    origin: "staff",
    createdBy: "seed",
    createdAt: now,
    updatedAt: now,
  });
}

interface ResultWorld {
  lane: IssuerLane;
  examId: string;
  profileId: string;
  enrollmentId: string;
  externalExamKey: string;
  externalSubject: string;
  /** The attempt facts, index-aligned: attemptNo ↔ gradedAt ↔ score. */
  attemptNos: number[];
  gradedAts: Date[];
  scores: number[];
}

/**
 * One fully visible read lane: enabled issuer with a pull key (no webhook),
 * an active exam binding, an active identity binding and fully graded
 * attempts that the authoritative visibility function reports visible for
 * the candidate's own view (immediate publication by default).
 */
async function seedResultWorld(
  opts: {
    lane?: IssuerLane;
    resultPublicationMode?: "immediate" | "manual" | "after_grading";
    resultsPublishedAt?: Date | null;
    attempts?: Array<{ attemptNo: number; gradedAt: Date; score?: number }>;
  } = {},
): Promise<ResultWorld> {
  const lane = opts.lane ?? (await seedPullIssuer());
  const examId = await seedExam({
    ...(opts.resultPublicationMode !== undefined
      ? { resultPublicationMode: opts.resultPublicationMode }
      : {}),
    ...(opts.resultsPublishedAt !== undefined
      ? { resultsPublishedAt: opts.resultsPublishedAt }
      : {}),
  });
  const profileId = await seedCandidateProfile();
  const attempts = opts.attempts ?? [
    { attemptNo: 1, gradedAt: GRADED_AT, score: DEFAULT_SCORE },
  ];
  const enrollmentId = await seedEnrollment(examId, profileId, attempts.length);
  for (const attempt of attempts) {
    await seedGradedAttempt({
      examId,
      enrollmentId,
      candidateProfileId: profileId,
      attemptNo: attempt.attemptNo,
      gradedAt: attempt.gradedAt,
      ...(attempt.score !== undefined ? { score: attempt.score } : {}),
    });
  }
  const externalExamKey = `exam-key-${randomUUID().slice(0, 8)}`;
  const externalSubject = `subject-${randomUUID().slice(0, 10)}`;
  await seedExamBinding(lane.issuerId, examId, externalExamKey);
  await seedIdentityBinding(lane.issuerId, profileId, externalSubject);
  return {
    lane,
    examId,
    profileId,
    enrollmentId,
    externalExamKey,
    externalSubject,
    attemptNos: attempts.map((a) => a.attemptNo),
    gradedAts: attempts.map((a) => a.gradedAt),
    scores: attempts.map((a) => a.score ?? DEFAULT_SCORE),
  };
}

function pull(
  apiKey: string | null,
  query: Record<string, string> = {},
): ReturnType<TestContext["app"]["inject"]> {
  const search = new URLSearchParams(query).toString();
  return ctx.app.inject({
    method: "GET",
    url: `/api/integration/results${search ? `?${search}` : ""}`,
    headers: apiKey === null ? {} : { authorization: `Bearer ${apiKey}` },
  });
}

/** Pull-audit rows scoped to one issuer row (each world seeds its own lane). */
async function pullAuditRowsFor(issuerId: string) {
  return ctx.db
    .select()
    .from(schema.auditLogs)
    .where(
      and(
        eq(schema.auditLogs.action, "integration.result.pull"),
        eq(schema.auditLogs.targetId, issuerId),
      ),
    );
}

const routePlugin: FastifyPluginAsync = registerApiRouteModules;

beforeAll(async () => {
  useFederatedCeilingWithoutExternalResult();
  iso = await setupIsolatedTestDb({
    namespace: "integration-results",
    databaseUrl: resolveTestDbUrl(),
  });
  ctx = await buildTestApp(routePlugin, {
    databaseUrl: iso.databaseUrl,
    schemaName: iso.schemaName,
  });
}, 60_000);

afterAll(async () => {
  await ctx.cleanup();
  await iso.cleanup();
  restoreEnv();
}, 60_000);

describe("GET /integration/results — the authenticated Pull API (ADR-031 D8.6, #645 C5.9)", () => {
  it("fails every authentication failure with the same-shape 401 INTEGRATION_UNAUTHORIZED (D8.6 :1709-1711, :1754-1756)", async () => {
    const enabled = await seedPullIssuer();
    const disabled = await seedPullIssuer({ status: "disabled" });
    const digestless = await seedPullIssuer({ digest: null });

    // 未知 key（零行）、错误 scheme、缺 header、已禁用签发方的有效 key、
    // 存在其他签发方时的密钥不匹配、digest 为空的签发方 —— 全部同形。
    // Every request carries a well-formed externalExamKey: Fastify validates
    // the querystring BEFORE preHandlers run, so a missing required param
    // would 400 ahead of the authentication boundary and mask the matrix.
    const attempts = [
      [
        "no authorization header",
        () => pull(null, { externalExamKey: "lab-exam-key" }),
      ],
      [
        "wrong scheme",
        () =>
          pull(`Basic ${enabled.apiKey}`, { externalExamKey: "lab-exam-key" }),
      ],
      [
        "unknown key with no issuer behind it",
        () =>
          pull(`pull-${randomUUID().replace(/-/g, "")}`, {
            externalExamKey: "lab-exam-key",
          }),
      ],
      [
        "disabled issuer's own valid key",
        () => pull(disabled.apiKey, { externalExamKey: "lab-exam-key" }),
      ],
      [
        "key mismatch while an enabled issuer exists",
        () =>
          pull(`pull-${randomUUID().replace(/-/g, "")}`, {
            externalExamKey: "lab-exam-key",
          }),
      ],
      [
        "any key against a digest-less issuer",
        () => pull(digestless.apiKey, { externalExamKey: "lab-exam-key" }),
      ],
    ] as const;

    const codes = new Set<string>();
    for (const [label, request] of attempts) {
      const res = await request();
      expect(res.statusCode, `${label}: ${res.body}`).toBe(401);
      const code = res.json().error?.code;
      expect(code, `${label} must name INTEGRATION_UNAUTHORIZED`).toBe(
        "INTEGRATION_UNAUTHORIZED",
      );
      codes.add(code);
    }
    expect([...codes]).toEqual(["INTEGRATION_UNAUTHORIZED"]);
  });

  it("digest multi-hit is fail-closed — 401, never an arbitrary row pick (D8.6 :1710-1711)", async () => {
    const sharedKey = `pull-${randomUUID().replace(/-/g, "")}${randomUUID().replace(/-/g, "")}`;
    const sharedDigest = hashToken(sharedKey);

    // The deployment-wide partial unique index makes a second row with one
    // digest structurally impossible; drop it to reach the forbidden state
    // the authentication function must still refuse (fail-closed, not "pick
    // the first row"). Restored in finally for the rest of the file.
    await ctx.db.execute(
      sql`DROP INDEX external_issuers_result_api_key_digest_unique`,
    );
    try {
      const a = await seedPullIssuer({ digest: sharedDigest });
      const b = await seedPullIssuer({ digest: sharedDigest });
      expect(a.issuerId).not.toBe(b.issuerId);

      const res = await pull(sharedKey, {
        externalExamKey: "any-exam-key",
      });
      expect(res.statusCode, res.body).toBe(401);
      expect(res.json().error?.code).toBe("INTEGRATION_UNAUTHORIZED");
    } finally {
      // Remove the forbidden duplicates first — re-creating the unique index
      // over live duplicates would fail and mask the assertion result.
      await ctx.db.execute(
        sql`DELETE FROM external_issuers WHERE result_api_key_digest = ${sharedDigest}`,
      );
      await ctx.db.execute(
        sql`CREATE UNIQUE INDEX external_issuers_result_api_key_digest_unique ON external_issuers (result_api_key_digest) WHERE result_api_key_digest IS NOT NULL`,
      );
    }
  });

  it("returns the canonical nine-field projection array for its own lane (D8.2 :1511-1548, D8.6 :1722-1723)", async () => {
    const world = await seedResultWorld();

    const res = await pull(world.lane.apiKey, {
      externalExamKey: world.externalExamKey,
    });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json();
    expect(Array.isArray(body)).toBe(true);
    expect(body).toHaveLength(1);

    // The wire shape IS IntegrationResultsResponseSchema — the strict parse
    // leaves no room for internal primary keys or PII (D8.2 :1529-1540).
    const parsed = IntegrationResultsResponseSchema.parse(body);
    expect(parsed[0]).toMatchObject({
      schemaVersion: 1,
      issuer: world.lane.issuerKey,
      externalSubject: world.externalSubject,
      externalExamKey: world.externalExamKey,
      attemptNo: 1,
      totalScore: world.scores[0],
      passed: true,
      resultVersion: 1,
      completedAt: world.gradedAts[0]!.toISOString(),
    });
    expect(Object.keys(body[0]!).sort()).toEqual(
      [
        "attemptNo",
        "completedAt",
        "externalExamKey",
        "externalSubject",
        "issuer",
        "passed",
        "resultVersion",
        "schemaVersion",
        "totalScore",
      ].sort(),
    );
  });

  it("issuer A's key reads none of issuer B's results — empty array, no existence leak (D8.6 :1730-1731)", async () => {
    const laneA = await seedPullIssuer();
    const own = await seedResultWorld({ lane: laneA });
    const foreign = await seedResultWorld();

    const res = await pull(laneA.apiKey, {
      externalExamKey: foreign.externalExamKey,
    });
    expect(res.statusCode, res.body).toBe(200);
    // B's result exists and is visible to B — to A it is the empty answer,
    // indistinguishable from a key that was never issued a binding.
    expect(res.json()).toEqual([]);
    expect(() =>
      IntegrationResultsResponseSchema.parse(res.json()),
    ).not.toThrow();

    // The same key reads its own lane — the empty answer is scoping, not a
    // broken query.
    const ownRes = await pull(laneA.apiKey, {
      externalExamKey: own.externalExamKey,
    });
    expect(ownRes.statusCode, ownRes.body).toBe(200);
    expect(ownRes.json()).toHaveLength(1);
  });

  it("manual-mode results stay unpullable until published; publication flips them (D8.3 due item 1, EXSEM-018)", async () => {
    const world = await seedResultWorld({
      resultPublicationMode: "manual",
      resultsPublishedAt: null,
    });

    const hidden = await pull(world.lane.apiKey, {
      externalExamKey: world.externalExamKey,
    });
    expect(hidden.statusCode, hidden.body).toBe(200);
    expect(hidden.json()).toEqual([]);

    await ctx.db
      .update(schema.exams)
      .set({ resultsPublishedAt: new Date() })
      .where(eq(schema.exams.id, world.examId));

    const published = await pull(world.lane.apiKey, {
      externalExamKey: world.externalExamKey,
    });
    expect(published.statusCode, published.body).toBe(200);
    expect(published.json()).toHaveLength(1);
    expect(published.json()[0].attemptNo).toBe(1);
  });

  it("completedSince filters on completedAt and stays a filter, not a cursor (D8.6 :1718-1720, :1732-1740)", async () => {
    const t1 = new Date("2026-06-30T10:00:00.000Z");
    const t2 = new Date("2026-06-30T12:00:00.000Z");
    const world = await seedResultWorld({
      attempts: [
        { attemptNo: 1, gradedAt: t1, score: 60 },
        { attemptNo: 2, gradedAt: t2, score: 75 },
      ],
    });

    const all = await pull(world.lane.apiKey, {
      externalExamKey: world.externalExamKey,
    });
    expect(all.statusCode, all.body).toBe(200);
    expect(all.json()).toHaveLength(2);

    const since = await pull(world.lane.apiKey, {
      externalExamKey: world.externalExamKey,
      completedSince: t2.toISOString(),
    });
    expect(since.statusCode, since.body).toBe(200);
    // The earlier completion is filtered out; the boundary completion is
    // included (inclusive vs exclusive at the boundary is not pinned —
    // completedSince is a reconciliation filter, clients merge idempotently).
    expect(since.json().map((r: { attemptNo: number }) => r.attemptNo)).toEqual(
      [2],
    );
  });

  it("rejects limit beyond the hard cap with 400 VALIDATION_ERROR — never a silent truncate (D8.6 :1718-1719)", async () => {
    const world = await seedResultWorld();

    const over = await pull(world.lane.apiKey, {
      externalExamKey: world.externalExamKey,
      limit: "501",
    });
    expect(over.statusCode, over.body).toBe(400);
    expect(over.json().error?.code).toBe("VALIDATION_ERROR");

    const atCap = await pull(world.lane.apiKey, {
      externalExamKey: world.externalExamKey,
      limit: "500",
    });
    expect(atCap.statusCode, atCap.body).toBe(200);
  });

  it("rejects malformed query anchors with 400 VALIDATION_ERROR — never a read-transaction failure (D8.6 :1754-1757)", async () => {
    // The read audit carries issuerId/externalExamKey/externalSubject in
    // same-transaction metadata (D8.6 :1748-1753), so the anchors are bounded
    // by the binding vocabulary (contracts mirror of integrationAdmin
    // :127,140) — an over-long or empty value is an invalid PARAMETER (400
    // before the read), never a mid-transaction metadata failure.
    const world = await seedResultWorld();

    const overlong = await pull(world.lane.apiKey, {
      externalExamKey: "k".repeat(201),
    });
    expect(overlong.statusCode, overlong.body).toBe(400);
    expect(overlong.json().error?.code).toBe("VALIDATION_ERROR");

    const empty = await pull(world.lane.apiKey, {
      externalExamKey: world.externalExamKey,
      externalSubject: "",
    });
    expect(empty.statusCode, empty.body).toBe(400);
    expect(empty.json().error?.code).toBe("VALIDATION_ERROR");

    // A 400 is a query rejection — the read (and its audit row) never ran.
    await ctx.drainAuditWritesStrict();
    expect(await pullAuditRowsFor(world.lane.issuerId)).toHaveLength(0);
  });

  it("pages by the (completedAt, externalSubject, attemptNo) keyset without overlap or loss (D8.6 :1719-1721)", async () => {
    const base = new Date("2026-06-30T10:00:00.000Z");
    const world = await seedResultWorld({
      attempts: [
        { attemptNo: 1, gradedAt: base, score: 60 },
        {
          attemptNo: 2,
          gradedAt: new Date(base.getTime() + 60_000),
          score: 70,
        },
        {
          attemptNo: 3,
          gradedAt: new Date(base.getTime() + 120_000),
          score: 80,
        },
      ],
    });

    const page1 = await pull(world.lane.apiKey, {
      externalExamKey: world.externalExamKey,
      limit: "2",
    });
    expect(page1.statusCode, page1.body).toBe(200);
    expect(page1.json()).toHaveLength(2);
    // Ascending keyset order: completedAt rises with attemptNo.
    const times: string[] = page1
      .json()
      .map((r: { completedAt: string }) => r.completedAt);
    expect([...times].sort()).toEqual(times);
    // The continuation travels in the response header; the last value wins.
    const nextCursor = page1.headers["x-next-cursor"];
    expect(typeof nextCursor).toBe("string");
    expect((nextCursor as string).length).toBeGreaterThan(0);

    const page2 = await pull(world.lane.apiKey, {
      externalExamKey: world.externalExamKey,
      limit: "2",
      cursor: nextCursor as string,
    });
    expect(page2.statusCode, page2.body).toBe(200);
    expect(page2.json()).toHaveLength(1);
    // The exhausted page carries no continuation.
    expect(page2.headers["x-next-cursor"]).toBeUndefined();

    const merged = [...page1.json(), ...page2.json()];
    expect(
      merged
        .map((r: { attemptNo: number }) => r.attemptNo)
        .sort((a: number, b: number) => a - b),
    ).toEqual([1, 2, 3]);
    expect(
      new Set(merged.map((r: { attemptNo: number }) => r.attemptNo)).size,
    ).toBe(3);
  });

  it("anchors the continuation on the last examined raw row — an all-hidden page still travels and a post-publication sweep loses nothing (D8.6 :1723-1724, :1731-1738)", async () => {
    const base = new Date("2026-06-30T10:00:00.000Z");
    const world = await seedResultWorld({
      resultPublicationMode: "manual",
      resultsPublishedAt: null,
      attempts: [
        { attemptNo: 1, gradedAt: base, score: 60 },
        {
          attemptNo: 2,
          gradedAt: new Date(base.getTime() + 60_000),
          score: 70,
        },
        {
          attemptNo: 3,
          gradedAt: new Date(base.getTime() + 120_000),
          score: 80,
        },
      ],
    });

    // Page 1 examines `limit` (2) raw rows — every one hidden by the
    // publication gate (EXSEM-018 own view). The page must STILL emit
    // x-next-cursor: anchoring on the last VISIBLE row would leave an
    // all-hidden page unanchorable, terminating the reconciler's walk so
    // every result that publishes later would silently never be pulled.
    const hiddenPage1 = await pull(world.lane.apiKey, {
      externalExamKey: world.externalExamKey,
      limit: "2",
    });
    expect(hiddenPage1.statusCode, hiddenPage1.body).toBe(200);
    expect(hiddenPage1.json()).toEqual([]);
    const staleCursor = hiddenPage1.headers["x-next-cursor"];
    expect(typeof staleCursor).toBe("string");

    // The anchor is the LAST EXAMINED RAW row (attempt 2), so the chain
    // resumes strictly after it and examines attempt 3 — still unpublished,
    // so the chain ends on a genuinely exhausted read (no continuation).
    const hiddenPage2 = await pull(world.lane.apiKey, {
      externalExamKey: world.externalExamKey,
      limit: "2",
      cursor: staleCursor as string,
    });
    expect(hiddenPage2.statusCode, hiddenPage2.body).toBe(200);
    expect(hiddenPage2.json()).toEqual([]);
    expect(hiddenPage2.headers["x-next-cursor"]).toBeUndefined();

    // Publishing flips the gate mid-story: the stale chain resumes strictly
    // after the raw anchor and returns exactly attempt 3 — rows examined
    // while hidden are not retroactively re-delivered on that chain (the
    // same reason completedSince is a filter, not an incremental cursor,
    // D8.6 :1731-1733); the periodic full sweep is what collects them.
    await ctx.db
      .update(schema.exams)
      .set({ resultsPublishedAt: new Date() })
      .where(eq(schema.exams.id, world.examId));

    const staleTail = await pull(world.lane.apiKey, {
      externalExamKey: world.externalExamKey,
      limit: "2",
      cursor: staleCursor as string,
    });
    expect(staleTail.statusCode, staleTail.body).toBe(200);
    expect(
      staleTail.json().map((r: { attemptNo: number }) => r.attemptNo),
    ).toEqual([3]);

    // The integrator obligation (D8.6 :1735-1738) is a periodic FULL sweep:
    // a fresh cursor-less walk after publication collects every row across
    // pages — no overlap, no loss.
    const sweepPage1 = await pull(world.lane.apiKey, {
      externalExamKey: world.externalExamKey,
      limit: "2",
    });
    expect(sweepPage1.statusCode, sweepPage1.body).toBe(200);
    expect(
      sweepPage1.json().map((r: { attemptNo: number }) => r.attemptNo),
    ).toEqual([1, 2]);
    const sweepCursor = sweepPage1.headers["x-next-cursor"];
    expect(typeof sweepCursor).toBe("string");

    const sweepPage2 = await pull(world.lane.apiKey, {
      externalExamKey: world.externalExamKey,
      limit: "2",
      cursor: sweepCursor as string,
    });
    expect(sweepPage2.statusCode, sweepPage2.body).toBe(200);
    expect(
      sweepPage2.json().map((r: { attemptNo: number }) => r.attemptNo),
    ).toEqual([3]);
    expect(sweepPage2.headers["x-next-cursor"]).toBeUndefined();
  });

  it("a graded attempt with a null graded_at neither crashes the read nor traps the pager — not_graded rows have no keyset tuple (#645 review)", async () => {
    const base = new Date("2026-06-30T10:00:00.000Z");
    const world = await seedResultWorld({
      attempts: [{ attemptNo: 1, gradedAt: base, score: 60 }],
    });

    // Legacy/partial rows: status='graded', graded_at IS NULL — the data
    // state the visibility authority classifies not_graded (EXSEM-018).
    // They carry no position in the (completedAt, externalSubject, attemptNo)
    // keyset order, so at a page boundary they must never reach the
    // continuation anchor: pre-fix this request examined such a row as the
    // anchor and died in encodePullCursor (TypeError → 500).
    for (const attemptNo of [2, 3]) {
      await seedGradedAttempt({
        examId: world.examId,
        enrollmentId: world.enrollmentId,
        candidateProfileId: world.profileId,
        attemptNo,
        gradedAt: null,
      });
    }

    const page = await pull(world.lane.apiKey, {
      externalExamKey: world.externalExamKey,
      limit: "2",
    });
    expect(page.statusCode, page.body).toBe(200);
    expect(page.json().map((r: { attemptNo: number }) => r.attemptNo)).toEqual([
      1,
    ]);
    // The invisible rows never surface and never fabricate a continuation —
    // they are outside the raw candidate set the pager walks.
    expect(page.headers["x-next-cursor"]).toBeUndefined();

    // Not a permanent loss: once grading completes, the row joins the set on
    // the next full sweep (D8.6 :1735-1738); the still-ungraded sibling
    // stays out.
    await ctx.db
      .update(schema.examAttempts)
      .set({ gradedAt: new Date(base.getTime() + 60_000) })
      .where(
        and(
          eq(schema.examAttempts.enrollmentId, world.enrollmentId),
          eq(schema.examAttempts.attemptNo, 2),
        ),
      );
    const sweep = await pull(world.lane.apiKey, {
      externalExamKey: world.externalExamKey,
      limit: "2",
    });
    expect(sweep.statusCode, sweep.body).toBe(200);
    expect(sweep.json().map((r: { attemptNo: number }) => r.attemptNo)).toEqual(
      [1, 2],
    );
    expect(sweep.headers["x-next-cursor"]).toBeUndefined();
  });

  it("sends Cache-Control: no-store so no proxy retains results (D8.6 :1722-1723)", async () => {
    const world = await seedResultWorld();

    const res = await pull(world.lane.apiKey, {
      externalExamKey: world.externalExamKey,
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("pulls with the deployment ceiling revoked — the file's append list has no integration.external_result (D8.6 :1741-1745)", async () => {
    // Precondition so this test cannot silently degrade into a
    // ceiling-present run.
    expect(process.env.PRODUCT_CAPABILITIES_APPEND ?? "").not.toContain(
      "integration.external_result",
    );

    const world = await seedResultWorld();
    const res = await pull(world.lane.apiKey, {
      externalExamKey: world.externalExamKey,
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toHaveLength(1);
  });

  it("writes the same-transaction integration.result.pull audit — issuer actor, issuer target, metadata without result content (D8.6 :1748-1753 / D12 :1951)", async () => {
    const world = await seedResultWorld();

    const res = await pull(world.lane.apiKey, {
      externalExamKey: world.externalExamKey,
      externalSubject: world.externalSubject,
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toHaveLength(1);

    await ctx.drainAuditWritesStrict();
    const rows = await pullAuditRowsFor(world.lane.issuerId);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.actorId).toBe(`issuer:${world.lane.issuerId}`);
    expect(row.targetType).toBe("external_issuer");
    expect(row.targetId).toBe(world.lane.issuerId);
    expect(row.metadata).toMatchObject({
      issuerId: world.lane.issuerId,
      externalExamKey: world.externalExamKey,
      externalSubject: world.externalSubject,
      resultCount: 1,
      paged: false,
    });
    // D12 red line: metadata carries the query anchors and the shape facts —
    // never a score, a pass/fail fact or a completion instant.
    const serialized = JSON.stringify(row.metadata);
    expect(serialized).not.toContain("totalScore");
    expect(serialized).not.toContain("passed");
    expect(serialized).not.toContain(String(world.scores[0]));

    // A failed authentication reads nothing and writes nothing — the audit
    // row is the record of a successful read.
    const denied = await pull(`pull-${randomUUID().replace(/-/g, "")}`, {
      externalExamKey: world.externalExamKey,
    });
    expect(denied.statusCode).toBe(401);
    await ctx.drainAuditWritesStrict();
    expect(await pullAuditRowsFor(world.lane.issuerId)).toHaveLength(1);
  });
});
