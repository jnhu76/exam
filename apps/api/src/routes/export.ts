import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { ErrorResponseSchema } from "@exam/contracts";
import { createAttemptRepo } from "@exam/db/repository/attemptRepo";
import { createExamRepo } from "@exam/db/repository/examRepo";
import { createCandidateFieldRepo } from "@exam/db/repository/candidateFieldRepo";
import { ensureTargetOrg, getRequestContext } from "./helpers.js";
import { resolveAdminResultsAccess } from "./resultsAccessPolicy.js";
import { generateCSV } from "@exam/import-export";
import { Permission } from "@exam/authz";
import { buildErrorResponse } from "../lib/errorResponse.js";
import { recordSensitiveReadAudit } from "../audit/auditWriter.js";
import { createCandidateDisplayProjector } from "../lib/candidateDisplay.js";

/**
 * Zod schema for route parameters that expect a UUID `id`.
 */
const idParamsSchema = z.object({ id: z.string().uuid() });

/** OpenAPI security definition for cookie-based authentication. */
const cookieAuth = [{ cookieAuth: [] }] as const;

/**
 * Fastify plugin that registers the data export routes.
 */
export const exportRoutes: FastifyPluginAsync = async (fastify) => {
  /**
   * GET /exams/:id/export/scores
   *
   * Exports graded attempt scores for the specified exam as a CSV file.
   * Admin-only. The CSV includes candidate name, custom fields, score,
   * pass status, attempt number, and submission time.
   */
  fastify.get(
    "/exams/:id/export/scores",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireCapability(Permission.ScoreExport),
      ],
      schema: {
        params: idParamsSchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: z.string(),
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const { id: examId } = request.params as { id: string };
      const ctx = ensureTargetOrg(getRequestContext(request));
      // ADR-006: capture the operation now once from the time authority and
      // thread it through every time-sensitive decision in this request.
      const now = fastify.now();

      const examRepo = createExamRepo(fastify.db);
      const exam = await examRepo.findById(ctx, examId);
      if (!exam) {
        return reply
          .code(404)
          .send(buildErrorResponse(request.id, "RESOURCE_NOT_FOUND"));
      }

      const attemptRepo = createAttemptRepo(fastify.db);
      const unresolvedCount = await attemptRepo.countUnresolvedByExam(
        ctx,
        examId,
      );
      // ADR-005 §Close & export policy (binding): one shared policy authority
      // for the score list, scores, and export. This route only maps the
      // verdict to its wire responses. Export opts out of the zero-graded
      // block so the established headers-only CSV line stays 200.
      const access = resolveAdminResultsAccess(exam, now, unresolvedCount, 0, {
        allowZeroGraded: true,
      });
      if (!access.allowed) {
        switch (access.verdict) {
          case "EXAM_CANCELED":
            return reply
              .code(409)
              .send(
                buildErrorResponse(
                  request.id,
                  "EXAM_CANCELED_RESULTS_UNAVAILABLE",
                  { reason: "CANCELLATION_MARKER_NOT_IMPLEMENTED" },
                ),
              );
          case "UNRESOLVED_ATTEMPTS_EXIST":
            return reply.code(409).send(
              buildErrorResponse(request.id, "RESOURCE_CONFLICT", {
                reason: "UNRESOLVED_ATTEMPTS_EXIST",
                activeAttemptCount: access.unresolvedCount,
              }),
            );
          case "EXAM_NOT_FINISHED":
          // NO_GRADED_ATTEMPTS is unreachable under allowZeroGraded; both map
          // to the same wire reason, kept for an exhaustive mapping.
          case "NO_GRADED_ATTEMPTS":
            return reply.code(409).send(
              buildErrorResponse(request.id, "RESOURCE_CONFLICT", {
                reason: "EXAM_NOT_FINISHED",
              }),
            );
        }
      }
      // ADR-030 D6 + ADR-005 amendment (2026-11-29, scope corrected per the
      // Owner rework order): the staff DELIVERY export is publication-gated
      // only on ROSTER exams. The judging fact is the frozen exam-row flag
      // controlFlags.requireRosterAdmission — not the deployment capability
      // switch — so the gate survives withdrawal of the trial append config
      // and an app rebuild on the same database. Ordinary account exams keep
      // the ADR-005 export conditions alone (ended + no unresolved →
      // exportable before publication). The check sits AFTER the shared
      // ADR-005 access verdict (canceled > unresolved > not-ended keep their
      // existing precedence and wire shapes) and is deliberately NOT in
      // resolveAdminResultsAccess: the admin score list, grading queue and
      // other pre-publication management surfaces remain ungated.
      if (
        exam.controlFlags.requireRosterAdmission &&
        exam.resultsPublishedAt === null
      ) {
        return reply
          .code(409)
          .send(buildErrorResponse(request.id, "EXAM_RESULTS_NOT_PUBLISHED"));
      }

      const results = await attemptRepo.listGradedByExam(ctx, examId);

      const candidateFieldRepo = createCandidateFieldRepo(fastify.db);
      const fields = (await candidateFieldRepo.list(ctx)).sort(
        (a, b) => a.sortOrder - b.sortOrder,
      );
      const fieldPairs = fields.map((f) => ({
        key: f.name,
        label: f.label || f.name,
      }));

      const headers = [
        // i18n-copy-allow: data-format — CSV export header/value data contract
        "考生姓名",
        ...fieldPairs.map((fp) => fp.label),
        // i18n-copy-allow: data-format — CSV export header/value data contract
        "成绩",
        // i18n-copy-allow: data-format — CSV export header/value data contract
        "及格状态",
        // i18n-copy-allow: data-format — CSV export header/value data contract
        "尝试次数",
        // i18n-copy-allow: data-format — CSV export header/value data contract
        "提交时间",
      ];

      // i18n-copy-allow: data-format — CSV export header/value data contract
      const passedLabel = "及格";
      // i18n-copy-allow: data-format — CSV export header/value data contract
      const notPassedLabel = "不及格";

      // ADR-030 D6: ONE display projection (account name -> frozen roster
      // snapshot -> explicit placeholder); never a bare "-" or a dropped row.
      const candidateDisplay = createCandidateDisplayProjector(fastify.db, ctx);
      const rows = await Promise.all(
        results.map(async (r) => ({
          考生姓名: await candidateDisplay.nameFor(
            examId,
            r.attempt.candidateId,
            r.candidateUser?.name,
            r.candidateProfile.source,
          ),
          ...fieldPairs.reduce(
            (acc, fp) => {
              acc[fp.label] = r.candidateProfile.fields[fp.key] ?? "";
              return acc;
            },
            {} as Record<string, unknown>,
          ),
          成绩: r.attempt.score,
          及格状态: r.attempt.passed ? passedLabel : notPassedLabel,
          尝试次数: r.attempt.attemptNo,
          提交时间: r.attempt.submittedAt?.toISOString() ?? "",
        })),
      );

      const csv = "\uFEFF" + generateCSV(headers, rows);

      reply.header("Content-Type", "text/csv; charset=utf-8");
      reply.header(
        "Content-Disposition",
        `attachment; filename="scores-${examId}-${Date.now()}.csv"`,
      );

      await recordSensitiveReadAudit(fastify.db, request, ctx, {
        action: "export_scores",
        targetType: "exam",
        targetId: examId,
        metadata: { format: "csv", rowCount: results.length },
      });

      return reply.send(csv);
    },
  );
};
