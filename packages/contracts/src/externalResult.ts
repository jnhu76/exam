import { z } from "zod";

/**
 * External-result wire contracts (ADR-031 D8.2 :1511-1548 canonical result
 * projection, D8.6 :1720-1725 Pull read request/response, D13 :2055-2062
 * registration — "未登记即视为未实现", #645 C5.3). The Webhook payload and
 * the Pull response are the SAME projection, assembled later by the single
 * external-result function (C5.5) — never re-shaped per channel.
 *
 * The projection states only facts Exam owns: no internal primary keys
 * (D8.2 :1529-1536) and no PII (D8.2 :1537-1540) — externalSubject is the
 * only person reference. Field names follow ScoreResultSchema's
 * totalScore/passed naming (D8.2 :1546-1547). resultVersion is a positive
 * integer, not the literal 1: today it is always 1 (EXSEM-009, no
 * post-terminal regrading), and a future correction must ship a NEW version
 * instead of rewriting a delivered payload (D8.2 :1553-1557).
 */
export const ExternalResultProjectionSchema = z
  .object({
    schemaVersion: z.literal(1),
    issuer: z.string(),
    externalSubject: z.string(),
    externalExamKey: z.string(),
    attemptNo: z.number().int().min(1),
    totalScore: z.number(),
    passed: z.boolean(),
    resultVersion: z.number().int().min(1),
    completedAt: z.string().datetime(),
  })
  .strict();

/** The canonical external-result projection. */
export type ExternalResultProjection = z.infer<
  typeof ExternalResultProjectionSchema
>;

/**
 * Query for GET /integration/results (D8.6 :1720-1725). externalExamKey is
 * required; externalSubject/completedSince are optional filters;
 * completedSince filters on completedAt and is NOT an incremental cursor
 * (manual late publication and late bindings would be missed). limit
 * defaults to 100 with the hard 500 cap — the over-cap failure maps to 400
 * VALIDATION_ERROR at the route, never a silent truncate. cursor is the
 * keyset continuation. The externalExamKey/externalSubject bounds mirror the
 * binding vocabulary the admin surface enforces (integrationAdmin.ts:127,140:
 * exam key 1–200, subject 1–255) — the audit row carries both anchors, so an
 * unbounded value would turn a malformed query into a same-transaction
 * metadata-overflow 500 instead of 400. Numeric params coerce per the repo's
 * query-schema convention (common.ts PaginationParamsSchema).
 */
export const IntegrationResultsQuerySchema = z.object({
  externalExamKey: z.string().min(1).max(200),
  externalSubject: z.string().min(1).max(255).optional(),
  completedSince: z.string().datetime().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  cursor: z.string().optional(),
});

/** Parsed query for GET /integration/results. */
export type IntegrationResultsQuery = z.infer<
  typeof IntegrationResultsQuerySchema
>;

/**
 * Response body for GET /integration/results (D8.6 :1724): the canonical
 * projection array. The next keyset cursor travels in a response header,
 * not in this body schema.
 */
export const IntegrationResultsResponseSchema = z.array(
  ExternalResultProjectionSchema,
);

/** Response body for GET /integration/results. */
export type IntegrationResultsResponse = z.infer<
  typeof IntegrationResultsResponseSchema
>;
