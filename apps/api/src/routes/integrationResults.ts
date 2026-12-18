import type { FastifyPluginAsync } from "fastify";
import {
  ErrorResponseSchema,
  IntegrationResultsQuerySchema,
  IntegrationResultsResponseSchema,
} from "@exam/contracts";
import type { IntegrationResultsQuery } from "@exam/contracts";
import { AuditAction } from "@exam/authz";
import { resolveCandidateResultVisibility } from "@exam/exam-engine";
import type { Exam, ExamAttempt } from "@exam/domain";
import { executeInTransaction } from "@exam/db/types";
import {
  createExternalResultQueryRepo,
  type ExternalResultPullCandidate,
  type ExternalResultPullCursor,
} from "@exam/db/repository/externalResultQueryRepo";
import { recordAtomicHttpAudit } from "../audit/auditWriter.js";
import { buildErrorResponse } from "../lib/errorResponse.js";
import { buildExternalResultProjection } from "../lib/externalResult/externalResultProjection.js";

/**
 * GET /integration/results — the authenticated Pull API (ADR-031 D8.6
 * :1706-1760, #645 C5.9). The external issuer authenticates with its Bearer
 * API key (the `authenticateIntegrationIssuer` boundary; every failure is
 * the same opaque 401 INTEGRATION_UNAUTHORIZED); the read scope is resolved
 * SERVER-SIDE from the due items 1–3 — this issuer's active exam binding
 * for the requested externalExamKey, this issuer's active identity
 * bindings, and what `resolveCandidateResultVisibility("own")` reports
 * visible right now (EXSEM-018: one visibility authority). The request can
 * only narrow the answer (externalSubject/completedSince/cursor/limit), never
 * widen it; it does not require a webhook endpoint, does not consult
 * delivery rows, and does no ceiling determination (D8.6 :1741-1745 — a
 * revoked deployment keeps reading).
 *
 * READ AUDIT (D8.6 :1748-1753 / D12 :1951): every successful call writes
 * `integration.result.pull` in the SAME transaction as the read, actor
 * `issuer:<issuerId>`, target the external_issuers row; metadata carries the
 * query anchors and the shape facts, never result content. A leaked key
 * therefore cannot pull results without a trace.
 *
 * PAGINATION (D8.6 :1719-1721): opaque keyset cursor over the ordering
 * tuple (completedAt, externalSubject, attemptNo). The SQL examines up to
 * `limit + 1` raw candidate rows and the route narrows them through the
 * visibility authority — so a page may return fewer rows than `limit` while
 * a continuation exists; pages neither overlap nor lose rows, and an
 * exhausted read sends no continuation header. The next cursor travels in
 * the `x-next-cursor` response header because the body is the bare
 * projection array.
 */

/**
 * The opaque wire cursor: base64url of `[completedAtIso, externalSubject,
 * attemptNo]`. JSON+base64url rather than the audit route's `iso|id` form
 * because the tuple's middle member is an issuer-chosen string that may
 * contain any character.
 */
function encodePullCursor(cursor: ExternalResultPullCursor): string {
  return Buffer.from(
    JSON.stringify([
      cursor.completedAt.toISOString(),
      cursor.externalSubject,
      cursor.attemptNo,
    ]),
    "utf8",
  ).toString("base64url");
}

/** Decodes the wire cursor; null for anything malformed. */
function decodePullCursor(raw: string): ExternalResultPullCursor | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length !== 3) {
    return null;
  }
  const [completedAtIso, externalSubject, attemptNo] = parsed as unknown[];
  if (
    typeof completedAtIso !== "string" ||
    typeof externalSubject !== "string" ||
    typeof attemptNo !== "number" ||
    !Number.isInteger(attemptNo) ||
    attemptNo < 1
  ) {
    return null;
  }
  const completedAt = new Date(completedAtIso);
  if (Number.isNaN(completedAt.getTime())) {
    return null;
  }
  return { completedAt, externalSubject, attemptNo };
}

/**
 * The tuple a continuation resumes strictly after. The gradedAt cast is
 * backed by the repository's raw-row bound (externalResultQueryRepo
 * listVisibleForPull): every examined row carries a graded_at, because a
 * graded row without one is not_graded-invisible (EXSEM-018) and has no
 * position in this keyset order at all.
 */
function tupleOf(candidate: ExternalResultPullCandidate): {
  completedAt: Date;
  externalSubject: string;
  attemptNo: number;
} {
  return {
    completedAt: candidate.attempt.gradedAt as Date,
    externalSubject: candidate.identityBinding.externalSubject,
    attemptNo: candidate.attempt.attemptNo,
  };
}

export const integrationResultsRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get(
    "/integration/results",
    {
      preHandler: [fastify.authenticateIntegrationIssuer],
      schema: {
        querystring: IntegrationResultsQuerySchema,
        response: {
          // The 200 body is the bare projection array. `x-next-cursor` is
          // declared next to it so the generated OpenAPI exposes the keyset
          // continuation header to machine readers — the runtime serializer
          // resolves the body through the `properties` wrapper (D8.6).
          200: {
            properties: IntegrationResultsResponseSchema,
            headers: {
              "x-next-cursor": {
                type: "string",
                description:
                  "Opaque keyset continuation cursor over (completedAt, externalSubject, attemptNo); present only when another page exists",
              },
            },
          },
          400: ErrorResponseSchema,
          401: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const issuer = request.integrationIssuer;
      if (!issuer) {
        // Unreachable when the boundary is mounted; a missing signal is a
        // wiring bug, not a client error.
        return reply
          .code(401)
          .send(buildErrorResponse(request.id, "INTEGRATION_UNAUTHORIZED"));
      }
      // Fastify validated the querystring against IntegrationResultsQuerySchema
      // (D13 :2055-2062); over-cap limit and a missing externalExamKey never
      // reach the handler (400 VALIDATION_ERROR via the house error handler).
      const query = request.query as IntegrationResultsQuery;

      let cursor: ExternalResultPullCursor | undefined;
      if (query.cursor !== undefined) {
        cursor = decodePullCursor(query.cursor) ?? undefined;
        if (!cursor) {
          return reply
            .code(400)
            .send(buildErrorResponse(request.id, "INVALID_CURSOR"));
        }
      }

      const projections = await executeInTransaction(fastify.db, async (tx) => {
        const queryRepo = createExternalResultQueryRepo(tx);
        // One extra raw row answers "is there a continuation?" without a
        // second query; the page limit itself applies to raw candidates and
        // the visibility authority narrows below it (see module comment).
        const rows = await queryRepo.listVisibleForPull(issuer.tenant, {
          issuerId: issuer.issuerId,
          externalExamKey: query.externalExamKey,
          ...(query.externalSubject !== undefined
            ? { externalSubject: query.externalSubject }
            : {}),
          ...(query.completedSince !== undefined
            ? { completedSince: new Date(query.completedSince) }
            : {}),
          limit: query.limit + 1,
          ...(cursor !== undefined ? { cursor } : {}),
        });
        const paged = rows.length > query.limit;
        const examined = paged ? rows.slice(0, query.limit) : rows;

        // Due item 1 — the shared visibility authority (own view only).
        const visible = examined.filter((candidate) => {
          const exam = candidate.exam as Exam;
          const attempt = candidate.attempt as ExamAttempt;
          return resolveCandidateResultVisibility(exam, attempt, "own").visible;
        });

        if (paged) {
          // Anchor the continuation on the LAST EXAMINED raw row: invisible
          // rows never trap the pager on an unanchorable all-hidden page,
          // and rows behind the anchor are simply re-narrowed next round.
          // Every examined row is anchorable — the repository's raw set
          // bounds graded_at non-null (a graded row without it is
          // not_graded-invisible and has no keyset position), so the anchor
          // tuple is always encodable.
          const anchor = examined[examined.length - 1]!;
          reply.header("x-next-cursor", encodePullCursor(tupleOf(anchor)));
        }
        reply.header("cache-control", "no-store");

        // Visibility returned visible, which guarantees the four graded
        // fields are present (candidateResultVisibility.ts :62-69); the
        // projection invariant holds.
        const page = visible.map((candidate) =>
          buildExternalResultProjection({
            issuer: candidate.issuer,
            examBinding: candidate.examBinding,
            identityBinding: candidate.identityBinding,
            attempt: {
              attemptNo: candidate.attempt.attemptNo,
              score: candidate.attempt.score as number,
              passed: candidate.attempt.passed as boolean,
              gradedAt: candidate.attempt.gradedAt as Date,
            },
          }),
        );

        // Same transaction as the read (D8.6 :1748-1753): the row records
        // THIS read — anchors and shape facts, never result content.
        await recordAtomicHttpAudit(tx, request, issuer.tenant, {
          action: AuditAction.IntegrationResultPull,
          targetType: "external_issuer",
          targetId: issuer.issuerId,
          metadata: {
            issuerId: issuer.issuerId,
            externalExamKey: query.externalExamKey,
            ...(query.externalSubject !== undefined
              ? { externalSubject: query.externalSubject }
              : {}),
            resultCount: page.length,
            paged,
          },
        });

        return page;
      });

      return reply.send(projections);
    },
  );
};
