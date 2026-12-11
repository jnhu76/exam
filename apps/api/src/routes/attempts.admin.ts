import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  MisconductMarkWithOperationRequestSchema,
  ForceSubmitWithOperationRequestSchema,
  AttemptCommandReceiptResponseSchema,
  TimeGrantRequestSchema,
  TimeGrantResponseSchema,
  AttemptTimelineResponseSchema,
  AnswerSaveReceiptSummarySchema,
  AttemptIdParamsSchema,
  AttemptExportResponseSchema,
  type AttemptExportData,
  type AttemptExportQuestionResult,
  ErrorResponseSchema,
} from "@exam/contracts";
import type { RequestContext } from "@exam/domain";
import { generateCSV } from "@exam/import-export";
import { NotFoundError } from "@exam/domain";
import { Permission } from "@exam/authz";
import { createAttemptRepo } from "@exam/db/repository/attemptRepo";
import { createAuditLogRepo } from "@exam/db/repository/auditLogRepo";
import {
  ensureTargetOrg,
  formatZodError,
  getRequestContext,
} from "./helpers.js";
import { cookieAuth } from "./attempts.shared.js";
import {
  formatPlainExportValue,
  resolveExportAnswerView,
} from "../lib/attemptExportAnswer.js";
import { recordSensitiveReadAudit } from "../audit/auditWriter.js";
import { grantWithOperationRaceRecovery } from "../orchestrators/operatorGrantExecution.js";
import { forceSubmitWithOperationRaceRecovery } from "../orchestrators/forceSubmitExecution.js";
import { misconductMarkWithOperationRaceRecovery } from "../orchestrators/misconductMarkExecution.js";
import {
  adminCommandDeniedOnResponse,
  emitForceSubmitCommandCompleted,
  emitTimeGrantCommandCompleted,
} from "./adminCommandTelemetry.js";

/**
 * Registers all admin-facing attempt routes: misconduct flag, force-submit,
 * and time-grants.
 */
export async function registerAdminAttemptRoutes(fastify: FastifyInstance) {
  /**
   * POST /admin/attempts/:attemptId/misconduct — Admin records a misconduct
   * flag on an attempt (informational; does not change status). Allowed on
   * any attempt status (ADR-014 §1: incident state is orthogonal to Attempt
   * status).
   *
   * The request carries an operationId (client-generated command identity).
   * The execution is a durable, operationId-keyed command arbitrated by the
   * shared `attempt_command_receipts` table (the same single
   * `(organization_id, operation_id)` arbiter as force-submit): the first
   * execution atomically commits receipt + projection + audit; a replay of
   * the same operationId + canonical payload returns the STORED immutable
   * result_payload (no projection churn, no new audit); any drift (different
   * payload / command / attempt) is a 409 IDEMPOTENCY_CONFLICT. The response
   * is the operation receipt — NOT `{ ok: true }`.
   *
   * Misconduct concurrency: the orchestrator takes `exam_attempts FOR UPDATE`
   * inside the receipt transaction so concurrent marks on the same attempt
   * serialize deterministically. The append-only receipt table is the
   * authoritative history; `exam_attempts.misconduct` is the projection of the
   * latest applied receipt. Audit event: attempt.misconductFlagged (metadata
   * carries operationId + severity + notes).
   */
  fastify.post(
    "/admin/attempts/:attemptId/misconduct",
    {
      preHandler: [
        fastify.authenticateAccount,
        // J4-I1B (ADR-015 §8): flipped from flat to scoped. The grant is
        // REMOVED from the Proctor preset (proctorAccess = admin_only), so
        // only Admin reaches the handler; the attempt resolver still validates
        // target existence, tenant, and parent chain.
        fastify.requireScopedCapability(
          Permission.AttemptMisconductMark,
          "attempt",
          "attemptId",
        ),
      ],
      schema: {
        params: AttemptIdParamsSchema,
        body: MisconductMarkWithOperationRequestSchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: AttemptCommandReceiptResponseSchema,
          400: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const parsed = AttemptIdParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        return reply.code(400).send(formatZodError(request.id, parsed.error));
      }
      const body = MisconductMarkWithOperationRequestSchema.safeParse(
        request.body ?? {},
      );
      if (!body.success) {
        return reply.code(400).send(formatZodError(request.id, body.error));
      }
      const ctx = ensureTargetOrg(getRequestContext(request));
      const { attemptId } = parsed.data;
      const { operationId, severity, notes } = body.data;
      // ADR-006: capture ONE operation `now` and thread it through the
      // orchestrator so receipt + projection + audit agree within this request.
      const now = fastify.now();

      // The orchestrator owns the transaction: pre-read replay/conflict,
      // attempt FOR UPDATE, receipt-first insert, projection update, fact
      // verification, audit, and the exact-23505 fresh-transaction recovery.
      const result = await misconductMarkWithOperationRaceRecovery(
        fastify.db,
        ctx,
        { attemptId, operationId, severity, notes, now },
        { audit: { request } },
      );

      return reply.send(AttemptCommandReceiptResponseSchema.parse(result));
    },
  );

  /**
   * POST /admin/attempts/:attemptId/force-submit — Admin force-submits an
   * in_progress or disrupted attempt, then grades it inside the SAME
   * transaction (no submitted-but-not-graded crash window). A `submitted` row
   * is a terminal no-op: `no_change` receipt with afterStatus === beforeStatus
   * (the command never mutates behind a "no_change" fact).
   *
   * The request carries an operationId (client-generated command identity)
   * and a REQUIRED canonical reason. The execution is a durable,
   * operationId-keyed command arbitrated by the shared
   * `attempt_command_receipts` table: the first execution atomically commits
   * receipt + mutation + audit; a replay of the same operationId + canonical
   * payload returns the STORED immutable result_payload (no re-submit, no
   * re-grade, no new audit); any drift (different payload / command / attempt)
   * is a 409 IDEMPOTENCY_CONFLICT; a NEW operationId against an
   * already-terminal attempt leaves a durable `no_change` receipt. The
   * response is the operation receipt, never a rebuilt Attempt projection.
   * Audit event: attempt.forceSubmit (metadata carries operationId + reason).
   */
  fastify.post(
    "/admin/attempts/:attemptId/force-submit",
    {
      preHandler: [
        fastify.authenticateAccount,
        // J4-I1B (ADR-015 §8): flipped from flat to scoped. The grant is
        // REMOVED from the Proctor preset (proctorAccess = admin_only); the
        // attempt resolver still validates target existence, tenant, and
        // parent chain.
        fastify.requireScopedCapability(
          Permission.AttemptForceSubmit,
          "attempt",
          "attemptId",
        ),
      ],
      // #1008: 403/404/409 denial correlation. Route-scoped, so the
      // command is a registration-time constant and the other admin routes
      // stay out of scope.
      onResponse: adminCommandDeniedOnResponse("force_submit"),
      schema: {
        params: AttemptIdParamsSchema,
        body: ForceSubmitWithOperationRequestSchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: AttemptCommandReceiptResponseSchema,
          400: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const parsed = AttemptIdParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        return reply.code(400).send(formatZodError(request.id, parsed.error));
      }
      const body = ForceSubmitWithOperationRequestSchema.safeParse(
        request.body ?? {},
      );
      if (!body.success) {
        return reply.code(400).send(formatZodError(request.id, body.error));
      }
      const ctx = ensureTargetOrg(getRequestContext(request));
      const { attemptId } = parsed.data;
      const { operationId, reason } = body.data;
      // ADR-006: capture ONE operation `now` and thread it through the
      // orchestrator so receipt + submit + grading + audit agree within this
      // request.
      const now = fastify.now();

      // The orchestrator owns the transaction: pre-read replay/conflict, EA
      // lock, receipt-first insert, submit+grade, fact verification, audit,
      // and the exact-23505 fresh-transaction recovery. The route never
      // re-reads the attempt after the orchestrator returns.
      const result = await forceSubmitWithOperationRaceRecovery(
        fastify.db,
        ctx,
        { attemptId, operationId, reason, now },
        { audit: { request } },
      );

      // #1008: the wrapper resolved successfully — the receipt
      // disposition below is the verified committed fact (primary, auto-retry,
      // exact-23505 recovery, or the no-transaction pre-read replay). Emitted
      // BEFORE the response schema parse so a wire failure cannot rewrite the
      // committed outcome.
      emitForceSubmitCommandCompleted(request, {
        attemptId,
        operationId: result.operationId,
        disposition: result.disposition,
      });

      return reply.send(AttemptCommandReceiptResponseSchema.parse(result));
    },
  );

  /**
   * POST /admin/attempts/:attemptId/time-grants — Admin grants operator time to
   * an in_progress/disrupted attempt. The adjustment ledger insert,
   * the attempt deadline update, and the compliance audit all commit inside ONE
   * transaction. The client supplies command identity (operationId), magnitude,
   * and reason; server-decided fields (actorId, source, policy, deadlines,
   * incidentId) are derived server-side and can not be set by the caller.
   * Idempotent: the same operationId + same payload returns the committed result
   * without a duplicate ledger row. Returns the operation fact (outcome +
   * adjustment + attempt), not just the attempt.
   */
  fastify.post(
    "/admin/attempts/:attemptId/time-grants",
    {
      preHandler: [
        fastify.authenticateAccount,
        // ADR-013 / ADR-010 §3.9: the grant runs in the target-Attempt scope.
        // `requireScopedCapability` is a strict superset of the flat
        // capability gate — it first checks the Admin preset, then resolves
        // the target Attempt's organization + parent chain and fail-closes
        // (404 missing / 403 cross-org / 503 resolver error). This matches
        // the route registry entry (scope: Attempt, resolver: "attempt").
        fastify.requireScopedCapability(
          Permission.AttemptTimeGrant,
          "attempt",
          "attemptId",
        ),
      ],
      // #1008: 403/404/409 denial correlation (route-scoped).
      onResponse: adminCommandDeniedOnResponse("time_grant"),
      schema: {
        params: AttemptIdParamsSchema,
        body: TimeGrantRequestSchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: TimeGrantResponseSchema,
          400: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const parsed = AttemptIdParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        return reply.code(400).send(formatZodError(request.id, parsed.error));
      }
      const body = TimeGrantRequestSchema.safeParse(request.body ?? {});
      if (!body.success) {
        return reply.code(400).send(formatZodError(request.id, body.error));
      }
      const ctx = ensureTargetOrg(getRequestContext(request));
      const { attemptId } = parsed.data;
      // Contract already trims reasonCode/reasonText, so the committed ledger
      // and the audit projection below share identical canonical values.
      const {
        operationId,
        addedSeconds,
        reasonCode,
        reasonText,
        interruptionId,
        incidentId,
      } = body.data;
      // One authoritative command timestamp threaded through the ledger insert,
      // the deadline update, and the audit so the three agree in this request.
      // It is reused unchanged across the 23505 recovery rerun (below) so the
      // original and recovered commands are byte-identical.
      const now = fastify.now();

      const result = await grantWithOperationRaceRecovery(
        fastify.db,
        ctx,
        {
          attemptId,
          operationId,
          addedSeconds,
          reasonCode,
          reasonText,
          interruptionId: interruptionId ?? null,
          incidentId: incidentId ?? null,
          actorId: ctx.actorId,
          now,
        },
        { audit: { request } },
      );

      // #1008: commit-authoritative final outcome, emitted only
      // after the full race-recovery wrapper resolved successfully and before
      // the response is built — the engine outcome below is the verified
      // committed fact (primary, or the post-23505 recovery rerun).
      emitTimeGrantCommandCompleted(request, {
        attemptId,
        operationId,
        outcome: result.outcome,
      });

      return reply.send(
        TimeGrantResponseSchema.parse({
          outcome: result.outcome,
          adjustment: result.adjustment
            ? {
                id: result.adjustment.id,
                operationId: result.adjustment.operationId,
                attemptId: result.adjustment.attemptId,
                source: result.adjustment.source,
                beforeDeadline: result.adjustment.beforeDeadline.toISOString(),
                afterDeadline: result.adjustment.afterDeadline.toISOString(),
                addedSeconds: result.adjustment.addedSeconds,
                reasonCode: result.adjustment.reasonCode,
                reasonText: result.adjustment.reasonText,
                interruptionId: result.adjustment.interruptionId,
                incidentId: result.adjustment.incidentId,
                createdAt: result.adjustment.createdAt.toISOString(),
              }
            : null,
          attempt: {
            id: result.attempt.id,
            status: result.attempt.status,
            deadlineAt: result.attempt.deadlineAt?.toISOString() ?? null,
          },
        }),
      );
    },
  );

  /**
   * GET /admin/attempts/:attemptId/timeline — returns the chronological audit
   * trail for one attempt, oldest-first: exactly the CURRENT audit rows whose
   * target is this attempt (submit, force-submit, misconduct, time grant,
   * grading, export). INVARIANT (auditPolicy): attempt.start / saveAnswer /
   * disrupted / restore / autoSubmit are deprecated + domain_history and never
   * produce current audit rows — an absent save entry here does NOT mean the
   * candidate never saved. Save/disruption evidence lives in client_events
   * telemetry (GET /admin/attempts/:attemptId/proctor-events, surfaced as the
   * attempt-detail telemetry timeline section), not in this endpoint.
   * Read-only query over audit_logs filtered by target. 404 if the attempt
   * does not exist in the caller's organization; Proctor actors additionally
   * need an active assignment to the attempt's Exam (J4-I1B,
   * proctorAccess = assignment_scoped).
   */
  fastify.get(
    "/admin/attempts/:attemptId/timeline",
    {
      preHandler: [
        fastify.authenticateAccount,
        // J4-I1B (ADR-015 §8): flipped from flat to scoped + Proctor
        // assignment enforcement.
        fastify.requireScopedCapability(
          Permission.AttemptTimelineView,
          "attempt",
          "attemptId",
          { proctorAccess: "assignment_scoped" },
        ),
      ],
      schema: {
        params: AttemptIdParamsSchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: AttemptTimelineResponseSchema,
          400: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const parsed = AttemptIdParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        return reply.code(400).send(formatZodError(request.id, parsed.error));
      }
      const ctx = ensureTargetOrg(getRequestContext(request));
      const { attemptId } = parsed.data;

      const attemptRepo = createAttemptRepo(fastify.db);
      const attempt = await attemptRepo.findById(ctx, attemptId);
      if (!attempt) {
        throw new NotFoundError("Attempt not found");
      }

      const auditLogRepo = createAuditLogRepo(fastify.db);
      const rows = await auditLogRepo.listByTarget(ctx, "attempt", attemptId);

      return reply.send({
        events: rows.map((row) => ({
          id: row.auditLog.id,
          organizationId: row.auditLog.organizationId,
          actorId: row.auditLog.actorId,
          actorName: row.actorName,
          action: row.auditLog.action,
          targetType: row.auditLog.targetType,
          targetId: row.auditLog.targetId,
          metadata: row.auditLog.metadata,
          ipAddress: row.auditLog.ipAddress,
          userAgent: row.auditLog.userAgent,
          createdAt: row.auditLog.createdAt.toISOString(),
        })),
      });
    },
  );

  /**
   * GET /admin/attempts/:attemptId/answer-save-receipt-summary — #866 minimal
   * read-only projection over `exam_answer_save_receipts`: count / MAX
   * clientSeq / last server savedAt. Deliberately WEAK evidence, and the UI
   * must present it as such (#866 reconciliation note): receipts are protocol
   * metadata of accepted saves only — they are NOT independent content
   * authenticity proof, an empty summary is NOT "never saved" (rejected or
   * lost saves leave no server record — #861's UNKNOWN domain), and a
   * clientSeq position is NOT a content-identity claim across attempts
   * (T09). Same permission boundary as the timeline (AttemptTimelineView,
   * Proctor assignment-scoped); no audit event (read-only investigation
   * aggregate, timeline precedent). 404 if the attempt does not exist in the
   * caller's organization — no cross-org oracle. Receipts cascade-delete
   * with their attempt, so a deleted attempt has no summary to read.
   */
  fastify.get(
    "/admin/attempts/:attemptId/answer-save-receipt-summary",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireScopedCapability(
          Permission.AttemptTimelineView,
          "attempt",
          "attemptId",
          { proctorAccess: "assignment_scoped" },
        ),
      ],
      schema: {
        params: AttemptIdParamsSchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: AnswerSaveReceiptSummarySchema,
          400: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const parsed = AttemptIdParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        return reply.code(400).send(formatZodError(request.id, parsed.error));
      }
      const ctx = ensureTargetOrg(getRequestContext(request));
      const { attemptId } = parsed.data;

      const attemptRepo = createAttemptRepo(fastify.db);
      const attempt = await attemptRepo.findById(ctx, attemptId);
      if (!attempt) {
        throw new NotFoundError("Attempt not found");
      }

      const summary = await attemptRepo.summarizeSaveReceipts(ctx, attemptId);
      return reply.send({
        receiptCount: summary.receiptCount,
        maxClientSeq: summary.maxClientSeq,
        lastSavedAt: summary.lastSavedAt
          ? summary.lastSavedAt.toISOString()
          : null,
      });
    },
  );

  /**
   * GET /admin/attempts/:attemptId/export — Export attempt details (answers +
   * question results) as JSON. Admin-only. Audit event: attempt.exported.
   * This is the RAW-evidence export: `candidateAnswer` carries the stored
   * value untouched, with integrity/projection companions for interpretation.
   * For CSV, see GET /admin/attempts/:attemptId/export/csv (split so each
   * response has a single, self-consistent OpenAPI content type).
   */
  fastify.get(
    "/admin/attempts/:attemptId/export",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireCapability(Permission.AttemptExport),
      ],
      schema: {
        params: AttemptIdParamsSchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: AttemptExportResponseSchema,
          400: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const parsed = AttemptIdParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        return reply.code(400).send(formatZodError(request.id, parsed.error));
      }
      const ctx = ensureTargetOrg(getRequestContext(request));
      const { attemptId } = parsed.data;

      const exportData = await buildAttemptExport(fastify, ctx, attemptId);

      await recordExportAudit(fastify, ctx, request, attemptId, "json");

      return reply.send(AttemptExportResponseSchema.parse(exportData));
    },
  );

  /**
   * GET /admin/attempts/:attemptId/export/csv — Export attempt details as a
   * UTF-8 (BOM) CSV file. Admin-only. The OpenAPI `text/csv` media type is
   * applied by the spec builder's post-transform hook (`fixCsvContentTypes` in
   * openapi/swagger.ts, which patches this path). Audit event: attempt.exported.
   *
   * The 考生答案 cell holds the CLASSIFIED semantic projection, and the
   * appended 考生答案模式 / 考生答案状态 columns carry the frozen slot mode
   * and the §7 integrity state; raw evidence for non-projectable states stays
   * in the JSON export route. Existing columns keep their positions.
   */
  fastify.get(
    "/admin/attempts/:attemptId/export/csv",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireCapability(Permission.AttemptExport),
      ],
      schema: {
        params: AttemptIdParamsSchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: z.string(),
          400: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const parsed = AttemptIdParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        return reply.code(400).send(formatZodError(request.id, parsed.error));
      }
      const ctx = ensureTargetOrg(getRequestContext(request));
      const { attemptId } = parsed.data;

      const exportData = await buildAttemptExport(fastify, ctx, attemptId);

      await recordExportAudit(fastify, ctx, request, attemptId, "csv");

      // i18n-copy-allow: data-format — CSV export header/value data contract
      const correctLabel = "是";
      // i18n-copy-allow: data-format — CSV export header/value data contract
      const incorrectLabel = "否";
      // The candidate answer cell is the CLASSIFIED projection: for
      // `unsupported_version` / `corrupt` the projection is null, so the cell
      // shows the not-applicable marker instead of the raw stored value — a
      // corrupt Rich string must never read as a normal answer (F-05). Raw
      // evidence stays available through the JSON export route.
      const csvAnswerCell = (q: AttemptExportQuestionResult): string =>
        q.candidateAnswerProjection ?? (q.candidateAnswer == null ? "" : "—");
      const csvHeaders = [
        // i18n-copy-allow: data-format — CSV export header/value data contract
        "题号",
        // i18n-copy-allow: data-format — CSV export header/value data contract
        "题型",
        // i18n-copy-allow: data-format — CSV export header/value data contract
        "题目内容",
        // i18n-copy-allow: data-format — CSV export header/value data contract
        "考生答案",
        // i18n-copy-allow: data-format — CSV export header/value data contract
        "标准答案",
        // i18n-copy-allow: data-format — CSV export header/value data contract
        "得分",
        // i18n-copy-allow: data-format — CSV export header/value data contract
        "满分",
        // i18n-copy-allow: data-format — CSV export header/value data contract
        "是否正确",
        // Appended after the frozen columns so positional consumers keep
        // their offsets: the frozen answer mode and the semantic integrity
        // of the stored value (seven §7 read states, canonical tokens).
        // i18n-copy-allow: data-format — CSV export header/value data contract
        "考生答案模式",
        // i18n-copy-allow: data-format — CSV export header/value data contract
        "考生答案状态",
      ];
      const csvRows = exportData.questionResults.map((q) => ({
        题号: q.order,
        题型: q.type,
        题目内容: q.content,
        考生答案: csvAnswerCell(q),
        标准答案: formatPlainExportValue(q.standardAnswer),
        得分: q.score ?? "—",
        满分: q.maxScore,
        是否正确:
          q.correct == null ? "—" : q.correct ? correctLabel : incorrectLabel,
        考生答案模式: q.candidateAnswerMode,
        考生答案状态: q.candidateAnswerIntegrity,
      }));
      const csv = "\uFEFF" + generateCSV(csvHeaders, csvRows);
      reply.header(
        "Content-Disposition",
        `attachment; filename="attempt-${attemptId}.csv"`,
      );
      return reply.type("text/csv; charset=utf-8").send(csv);
    },
  );
}

/**
 * Builds the attempt export payload (answers + per-question results) shared by
 * the JSON and CSV export routes. Throws NotFoundError if the attempt does not
 * exist in the caller's organization.
 *
 * Every candidate answer is classified through the shared persisted-answer
 * classifier using the FROZEN snapshot answerMode (rich-content-semantic-
 * contract §7/§14): `candidateAnswer` stays the raw stored evidence, and the
 * `candidateAnswerMode` / `candidateAnswerIntegrity` /
 * `candidateAnswerProjection` companions expose the slot context and the
 * derived — never authoritative — projection. Classification is read-only:
 * no value is normalized, canonicalized, or repaired here.
 */
async function buildAttemptExport(
  fastify: FastifyInstance,
  ctx: RequestContext,
  attemptId: string,
): Promise<AttemptExportData> {
  const attemptRepo = createAttemptRepo(fastify.db);
  const attempt = await attemptRepo.findById(ctx, attemptId);
  if (!attempt) {
    throw new NotFoundError("Attempt not found");
  }

  // Answer-source authority (EXSEM-007/008/009): a submitted/graded row's
  // frozen `submittedAnswers` is the exported answer truth; the mutable draft
  // `answers` column is only the intentional export source for pre-submit
  // attempts. Legacy rows predating the freeze column are marked by a NULL
  // `submissionReason` (domain types.ts) and fall back to draft answers — the
  // same narrow compatibility rule the grading read path applies. A submitted
  // row missing its frozen snapshot WITHOUT that marker is current corruption:
  // fail closed instead of silently trusting draft answers. No per-question
  // fallback exists when a non-null snapshot is merely incomplete.
  const answerMap = new Map<string, unknown>();
  if (attempt.submittedAnswers != null) {
    for (const a of attempt.submittedAnswers.answers) {
      answerMap.set(a.questionId, a.value);
    }
  } else if (attempt.submittedAt == null) {
    for (const a of attempt.answers) {
      answerMap.set(a.questionId, a.answer);
    }
  } else if (attempt.submissionReason == null) {
    for (const a of attempt.answers) {
      answerMap.set(a.questionId, a.answer);
    }
  } else {
    throw new Error(
      `Attempt ${attempt.id} was submitted (submissionReason=${attempt.submissionReason}) ` +
        "but has no frozen submittedAnswers; refusing to export draft answers " +
        "as submitted truth. Repair the row via the backfill protocol.",
    );
  }

  const questionResults: AttemptExportQuestionResult[] =
    attempt.questionSnapshot.map((q) => {
      const gResult = attempt.gradingResult?.find(
        (g) => g.questionId === q.originalQuestionId,
      );
      const candidateAnswer = answerMap.get(q.originalQuestionId) ?? null;
      // Classification context is the FROZEN snapshot answerMode — never the
      // live question bank — so an existing attempt is always interpreted by
      // the question version it was answered under.
      const answerView = resolveExportAnswerView({
        questionType: q.type,
        answerMode: q.answerMode,
        value: candidateAnswer,
      });
      return {
        order: q.order,
        type: q.type,
        content: q.content,
        candidateAnswer,
        candidateAnswerMode: answerView.mode,
        candidateAnswerIntegrity: answerView.integrity,
        candidateAnswerProjection: answerView.projection,
        standardAnswer: q.standardAnswer,
        score: gResult?.score ?? null,
        maxScore: gResult?.maxScore ?? q.score,
        correct: gResult?.correct ?? null,
      };
    });

  return {
    attemptId: attempt.id,
    examId: attempt.examId,
    attemptNo: attempt.attemptNo,
    status: attempt.status,
    ...(attempt.score == null ? {} : { score: attempt.score }),
    ...(attempt.passed == null ? {} : { passed: attempt.passed }),
    startedAt: attempt.startedAt?.toISOString(),
    submittedAt: attempt.submittedAt?.toISOString(),
    deadlineAt: attempt.deadlineAt?.toISOString(),
    createdAt: attempt.createdAt.toISOString(),
    questionResults,
  };
}

/** Records the synchronous sensitive-read attempt export evidence. */
async function recordExportAudit(
  fastify: FastifyInstance,
  ctx: RequestContext,
  request: FastifyRequest,
  attemptId: string,
  format: "json" | "csv",
): Promise<void> {
  await recordSensitiveReadAudit(fastify.db, request, ctx, {
    action: "attempt.exported",
    targetType: "attempt",
    targetId: attemptId,
    metadata: { format },
  });
}
