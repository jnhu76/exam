import { and, asc, eq, gte, isNotNull, sql } from "drizzle-orm";
import {
  examAttempts,
  examEnrollments,
  exams,
  externalExamBindings,
  externalIdentityBindings,
  externalIssuers,
} from "../schema/pg.js";
import type { Database, TenantContext } from "../types.js";
import { resolveOrganizationId } from "./baseRepo.js";
import type { ExternalExamBindingRow } from "./externalExamBindingRepo.js";
import type { ExternalIdentityBindingRow } from "./externalIdentityBindingRepo.js";
import type { ExternalIssuerRow } from "./externalIssuerRepo.js";

/**
 * Read face of the external-result convergence scan (ADR-031 D8.3
 * :1587-1589, D14 :2114-2115, #645).
 *
 * PROTOCOL (D8.3 :1587-1589): the due candidate set starts FROM the
 * bindings — an issuer's active exam bindings intersected with that same
 * issuer's active identity bindings, over the graded attempts of the
 * resulting (candidate, exam) pairs. The SQL never treats exam_attempts as
 * the driving relation, so scan cost tracks the integration size, not the
 * organization's attempt volume (D14 :2114-2115); graded attempts no
 * binding pair covers never enter the set. Due item 4's issuer half
 * (enabled + webhook_endpoint_url set) is pre-filtered in the same
 * statement; the deployment ceiling and the per-issuer visibility gate are
 * the scan's concerns, not the SQL's — the visibility gate (due item 1)
 * is deliberately NOT recomputed here.
 *
 * OWNERSHIP: the external-result module may not import externalIssuerRepo
 * or the binding repos (D11.3 EXTERNAL_RESULT_ISOLATION), so this
 * repository owns every issuer/binding read the scan, the delivery loop
 * and the Pull API need: the per-organization issuer walk, the loop's
 * webhook_endpoint_url/enabled read point, the Pull digest lookup and the
 * Pull visible-range query.
 */

/** One issuer row of the scan's per-organization walk (due item 4). */
export type ExternalResultDeliveryIssuer = ExternalIssuerRow;

/** The delivery loop's webhook read target for one issuer row. */
export interface ExternalResultDeliveryTarget {
  webhookEndpointUrl: string | null;
  enabled: boolean;
}

/**
 * One candidate (attempt, issuer) delivery lane: the binding triple whose
 * external keys freeze into the payload, plus the exam and attempt rows the
 * visibility gate and the projection read.
 */
export interface ExternalResultCandidate {
  issuer: ExternalIssuerRow;
  examBinding: ExternalExamBindingRow;
  identityBinding: ExternalIdentityBindingRow;
  exam: typeof exams.$inferSelect;
  attempt: typeof examAttempts.$inferSelect;
}

/** One Pull read lane — the same persisted shape as the scan candidate. */
export type ExternalResultPullCandidate = ExternalResultCandidate;

/** The decoded keyset continuation for {@link listVisibleForPull}. */
export interface ExternalResultPullCursor {
  completedAt: Date;
  externalSubject: string;
  attemptNo: number;
}

/**
 * Creates the external-result query repository. Accepts `TenantContext`
 * like the sibling externalResultOutboxRepo — the scan/loop project a
 * system identity upstream and this repository only scopes rows by
 * `organizationId`.
 *
 * @param db - Drizzle database connection.
 */
export function createExternalResultQueryRepo(db: Database) {
  const orgId = (ctx: TenantContext) => resolveOrganizationId(ctx);

  return {
    /**
     * Lists the delivery lanes of one organization: enabled issuers with a
     * webhook endpoint (the issuer half of due item 4). The convergence
     * scan walks these and queries each lane's candidate set.
     */
    async listDeliveryIssuers(
      ctx: TenantContext,
    ): Promise<ExternalResultDeliveryIssuer[]> {
      const rows = await db
        .select()
        .from(externalIssuers)
        .where(
          and(
            eq(externalIssuers.organizationId, orgId(ctx)),
            eq(externalIssuers.status, "enabled"),
            isNotNull(externalIssuers.webhookEndpointUrl),
          ),
        )
        .orderBy(asc(externalIssuers.createdAt), asc(externalIssuers.id));
      return rows;
    },

    /**
     * The binding-driven candidate set for one issuer (D8.3 :1587-1589):
     * graded attempts of (candidate, exam) pairs where the issuer holds an
     * active exam binding AND the candidate holds that same issuer's
     * active identity binding. Anchored FROM the exam bindings and joined
     * through enrollments to attempts — never an attempts-driven scan.
     */
    async listConvergenceCandidates(
      ctx: TenantContext,
      input: { issuerId: string },
    ): Promise<ExternalResultCandidate[]> {
      return await db
        .select({
          issuer: externalIssuers,
          examBinding: externalExamBindings,
          identityBinding: externalIdentityBindings,
          exam: exams,
          attempt: examAttempts,
        })
        .from(externalExamBindings)
        .innerJoin(
          externalIssuers,
          and(
            eq(externalIssuers.id, externalExamBindings.issuerId),
            eq(externalIssuers.status, "enabled"),
            isNotNull(externalIssuers.webhookEndpointUrl),
          ),
        )
        .innerJoin(exams, eq(exams.id, externalExamBindings.examId))
        .innerJoin(
          examEnrollments,
          and(
            eq(examEnrollments.examId, externalExamBindings.examId),
            eq(
              examEnrollments.organizationId,
              externalExamBindings.organizationId,
            ),
          ),
        )
        .innerJoin(
          externalIdentityBindings,
          and(
            eq(
              externalIdentityBindings.organizationId,
              externalExamBindings.organizationId,
            ),
            eq(
              externalIdentityBindings.issuerId,
              externalExamBindings.issuerId,
            ),
            eq(
              externalIdentityBindings.candidateProfileId,
              examEnrollments.candidateId,
            ),
            eq(externalIdentityBindings.status, "active"),
          ),
        )
        .innerJoin(
          examAttempts,
          and(
            eq(examAttempts.enrollmentId, examEnrollments.id),
            eq(examAttempts.status, "graded"),
          ),
        )
        .where(
          and(
            eq(externalExamBindings.organizationId, orgId(ctx)),
            eq(externalExamBindings.issuerId, input.issuerId),
            eq(externalExamBindings.status, "active"),
          ),
        )
        .orderBy(asc(examAttempts.attemptNo), asc(examAttempts.id));
    },

    /**
     * The delivery loop's read point for one issuer's webhook endpoint and
     * enabled flag (webhook_endpoint_url stays unconsumed by any other
     * surface). Null when the issuer row does not exist in the context
     * organization.
     */
    async getDeliveryTarget(
      ctx: TenantContext,
      issuerId: string,
    ): Promise<ExternalResultDeliveryTarget | null> {
      const [row] = await db
        .select({
          webhookEndpointUrl: externalIssuers.webhookEndpointUrl,
          status: externalIssuers.status,
        })
        .from(externalIssuers)
        .where(
          and(
            eq(externalIssuers.organizationId, orgId(ctx)),
            eq(externalIssuers.id, issuerId),
          ),
        );
      if (!row) {
        return null;
      }
      return {
        webhookEndpointUrl: row.webhookEndpointUrl,
        enabled: row.status === "enabled",
      };
    },

    /**
     * The Pull API's digest lookup (D8.6 :1706-1714): every issuer row whose
     * `result_api_key_digest` matches the presented key's SHA-256. Returns
     * ALL matches — the deployment-wide partial unique index caps this at
     * one, and the authentication function fail-closes on zero or multiple
     * rows instead of picking one (D8.6 :1710-1711), so the repository must
     * not hide a duplicate behind `LIMIT 1`. Deployment-level on purpose:
     * the issuer row is the tenant anchor, the digest is the credential.
     */
    async findByIssuerResultKeyDigest(
      digest: string,
    ): Promise<ExternalIssuerRow[]> {
      return await db
        .select()
        .from(externalIssuers)
        .where(eq(externalIssuers.resultApiKeyDigest, digest))
        .orderBy(asc(externalIssuers.id));
    },

    /**
     * The Pull API's visible range for one issuer lane (D8.6 :1726-1745).
     * The scope is server-resolved from the due items 1–3 the same way the
     * convergence scan resolves them: the SQL is driven FROM the issuer's
     * active exam binding for `externalExamKey`, joined through the SAME
     * issuer's active identity bindings to the graded attempts of the
     * resulting (candidate, exam) pairs — never attempts-driven, never
     * delivery-row-dependent, no ceiling and no webhook requirement. The
     * visibility gate (due item 1) is deliberately NOT recomputed here: the
     * SQL only bounds the set to graded attempts WITH a graded_at, and the
     * caller applies resolveCandidateResultVisibility("own") per row
     * (EXSEM-018).
     *
     * INVARIANT (the graded_at bound): every returned row is anchorable for
     * the caller's keyset walk. A graded row whose graded_at is null is
     * classified not_graded by the visibility authority (invisible, so it
     * can never be projected) AND has no position in the ordering tuple
     * below — admitting it would let the caller anchor a continuation on a
     * null completedAt. Filtering it here keeps the raw candidate set
     * consistent with its own keyset order; such rows join the set once
     * grading completes (the next full sweep picks them up).
     *
     * Rows order by the keyset tuple (gradedAt, externalSubject, attemptNo);
     * `cursor` resumes strictly AFTER that tuple so pages neither overlap
     * nor lose rows. `completedSince` is a plain filter on gradedAt, not a
     * cursor (D8.6 :1732-1740).
     */
    async listVisibleForPull(
      ctx: TenantContext,
      input: {
        issuerId: string;
        externalExamKey: string;
        externalSubject?: string;
        completedSince?: Date;
        limit: number;
        cursor?: ExternalResultPullCursor;
      },
    ): Promise<ExternalResultPullCandidate[]> {
      return await db
        .select({
          issuer: externalIssuers,
          examBinding: externalExamBindings,
          identityBinding: externalIdentityBindings,
          exam: exams,
          attempt: examAttempts,
        })
        .from(externalExamBindings)
        // The issuer row joins for the projection's frozen `issuer_key` —
        // deliberately WITHOUT the enabled/webhook pre-filter the scan uses:
        // the Pull read requires neither (D8.6 :1729-1745).
        .innerJoin(
          externalIssuers,
          eq(externalIssuers.id, externalExamBindings.issuerId),
        )
        .innerJoin(exams, eq(exams.id, externalExamBindings.examId))
        .innerJoin(
          examEnrollments,
          and(
            eq(examEnrollments.examId, externalExamBindings.examId),
            eq(
              examEnrollments.organizationId,
              externalExamBindings.organizationId,
            ),
          ),
        )
        .innerJoin(
          externalIdentityBindings,
          and(
            eq(
              externalIdentityBindings.organizationId,
              externalExamBindings.organizationId,
            ),
            eq(
              externalIdentityBindings.issuerId,
              externalExamBindings.issuerId,
            ),
            eq(
              externalIdentityBindings.candidateProfileId,
              examEnrollments.candidateId,
            ),
            eq(externalIdentityBindings.status, "active"),
          ),
        )
        .innerJoin(
          examAttempts,
          and(
            eq(examAttempts.enrollmentId, examEnrollments.id),
            eq(examAttempts.status, "graded"),
          ),
        )
        .where(
          and(
            eq(externalExamBindings.organizationId, orgId(ctx)),
            eq(externalExamBindings.issuerId, input.issuerId),
            eq(externalExamBindings.externalExamKey, input.externalExamKey),
            eq(externalExamBindings.status, "active"),
            // The graded_at anchorability bound (see the method doc): a
            // graded row without graded_at has no keyset position and is
            // not_graded-invisible anyway.
            isNotNull(examAttempts.gradedAt),
            input.externalSubject === undefined
              ? undefined
              : eq(
                  externalIdentityBindings.externalSubject,
                  input.externalSubject,
                ),
            input.completedSince === undefined
              ? undefined
              : gte(examAttempts.gradedAt, input.completedSince),
            input.cursor === undefined
              ? undefined
              : sql`(${examAttempts.gradedAt}, ${externalIdentityBindings.externalSubject}, ${examAttempts.attemptNo}) > (${input.cursor.completedAt.toISOString()}::timestamptz, ${input.cursor.externalSubject}, ${input.cursor.attemptNo})`,
          ),
        )
        .orderBy(
          asc(examAttempts.gradedAt),
          asc(externalIdentityBindings.externalSubject),
          asc(examAttempts.attemptNo),
        )
        .limit(input.limit);
    },
  };
}

export type ExternalResultQueryRepo = ReturnType<
  typeof createExternalResultQueryRepo
>;
