import { describe, expect, it } from "vitest";

/**
 * External-result wire contracts (ADR-031 D8.2 :1511-1548 canonical
 * projection, D8.6 :1720-1725 Pull read request/response, D13 :2055-2062
 * registration obligation — "未登记即视为未实现", #645 C5.3).
 *
 * PROTOCOL: the tests resolve the schema module with a dynamic import per
 * the repo's contract-test convention (federatedLaunch.test.ts) — every
 * case fails at the contract acquisition point while `externalResult.ts`
 * is absent, and the import resolves unchanged once the module lands.
 *
 * Proven here, per clause:
 *
 *  - ExternalResultProjectionSchema carries exactly the nine D8.2 fields and
 *    is strict, so internal primary keys (examId/attemptId/candidateId/
 *    enrollmentId), PII (name, seat, LaunchGrant display claims,
 *    candidate_profiles fields) and question-level results cannot enter the
 *    projection at runtime (D8.2 :1529-1540). schemaVersion is pinned to
 *    literal 1; attemptNo/resultVersion are positive integers —
 *    resultVersion is NOT pinned to 1 because today's constant 1 is an
 *    EXSEM-009 fact, and a future correction must ship a NEW version instead
 *    of rewriting a delivered payload (D8.2 :1553-1557); completedAt is an
 *    ISO datetime (the attempt's gradedAt, server time). Field names reuse
 *    ScoreResultSchema's totalScore/passed naming (D8.2 :1546-1547).
 *  - IntegrationResultsQuerySchema is the GET /integration/results query
 *    (D8.6 :1720-1725): externalExamKey required, externalSubject and
 *    completedSince optional, limit defaulting to 100 with the hard 500 cap
 *    (over-cap maps to 400 VALIDATION_ERROR at the route, never a silent
 *    truncate), cursor optional. Numeric params coerce per the repo's
 *    query-schema convention (common.ts PaginationParamsSchema).
 *  - IntegrationResultsResponseSchema is the projection array (D8.6 :1724);
 *    the next cursor travels in a response header, not in this body schema.
 */

/** Minimal structural view of the zod schemas under test. */
type SchemaUnderTest = {
  parse: (value: unknown) => unknown;
  safeParse: (value: unknown) => { success: boolean };
  shape: Record<string, unknown>;
};

async function externalResultModule(): Promise<{
  ExternalResultProjectionSchema: SchemaUnderTest;
  IntegrationResultsQuerySchema: SchemaUnderTest;
  IntegrationResultsResponseSchema: SchemaUnderTest;
}> {
  return (await import("./externalResult.js")) as never;
}

const VALID_PROJECTION = {
  schemaVersion: 1,
  issuer: "lab-issuer",
  externalSubject: "stu-0001",
  externalExamKey: "lab-exam-1",
  attemptNo: 1,
  totalScore: 87.5,
  passed: true,
  resultVersion: 1,
  completedAt: "2026-06-30T12:00:00.000Z",
};

/** D8.2 :1529-1540 — forbidden: internal UUIDs, PII, question-level results. */
const FORBIDDEN_KEYS = [
  "examId",
  "attemptId",
  "candidateId",
  "enrollmentId",
  "candidateName",
  "seat",
  "grantDisplayName",
  "questionResults",
] as const;

describe("ExternalResultProjectionSchema (ADR-031 D8.2 :1511-1548)", () => {
  it("carries exactly the nine projection fields", async () => {
    const { ExternalResultProjectionSchema } = await externalResultModule();
    expect(Object.keys(ExternalResultProjectionSchema.shape).sort()).toEqual([
      "attemptNo",
      "completedAt",
      "externalExamKey",
      "externalSubject",
      "issuer",
      "passed",
      "resultVersion",
      "schemaVersion",
      "totalScore",
    ]);
    expect(ExternalResultProjectionSchema.parse(VALID_PROJECTION)).toEqual(
      VALID_PROJECTION,
    );
  });

  it("rejects every missing field", async () => {
    const { ExternalResultProjectionSchema } = await externalResultModule();
    for (const key of Object.keys(ExternalResultProjectionSchema.shape)) {
      const partial: Record<string, unknown> = { ...VALID_PROJECTION };
      delete partial[key];
      expect(ExternalResultProjectionSchema.safeParse(partial).success).toBe(
        false,
      );
    }
  });

  it("rejects internal UUIDs, PII and question-level result keys (strict)", async () => {
    const { ExternalResultProjectionSchema } = await externalResultModule();
    for (const key of FORBIDDEN_KEYS) {
      expect(
        ExternalResultProjectionSchema.safeParse({
          ...VALID_PROJECTION,
          [key]: "leak",
        }).success,
      ).toBe(false);
    }
  });

  it("pins schemaVersion to literal 1", async () => {
    const { ExternalResultProjectionSchema } = await externalResultModule();
    expect(
      ExternalResultProjectionSchema.safeParse({
        ...VALID_PROJECTION,
        schemaVersion: 2,
      }).success,
    ).toBe(false);
    expect(
      ExternalResultProjectionSchema.safeParse({
        ...VALID_PROJECTION,
        schemaVersion: "1",
      }).success,
    ).toBe(false);
    expect(
      ExternalResultProjectionSchema.safeParse({
        ...VALID_PROJECTION,
        schemaVersion: 0,
      }).success,
    ).toBe(false);
  });

  it("requires completedAt to be an ISO datetime (the attempt's gradedAt)", async () => {
    const { ExternalResultProjectionSchema } = await externalResultModule();
    expect(
      ExternalResultProjectionSchema.safeParse({
        ...VALID_PROJECTION,
        completedAt: "2026-06-30T12:00:00.000Z",
      }).success,
    ).toBe(true);
    expect(
      ExternalResultProjectionSchema.safeParse({
        ...VALID_PROJECTION,
        completedAt: "2026-06-30",
      }).success,
    ).toBe(false);
    expect(
      ExternalResultProjectionSchema.safeParse({
        ...VALID_PROJECTION,
        completedAt: 1782000000000,
      }).success,
    ).toBe(false);
  });

  it("requires attemptNo and resultVersion to be positive integers", async () => {
    const { ExternalResultProjectionSchema } = await externalResultModule();
    for (const invalid of [0, -1, 1.5]) {
      expect(
        ExternalResultProjectionSchema.safeParse({
          ...VALID_PROJECTION,
          attemptNo: invalid,
        }).success,
      ).toBe(false);
      expect(
        ExternalResultProjectionSchema.safeParse({
          ...VALID_PROJECTION,
          resultVersion: invalid,
        }).success,
      ).toBe(false);
    }
    expect(
      ExternalResultProjectionSchema.safeParse({
        ...VALID_PROJECTION,
        attemptNo: 3,
      }).success,
    ).toBe(true);
    // resultVersion is a positive integer, not the literal 1: today it is
    // always 1 (EXSEM-009, no post-terminal regrading), and a future
    // correction must ship a new version rather than rewrite the payload
    // (D8.2 :1553-1557) — the schema must keep accepting it.
    expect(
      ExternalResultProjectionSchema.safeParse({
        ...VALID_PROJECTION,
        resultVersion: 2,
      }).success,
    ).toBe(true);
  });

  it("keeps totalScore a plain number and passed a boolean", async () => {
    const { ExternalResultProjectionSchema } = await externalResultModule();
    expect(
      ExternalResultProjectionSchema.safeParse({
        ...VALID_PROJECTION,
        totalScore: 0,
        passed: false,
      }).success,
    ).toBe(true);
    expect(
      ExternalResultProjectionSchema.safeParse({
        ...VALID_PROJECTION,
        totalScore: "87.5",
      }).success,
    ).toBe(false);
    expect(
      ExternalResultProjectionSchema.safeParse({
        ...VALID_PROJECTION,
        passed: "true",
      }).success,
    ).toBe(false);
  });
});

describe("IntegrationResultsQuerySchema (ADR-031 D8.6 :1720-1725)", () => {
  it("requires externalExamKey", async () => {
    const { IntegrationResultsQuerySchema } = await externalResultModule();
    expect(IntegrationResultsQuerySchema.safeParse({}).success).toBe(false);
    expect(
      IntegrationResultsQuerySchema.parse({ externalExamKey: "lab-exam-1" }),
    ).toEqual({ externalExamKey: "lab-exam-1", limit: 100 });
  });

  it("accepts externalSubject, completedSince and cursor as optionals", async () => {
    const { IntegrationResultsQuerySchema } = await externalResultModule();
    expect(
      IntegrationResultsQuerySchema.parse({
        externalExamKey: "lab-exam-1",
        externalSubject: "stu-0001",
        completedSince: "2026-06-01T00:00:00.000Z",
        cursor: "eyJjIjoxfQ",
        limit: "250",
      }),
    ).toEqual({
      externalExamKey: "lab-exam-1",
      externalSubject: "stu-0001",
      completedSince: "2026-06-01T00:00:00.000Z",
      cursor: "eyJjIjoxfQ",
      limit: 250,
    });
    expect(
      IntegrationResultsQuerySchema.safeParse({
        externalExamKey: "lab-exam-1",
        completedSince: "2026-06-01",
      }).success,
    ).toBe(false);
  });

  it("defaults limit to 100 and enforces the hard 500 cap", async () => {
    const { IntegrationResultsQuerySchema } = await externalResultModule();
    expect(
      IntegrationResultsQuerySchema.safeParse({
        externalExamKey: "lab-exam-1",
        limit: 500,
      }).success,
    ).toBe(true);
    expect(
      IntegrationResultsQuerySchema.safeParse({
        externalExamKey: "lab-exam-1",
        limit: 501,
      }).success,
    ).toBe(false);
    expect(
      IntegrationResultsQuerySchema.safeParse({
        externalExamKey: "lab-exam-1",
        limit: "501",
      }).success,
    ).toBe(false);
  });

  it("bounds the external anchors to the binding vocabulary (exam key 1–200, subject 1–255)", async () => {
    // The read audit carries both anchors in same-transaction metadata
    // (D8.6 :1748-1753), so an unbounded value would surface as a
    // metadata-overflow 500 instead of the 400 an invalid query owes
    // (D8.6 :1754-1757). The bounds mirror integrationAdmin.ts:127,140.
    const { IntegrationResultsQuerySchema } = await externalResultModule();
    expect(
      IntegrationResultsQuerySchema.safeParse({
        externalExamKey: "",
      }).success,
    ).toBe(false);
    expect(
      IntegrationResultsQuerySchema.safeParse({
        externalExamKey: "k".repeat(200),
      }).success,
    ).toBe(true);
    expect(
      IntegrationResultsQuerySchema.safeParse({
        externalExamKey: "k".repeat(201),
      }).success,
    ).toBe(false);
    expect(
      IntegrationResultsQuerySchema.safeParse({
        externalExamKey: "lab-exam-1",
        externalSubject: "",
      }).success,
    ).toBe(false);
    expect(
      IntegrationResultsQuerySchema.safeParse({
        externalExamKey: "lab-exam-1",
        externalSubject: "s".repeat(255),
      }).success,
    ).toBe(true);
    expect(
      IntegrationResultsQuerySchema.safeParse({
        externalExamKey: "lab-exam-1",
        externalSubject: "s".repeat(256),
      }).success,
    ).toBe(false);
  });
});

describe("IntegrationResultsResponseSchema (ADR-031 D8.6 :1724)", () => {
  it("is the array of the canonical projection", async () => {
    const { IntegrationResultsResponseSchema } = await externalResultModule();
    expect(IntegrationResultsResponseSchema.parse([VALID_PROJECTION])).toEqual([
      VALID_PROJECTION,
    ]);
    expect(
      IntegrationResultsResponseSchema.safeParse(VALID_PROJECTION).success,
    ).toBe(false);
    expect(
      IntegrationResultsResponseSchema.safeParse([
        { ...VALID_PROJECTION, examId: "leaked-uuid" },
      ]).success,
    ).toBe(false);
    expect(IntegrationResultsResponseSchema.safeParse([]).success).toBe(true);
  });
});
