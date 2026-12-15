import {
  FastifyPluginAsync,
  type FastifyRequest,
  type FastifyReply,
} from "fastify";
import { z, ZodError } from "zod";
import { createCandidateDisplayProjector } from "../lib/candidateDisplay.js";
import {
  CreateExamRequestSchema,
  CreateExamRequestBaseSchema,
  UpdateExamRequestSchema,
  UpdateExamRequestBaseSchema,
  PaginationParamsSchema,
  EnrollCandidatesRequestSchema,
  ExamSchema,
  CandidateStatusResponseSchema,
  ExamAdmissionsResponseSchema,
  ErrorResponseSchema,
  normalizeInterruptionPolicyConfiguration,
  DeleteDisabledReasonCodeEnum,
  ExamStatusEnum,
  ScoreViewDisabledReasonCodeEnum,
} from "@exam/contracts";
import {
  createExamRepo,
  type ExamUpdateInput,
} from "@exam/db/repository/examRepo";
import { createExamAdmissionRepo } from "@exam/db/repository/examAdmissionRepo";
import { deriveAdmissionViews } from "@exam/exam-engine";
import { createGraderExamAssignmentRepo } from "@exam/db/repository/graderExamAssignmentRepo";
import { createExamProfileRepo } from "@exam/db/repository/examProfileRepo";
import { createQuestionRepo } from "@exam/db/repository/questionRepo";
import { createCourseRepo } from "@exam/db/repository/courseRepo";
import { createEnrollmentRepo } from "@exam/db/repository/enrollmentRepo";
import { createCandidateRepo } from "@exam/db/repository/candidateRepo";
import { createUserRepo } from "@exam/db/repository/userRepo";
import { createAttemptRepo } from "@exam/db/repository/attemptRepo";
import { executeInTransaction, hasPostgresErrorCode } from "@exam/db/types";
import type { Database } from "@exam/db/types";
import {
  archiveExam,
  closeExam,
  cancelExam,
  unpublishExam,
  extendExam,
  publishExam,
  publishResults,
  assertExamPolicyInputValid,
} from "@exam/exam-engine";
import { Permission } from "@exam/authz";
import type {
  RequestContext,
  Exam,
  ExamProfile,
  ExamProfilePolicyDefaults,
  ExamStatus,
  Question,
} from "@exam/domain";
import {
  applyExamProfileDefaults,
  InvalidStateTransitionError,
  ExamAlreadyPublishedError,
  ExamNotDraftError,
  ValidationError,
  ConflictError,
  ExamCloseNotAllowedError,
  ExamArchiveNotAllowedError,
  ExamUnpublishNotAllowedError,
  ExamExtendNotAllowedError,
  ExamUpdateNotAllowedError,
  ExamCancelNotAllowedError,
  ExamPublishResultsNotAllowedError,
} from "@exam/domain";
import { ensureTargetOrg, getRequestContext } from "./helpers.js";
import {
  resolveAdminResultsAccess,
  type AdminResultsAccess,
} from "./resultsAccessPolicy.js";
import { resolveTeacherCourseScope } from "./teacherScope.js";
import { reconcileExamForMutation } from "./reconciliation.js";
import {
  executeAdminExamTransition,
  type TransitionResult,
} from "./examTransitionExecutor.js";
import {
  recordAtomicHttpAudit,
  recordBestEffortAudit,
} from "../audit/auditWriter.js";
import { createExamRepoAdapter } from "../adapters/repoAdapters.js";
import { getResolvedProductConfiguration } from "../product/compositionRoot.js";
import {
  buildErrorResponse,
  buildValidationErrorResponse,
} from "../lib/errorResponse.js";
import { buildCandidateStatusItems } from "../lib/proctorService.js";
import { getRuntimeConfig } from "../config/runtimeConfig.js";
import { resolveResultPublishedRecipients } from "../notifications/recipientResolver.js";
import {
  dispatchResultPublishedFanOut,
  dispatchExamAssigned,
} from "../notifications/notificationService.js";

/** Convert an Exam domain entity to the API response shape with ISO date strings. */
function toExamResponse(exam: Exam) {
  return {
    id: exam.id,
    organizationId: exam.organizationId,
    title: exam.title,
    description: exam.description,
    courseId: exam.courseId,
    status: exam.status,
    timingMode: exam.timingMode,
    durationMinutes: exam.durationMinutes,
    openAt: exam.openAt.toISOString(),
    closeAt: exam.closeAt?.toISOString() ?? null,
    passingScore: exam.passingScore,
    totalScore: exam.totalScore,
    questionSelectionMode: exam.questionSelectionMode,
    questionIds: exam.questionIds,
    controlFlags: exam.controlFlags,
    retakePolicy: exam.retakePolicy,
    scoreStrategy: exam.scoreStrategy,
    maxAttempts: exam.maxAttempts,
    latestStartOffsetMinutes: exam.latestStartOffsetMinutes,
    minSubmitAfterStartMinutes: exam.minSubmitAfterStartMinutes,
    resultPublicationMode: exam.resultPublicationMode,
    resultsPublishedAt: exam.resultsPublishedAt
      ? exam.resultsPublishedAt.toISOString()
      : null,
    // ADR-013 §3: interruption time-compensation policy. The DB column is
    // NOT NULL with a `strict` default; caps are nullable.
    interruptionTimePolicy: exam.interruptionTimePolicy ?? "strict",
    interruptionGracePerIncidentSeconds:
      exam.interruptionGracePerIncidentSeconds ?? null,
    interruptionGracePerAttemptSeconds:
      exam.interruptionGracePerAttemptSeconds ?? null,
    createdAt: exam.createdAt.toISOString(),
    updatedAt: exam.updatedAt.toISOString(),
  };
}

/**
 * Fetch all participants enrolled in a given exam.
 * Resolves candidate and user details for display names and custom fields.
 * Optionally accepts pre-fetched enrollments to avoid duplicate DB queries.
 */
async function getExamParticipants(
  db: Database,
  ctx: RequestContext,
  examId: string,
  preFetchedEnrollments?: Awaited<
    ReturnType<ReturnType<typeof createEnrollmentRepo>["list"]>
  >,
) {
  const allEnrollments =
    preFetchedEnrollments ?? (await createEnrollmentRepo(db).list(ctx));
  const enrollments = allEnrollments.filter(
    (enrollment) => enrollment.examId === examId,
  );
  const candidateRepo = createCandidateRepo(db);
  const userRepo = createUserRepo(db);
  const candidateIds = [...new Set(enrollments.map((e) => e.candidateId))];
  const candidateMap = new Map(
    (
      await Promise.all(
        candidateIds.map(async (cid) => {
          const c = await candidateRepo.findById(ctx, cid);
          return c ? [cid, c] : null;
        }),
      )
    ).filter(Boolean) as [
      string,
      NonNullable<Awaited<ReturnType<typeof candidateRepo.findById>>>,
    ][],
  );
  const userIds = [
    ...new Set(
      [...candidateMap.values()]
        .map((c) => c.userId)
        .filter((id): id is string => id !== null),
    ),
  ];
  const userMap = new Map(
    (
      await Promise.all(
        userIds.map(async (uid) => {
          const u = await userRepo.findById(ctx, uid);
          return u ? [uid, u] : null;
        }),
      )
    ).filter(Boolean) as [
      string,
      NonNullable<Awaited<ReturnType<typeof userRepo.findById>>>,
    ][],
  );
  const candidateDisplay = createCandidateDisplayProjector(db, ctx);
  return Promise.all(
    enrollments.map(async (enrollment) => {
      const candidate = candidateMap.get(enrollment.candidateId);
      const user =
        candidate && candidate.userId !== null
          ? userMap.get(candidate.userId)
          : null;
      return {
        candidateId: enrollment.candidateId,
        name: await candidateDisplay.nameFor(
          examId,
          enrollment.candidateId,
          user?.name,
          candidate?.source ?? "roster",
        ),
        fields: candidate?.fields ?? {},
        status: enrollment.status,
        score: enrollment.finalScore ?? null,
        passed: enrollment.finalPassed ?? null,
      };
    }),
  );
}

/**
 * Maps the shared results-access verdict to the exam-list wire metadata.
 * The verdict itself comes only from {@link resolveAdminResultsAccess} — the
 * same authority GET /exams/:id/scores uses — so the list never advertises
 * an action the scores route would reject. This function only chooses the
 * list's legacy compatibility copy and machine code.
 */
function getScoreViewMeta(access: AdminResultsAccess) {
  switch (access.verdict) {
    case "EXAM_CANCELED":
      return {
        canViewScores: false,
        // D0.8 additive bridge: the legacy text is non-authoritative
        // compatibility copy; the machine condition lives in the *Code field.
        // i18n-copy-allow: wire-compat — legacy natural-language status reason on the wire; machine code/reason fields are the contract
        scoreViewDisabledReason: "已取消的考试不提供成绩",
        scoreViewDisabledReasonCode: "EXAM_CANCELED",
      } as const;
    case "UNRESOLVED_ATTEMPTS_EXIST":
      return {
        canViewScores: false,
        // i18n-copy-allow: wire-compat — legacy natural-language status reason on the wire; machine code/reason fields are the contract
        scoreViewDisabledReason: "仍有未完成的作答，暂不能查看成绩",
        scoreViewDisabledReasonCode: "UNRESOLVED_ATTEMPTS_EXIST",
      } as const;
    case "EXAM_NOT_FINISHED":
      return {
        canViewScores: false,
        // i18n-copy-allow: wire-compat — legacy natural-language status reason on the wire; machine code/reason fields are the contract
        scoreViewDisabledReason: "考试尚未结束，暂不能查看成绩",
        scoreViewDisabledReasonCode: "EXAM_NOT_FINISHED",
      } as const;
    case "NO_GRADED_ATTEMPTS":
      return {
        canViewScores: false,
        // i18n-copy-allow: wire-compat — legacy natural-language status reason on the wire; machine code/reason fields are the contract
        scoreViewDisabledReason: "暂无成绩数据",
        scoreViewDisabledReasonCode: "NO_GRADED_ATTEMPTS",
      } as const;
    case "allowed":
      return {
        canViewScores: true,
        scoreViewDisabledReason: null,
        scoreViewDisabledReasonCode: null,
      } as const;
  }
}

/** Determine whether an exam can be deleted. Only draft exams are deletable. */
function getDeleteMeta(exam: Exam) {
  if (exam.status === "draft") {
    return {
      canDelete: true,
      deleteDisabledReason: null,
      deleteDisabledReasonCode: null,
    } as const;
  }

  return {
    canDelete: false,
    // i18n-copy-allow: wire-compat — legacy natural-language status reason on the wire; machine code/reason fields are the contract
    deleteDisabledReason: "仅草稿状态的考试允许删除",
    deleteDisabledReasonCode: "EXAM_NOT_DRAFT",
  } as const;
}

/** Zod schema for route params containing a UUID `id`. */
const idParamsSchema = z.object({ id: z.string().uuid() });

/**
 * Legacy compatibility: if a client omits `resultPublicationMode` but
 * sends the legacy `controlFlags.showResultImmediately` flag, derive the mode
 * from the legacy flag. `true` → 'immediate', `false` → 'manual'. Once the
 * caller explicitly sets `resultPublicationMode`, it wins and the legacy flag
 * is ignored for visibility (the flag is still stored verbatim in controlFlags
 * so older clients reading it back are unaffected). Returns the resolved mode
 * so the caller can pass it through to repo.create/update.
 */
function resolveResultPublicationMode(
  rawBody: unknown,
  parsedMode: "immediate" | "after_grading" | "manual",
): "immediate" | "after_grading" | "manual" {
  if (typeof rawBody !== "object" || rawBody === null) return parsedMode;
  const body = rawBody as Record<string, unknown>;
  // If the caller explicitly set resultPublicationMode, honor it verbatim.
  if (body.resultPublicationMode !== undefined) return parsedMode;
  const flags = body.controlFlags;
  if (typeof flags !== "object" || flags === null) return parsedMode;
  const legacy = (flags as Record<string, unknown>).showResultImmediately;
  if (legacy === false) return "manual";
  if (legacy === true) return "immediate";
  return parsedMode;
}

/**
 * The profile-owned policy fields (`ExamProfilePolicyDefaults`).
 * Used for presence-based profile-default injection during exam creation
 * (design §20 Option A).
 */
const PROFILE_POLICY_FIELDS = [
  "timingMode",
  "durationMinutes",
  "latestStartOffsetMinutes",
  "minSubmitAfterStartMinutes",
  "retakePolicy",
  "maxAttempts",
  "scoreStrategy",
  "resultPublicationMode",
  "interruptionTimePolicy",
  "interruptionGracePerIncidentSeconds",
  "interruptionGracePerAttemptSeconds",
] as const;

/** Zod schema for route params containing a UUID `examId`. */
const examIdParamsSchema = z.object({ examId: z.string().uuid() });

/** Zod schema for route params containing both `examId` and `enrollmentId` UUIDs. */
const enrollmentIdParamsSchema = z.object({
  examId: z.string().uuid(),
  enrollmentId: z.string().uuid(),
});

/** OpenAPI security scheme: HTTP-only cookie authentication. */
const cookieAuth = [{ cookieAuth: [] }] as const;

/** Zod schema for a single exam list item, extending ExamSchema with participant count, graded attempt count, and UI action metadata. */
const examListItemSchema = ExamSchema.extend({
  participantCount: z.number().int().nonnegative(),
  gradedAttemptCount: z.number().int().nonnegative(),
  canViewScores: z.boolean(),
  scoreViewDisabledReason: z
    .string()
    .nullable()
    .describe(
      "Legacy natural-language compatibility text explaining why scores are unavailable. Non-authoritative; machine semantics migrate additively to a machine code field (message contract D0.8).",
    ),
  scoreViewDisabledReasonCode:
    ScoreViewDisabledReasonCodeEnum.nullable().describe(
      "Machine code identifying why scores are unavailable (message contract D0.8); null when viewable. Additive sibling of the legacy text field.",
    ),
  canDelete: z.boolean(),
  deleteDisabledReason: z
    .string()
    .nullable()
    .describe(
      "Legacy natural-language compatibility text explaining why the exam cannot be deleted. Non-authoritative; machine semantics migrate additively to a machine code field (message contract D0.8).",
    ),
  deleteDisabledReasonCode: DeleteDisabledReasonCodeEnum.nullable().describe(
    "Machine code identifying why deletion is blocked (message contract D0.8); null when deletable. Additive sibling of the legacy text field.",
  ),
});

/** Zod schema for the paginated exam list response. */
const examListResponseSchema = z.object({
  items: z.array(examListItemSchema),
  total: z.number().int().nonnegative(),
  page: z.number().int().positive(),
  pageSize: z.number().int().positive(),
  totalPages: z.number().int().nonnegative(),
});

/**
 * Exam list query: the shared pagination defaults plus the OPTIONAL
 * comma-separated `statuses` OR-filter (#785).
 * Contract (docs/design/admin-list-pagination-bdd.md §1.7): absent or empty
 * → no status filter (legacy clients unchanged); duplicate tokens collapse;
 * any non-enum token is a 400, never a silent full scan.
 */
const ExamListQuerySchema = PaginationParamsSchema.extend({
  statuses: z.string().max(300).optional(),
});

/**
 * Parses the raw `statuses` query value into deduped `ExamStatus` tokens.
 * Returns `{ statuses }` (absent = no filter) or `{ error }` for invalid
 * tokens so the route can emit the standard 400 VALIDATION_ERROR shape.
 */
function parseExamStatusFilter(
  raw: string | undefined,
): { statuses?: ExamStatus[] } | { error: ZodError } {
  if (raw === undefined) return {};
  const tokens = [
    ...new Set(
      raw
        .split(",")
        .map((token) => token.trim())
        .filter((token) => token.length > 0),
    ),
  ];
  if (tokens.length === 0) return {};
  const parsed = z.array(ExamStatusEnum).safeParse(tokens);
  if (!parsed.success) return { error: parsed.error };
  return { statuses: parsed.data };
}

/** Zod schema for a single exam participant entry with candidate info, status, and score. */
const examParticipantSchema = z.object({
  candidateId: z.string().uuid(),
  name: z.string(),
  fields: z.record(z.unknown()),
  status: z.enum(["assigned", "started", "completed", "blocked"]),
  score: z.number().nullable(),
  passed: z.boolean().nullable(),
});

/** Zod schema for the exam detail response, extending ExamSchema with aggregated stats and participant list. */
const examDetailResponseSchema = ExamSchema.extend({
  stats: z.object({
    participantCount: z.number().int().nonnegative(),
    completedCount: z.number().int().nonnegative(),
    passedCount: z.number().int().nonnegative(),
  }),
  participants: z.array(examParticipantSchema),
});

/** Zod schema for a single enrollment item with candidate display name and attempt/score details. */
const enrollmentItemSchema = z.object({
  id: z.string().uuid(),
  examId: z.string().uuid(),
  candidateId: z.string().uuid(),
  candidateDisplayName: z.string(),
  status: z.enum(["assigned", "started", "completed", "blocked"]),
  attemptCount: z.number().int().nonnegative(),
  finalScore: z.number().nullable(),
  finalPassed: z.boolean().nullable(),
});

/** Zod schema for a single enrollment list item, extending enrollmentItemSchema with optional candidate identity string. */
const enrollmentListItemSchema = enrollmentItemSchema.extend({
  candidateIdentity: z.string().optional(),
});

/** Reason a candidate ID was skipped during batch enrollment. */
const enrollmentSkipReasonEnum = z.enum(["DUPLICATE", "NOT_FOUND"]);

/** Zod schema for the enrollment batch-add response, reporting counts of added/skipped enrollments. */
const enrollmentAddResponseSchema = z.object({
  added: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  enrollments: z.array(enrollmentItemSchema),
  // Per-skip reporting so the admin can see WHICH candidate IDs were skipped
  // and why (DUPLICATE = already enrolled; NOT_FOUND = candidate does not
  // exist). Backward-compatible addition; added/skipped/enrollments unchanged.
  skippedCandidates: z.array(
    z.object({
      candidateId: z.string().uuid(),
      reason: enrollmentSkipReasonEnum,
    }),
  ),
});

/** Fastify plugin that registers all exam CRUD, state-transition, and enrollment routes. */
const examRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get(
    "/exams",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireCapability(Permission.ExamView),
      ],
      schema: {
        querystring: ExamListQuerySchema,
        security: cookieAuth,
        "x-role": ["Admin", "Teacher"],
        response: {
          200: examListResponseSchema,
        },
      },
    },
    /** List exams with pagination and an optional server-side status filter. Each item includes participant count, graded attempt count, and UI action metadata. Teacher actors see only exams under assigned courses (SQL-side, before pagination). */
    async (request: any, reply: any) => {
      const ctx = ensureTargetOrg(getRequestContext(request));
      const { page, pageSize, statuses } = ExamListQuerySchema.parse(
        request.query,
      );
      const statusFilter = parseExamStatusFilter(statuses);
      if ("error" in statusFilter) {
        return reply
          .code(400)
          .send(buildValidationErrorResponse(request.id, statusFilter.error));
      }
      const repo = createExamRepo(fastify.db);
      // Issue #286 LIST scope: Admin → org-wide; Teacher → exams under the
      // active assigned course set, filtered in SQL before pagination/count.
      // The status OR-filter composes into the SAME where clause (#785).
      const scope = await resolveTeacherCourseScope(fastify.db, ctx);
      const { items, total } = await repo.listFiltered(
        ctx,
        {
          ...(statusFilter.statuses ? { statuses: statusFilter.statuses } : {}),
          ...(scope ? { courseIds: scope } : {}),
        },
        { page, pageSize },
      );
      const attemptRepo = createAttemptRepo(fastify.db);
      const allEnrollments = await createEnrollmentRepo(fastify.db).list(ctx);
      const now = fastify.now();

      return {
        items: await Promise.all(
          items.map(async (e) => {
            const exam = e as Exam;
            const participants = await getExamParticipants(
              fastify.db,
              ctx,
              exam.id,
              allEnrollments,
            );
            // One query supplies both policy inputs: the list must not add a
            // second per-exam round trip just to tell the truth about
            // canViewScores (ADR-005 close & export policy).
            const { gradedCount, unresolvedCount } =
              await attemptRepo.countResultsAvailabilityByExam(ctx, exam.id);
            return {
              ...toExamResponse(exam),
              participantCount: participants.length,
              gradedAttemptCount: gradedCount,
              ...getScoreViewMeta(
                resolveAdminResultsAccess(
                  exam,
                  now,
                  unresolvedCount,
                  gradedCount,
                ),
              ),
              ...getDeleteMeta(exam),
            };
          }),
        ),
        total,
        page,
        pageSize,
        totalPages: Math.ceil(total / pageSize),
      };
    },
  );

  fastify.get(
    "/exams/:id",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireScopedCapability(Permission.ExamView, "exam", "id", {
          teacherAccess: "course_assignment_scoped",
        }),
      ],
      schema: {
        params: idParamsSchema,
        security: cookieAuth,
        "x-role": ["Admin", "Teacher"],
        response: {
          200: examDetailResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    /** Get exam detail by ID, including aggregated stats and participant list. Returns 404 if not found. */
    async (request: FastifyRequest, reply: FastifyReply) => {
      const ctx = ensureTargetOrg(getRequestContext(request));
      const { id } = request.params as { id: string };
      const repo = createExamRepo(fastify.db);
      const exam = (await repo.findById(ctx, id)) as Exam | null;
      if (!exam) {
        return reply
          .code(404)
          .send(buildErrorResponse(request.id, "RESOURCE_NOT_FOUND"));
      }
      const participants = await getExamParticipants(fastify.db, ctx, exam.id);
      return {
        ...toExamResponse(exam),
        stats: {
          participantCount: participants.length,
          completedCount: participants.filter(
            (participant) => participant.status === "completed",
          ).length,
          passedCount: participants.filter(
            (participant) => participant.passed === true,
          ).length,
        },
        participants,
      };
    },
  );

  fastify.post(
    "/exams",
    {
      preHandler: [
        fastify.authenticateAccount,
        // Create-style route: the parent course id arrives in the BODY, so
        // the resolver + teacher gate validate the target course before the
        // handler runs (issue #286 §3G).
        fastify.requireScopedCapability(
          Permission.ExamCreate,
          "course",
          "courseId",
          {
            teacherAccess: "course_assignment_scoped",
            resourceIdSource: "body",
          },
        ),
      ],
      schema: {
        // Raw defaults-free shape (design §20 Option A): the fastify zod
        // validator writes its parsed output back into `request.body`, so a
        // defaults-applying schema would inject code defaults into the body
        // and defeat the profile presence detection. The handler re-parses
        // with the canonical full schema (defaults + refine).
        body: CreateExamRequestBaseSchema,
        security: cookieAuth,
        "x-role": ["Admin", "Teacher"],
        response: {
          201: ExamSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    /** Create a new exam in draft status. Validates courseId and question ownership. Returns 400 on validation error. */
    async (request: FastifyRequest, reply: FastifyReply) => {
      const ctx = ensureTargetOrg(getRequestContext(request));
      const parsed = CreateExamRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply
          .code(400)
          .send(buildValidationErrorResponse(request.id, parsed.error));
      }
      let data = parsed.data;
      const repo = createExamRepo(fastify.db);
      const course = await createCourseRepo(fastify.db).findById(
        ctx,
        data.courseId,
      );
      const questionRepo = createQuestionRepo(fastify.db);
      if (!course) {
        return reply.code(400).send(
          buildErrorResponse(request.id, "VALIDATION_ERROR", {
            fields: [
              {
                field: "courseId",
                code: "RESOURCE_NOT_FOUND",
                // Machine params per message contract D0.4/D0.7: which
                // referenced entity is missing is structural, so the Web
                // can localize without reading compatibility prose.
                params: { resource: "course" },
                // i18n-copy-allow: wire-compat — non-authoritative field compatibility message on the wire; field code+params are the contract
                message: "课程不存在",
              },
            ],
          }),
        );
      }
      const questionChecks = await Promise.all(
        data.questionIds.map((id) => questionRepo.findById(ctx, id)),
      );
      // EXSEM-004/OBS-03: distinguish a missing referenced question (deleted,
      // or cross-org and therefore invisible to the org-scoped lookup) from
      // an existing question that belongs to another course.
      if (questionChecks.some((q) => q == null)) {
        return reply.code(400).send(
          buildErrorResponse(request.id, "VALIDATION_ERROR", {
            fields: [
              {
                field: "questionIds",
                code: "RESOURCE_NOT_FOUND",
                // Machine params per message contract D0.4/D0.7 (same shape
                // as the course/examProfile references above).
                params: { resource: "question" },
                // i18n-copy-allow: wire-compat — non-authoritative field compatibility message on the wire; field code+params are the contract
                message: "题目不存在",
              },
            ],
          }),
        );
      }
      if (questionChecks.some((q) => q?.courseId !== data.courseId)) {
        return reply.code(400).send(
          buildErrorResponse(request.id, "VALIDATION_ERROR", {
            fields: [
              {
                field: "questionIds",
                code: "QUESTION_COURSE_MISMATCH",
                // i18n-copy-allow: wire-compat — non-authoritative field compatibility message on the wire; field code+params are the contract
                message: "题目不属于所选课程",
              },
            ],
          }),
        );
      }

      // Optional exam policy profile (authoring template). When
      // selected, the profile's typed defaults are COPY-ON-APPLY'd into the
      // concrete Exam columns below — the created Exam never depends on the
      // profile at runtime (design §3/§4). Resolution precedence (design
      // §18): explicit request value > profile value > existing code default,
      // preserving explicit `null`.
      //
      // ONE resolution path (design §20 Option A): the fastify body schema is
      // the raw defaults-free shape, so `request.body` carries TRUE caller
      // presence — a Zod-inserted code default can never defeat a profile
      // default. The resolver overlays explicitly-supplied values, then the
      // merged raw input is re-parsed with the canonical schema, which
      // applies existing code defaults to anything still omitted.
      const rawBody = request.body as Record<string, unknown>;
      let profile: ExamProfile | null = null;
      let resolvedDefaults: ExamProfilePolicyDefaults | null = null;
      if (data.profileId) {
        profile = (await createExamProfileRepo(fastify.db).findById(
          ctx,
          data.profileId,
        )) as ExamProfile | null;
        if (!profile) {
          // Unknown or foreign-org profile id resolves identically — no
          // cross-org existence leak (design §37).
          return reply.code(400).send(
            buildErrorResponse(request.id, "VALIDATION_ERROR", {
              fields: [
                {
                  field: "profileId",
                  code: "RESOURCE_NOT_FOUND",
                  params: { resource: "examProfile" },
                  // i18n-copy-allow: wire-compat — non-authoritative field compatibility message on the wire; field code+params are the contract
                  message: "考试策略模板不存在",
                },
              ],
            }),
          );
        }
        const explicitOverrides: Partial<ExamProfilePolicyDefaults> = {};
        if (rawBody.timingMode !== undefined) {
          explicitOverrides.timingMode =
            data.timingMode as ExamProfilePolicyDefaults["timingMode"];
        }
        if (rawBody.durationMinutes !== undefined) {
          explicitOverrides.durationMinutes = data.durationMinutes as
            | number
            | null;
        }
        if (rawBody.latestStartOffsetMinutes !== undefined) {
          explicitOverrides.latestStartOffsetMinutes =
            data.latestStartOffsetMinutes as number | null;
        }
        if (rawBody.minSubmitAfterStartMinutes !== undefined) {
          explicitOverrides.minSubmitAfterStartMinutes =
            data.minSubmitAfterStartMinutes as number | null;
        }
        if (rawBody.retakePolicy !== undefined) {
          explicitOverrides.retakePolicy = data.retakePolicy;
        }
        if (rawBody.maxAttempts !== undefined) {
          explicitOverrides.maxAttempts = data.maxAttempts;
        }
        if (rawBody.scoreStrategy !== undefined) {
          explicitOverrides.scoreStrategy = data.scoreStrategy;
        }
        if (rawBody.resultPublicationMode !== undefined) {
          explicitOverrides.resultPublicationMode =
            data.resultPublicationMode as ExamProfilePolicyDefaults["resultPublicationMode"];
        }
        if (rawBody.interruptionTimePolicy !== undefined) {
          explicitOverrides.interruptionTimePolicy =
            data.interruptionTimePolicy as ExamProfilePolicyDefaults["interruptionTimePolicy"];
        }
        if (rawBody.interruptionGracePerIncidentSeconds !== undefined) {
          explicitOverrides.interruptionGracePerIncidentSeconds =
            data.interruptionGracePerIncidentSeconds as number | null;
        }
        if (rawBody.interruptionGracePerAttemptSeconds !== undefined) {
          explicitOverrides.interruptionGracePerAttemptSeconds =
            data.interruptionGracePerAttemptSeconds as number | null;
        }
        resolvedDefaults = applyExamProfileDefaults(profile, explicitOverrides);

        // Inject the profile-resolved value for every profile-owned field the
        // caller omitted (`undefined` = omitted; `null` = explicit semantic
        // value and wins), then run the canonical full parse so code defaults
        // apply to anything still omitted.
        const merged: Record<string, unknown> = { ...rawBody };
        for (const field of PROFILE_POLICY_FIELDS) {
          if (merged[field] === undefined) {
            merged[field] = resolvedDefaults[field];
          }
        }
        const reparsed = CreateExamRequestSchema.safeParse(merged);
        if (!reparsed.success) {
          return reply
            .code(400)
            .send(buildValidationErrorResponse(request.id, reparsed.error));
        }
        data = reparsed.data;
      }

      // Canonical guard (design §20):
      // after the canonical parse a timed_window exam always carries
      // `durationMinutes` (profile-supplied or caller-sent; the schema refine
      // rejects the no-profile omission). deadline/untimed legitimately
      // normalize the omission to the semantic null below.

      // ADR-013 §3: resolve the interruption policy from the (optional)
      // authoring input. `data` already carries the merged authoring values
      // (explicit request > profile default > code default; explicit null
      // preserved), so the master-form normalization applies. It enforces the
      // cross-field rules (strict/operator_incident ⇒ null caps; bounded_grace
      // ⇒ both caps present, positive, perIncident ≤ perAttempt) and fails
      // closed.
      let interruptionPolicy: ReturnType<
        typeof normalizeInterruptionPolicyConfiguration
      >;
      try {
        interruptionPolicy = normalizeInterruptionPolicyConfiguration({
          policy: data.interruptionTimePolicy,
          perIncidentCapSeconds: data.interruptionGracePerIncidentSeconds,
          perAttemptAggregateCapSeconds:
            data.interruptionGracePerAttemptSeconds,
        });
      } catch (err) {
        // Normalize the normalizer's ZodError into the route's
        // VALIDATION_ERROR contract (details.fields), matching the update
        // path. The normalizer validates with internal names, so map each
        // issue back to its API field so the response never leaks
        // perIncidentCapSeconds.
        const issues =
          err instanceof ZodError
            ? err.issues
            : [
                {
                  code: "custom" as const,
                  path: [] as (string | number)[],
                  message: "Invalid interruption policy configuration",
                },
              ];
        const apiFieldByNormalizerKey: Record<string, string> = {
          policy: "interruptionTimePolicy",
          perIncidentCapSeconds: "interruptionGracePerIncidentSeconds",
          perAttemptAggregateCapSeconds: "interruptionGracePerAttemptSeconds",
        };
        throw new ValidationError("Invalid interruption policy configuration", {
          fields: issues.map((issue) => ({
            field:
              apiFieldByNormalizerKey[String(issue.path[0] ?? "")] ??
              "interruptionTimePolicy",
            code: "INVALID_INTERRUPTION_POLICY",
            message: issue.message,
          })),
        });
      }
      // Legacy compatibility: if a client omits `resultPublicationMode`
      // but sends the legacy `controlFlags.showResultImmediately` flag, derive
      // the mode from the legacy flag. `data.resultPublicationMode` already
      // carries the profile default when the caller omitted the mode;
      // an explicitly sent legacy flag is explicit request input and wins over
      // the profile default.
      const resolvedResultPublicationMode = resolveResultPublicationMode(
        request.body,
        data.resultPublicationMode ?? "immediate",
      );

      // Canonical cross-field policy validation on create (design §21).
      // Runs on the exact merged policy that will be persisted (profile
      // defaults already materialized), so authoring rejects invalid
      // combinations early. Publish revalidates the whole policy again as the
      // freeze/acceptance gate. Ownership is unchanged — the M1 validator is
      // the ONE canonical semantic owner; profiles never get their own
      // validator (design §43).
      assertExamPolicyInputValid({
        timingMode: data.timingMode,
        durationMinutes: data.durationMinutes ?? null,
        openAt: new Date(data.openAt),
        closeAt:
          data.closeAt !== undefined && data.closeAt !== null
            ? new Date(data.closeAt)
            : null,
        latestStartOffsetMinutes: data.latestStartOffsetMinutes ?? null,
        minSubmitAfterStartMinutes: data.minSubmitAfterStartMinutes ?? null,
        questionSelectionMode: data.questionSelectionMode,
        questionIds: data.questionIds,
        retakePolicy: data.retakePolicy,
        maxAttempts: data.maxAttempts,
        scoreStrategy: data.scoreStrategy,
        passingScore: data.passingScore,
        totalScore: data.totalScore,
        resultPublicationMode: resolvedResultPublicationMode,
        interruptionTimePolicy: interruptionPolicy.policy,
        interruptionGracePerIncidentSeconds:
          interruptionPolicy.perIncidentCapSeconds,
        interruptionGracePerAttemptSeconds:
          interruptionPolicy.perAttemptAggregateCapSeconds,
        controlFlags: data.controlFlags,
      });

      const exam = await createExamRepo(fastify.db).create(ctx, {
        title: data.title,
        description: data.description,
        courseId: data.courseId,
        status: "draft",
        timingMode: data.timingMode,
        durationMinutes: data.durationMinutes ?? null,
        openAt: new Date(data.openAt),
        closeAt:
          data.closeAt !== undefined && data.closeAt !== null
            ? new Date(data.closeAt)
            : null,
        passingScore: data.passingScore,
        totalScore: data.totalScore,
        questionSelectionMode: data.questionSelectionMode,
        questionIds: data.questionIds,
        questionSnapshot: [],
        controlFlags: data.controlFlags,
        retakePolicy: data.retakePolicy,
        scoreStrategy: data.scoreStrategy,
        maxAttempts: data.maxAttempts,
        latestStartOffsetMinutes: data.latestStartOffsetMinutes ?? null,
        minSubmitAfterStartMinutes: data.minSubmitAfterStartMinutes ?? null,
        resultPublicationMode: resolvedResultPublicationMode,
        interruptionTimePolicy: interruptionPolicy.policy,
        interruptionGracePerIncidentSeconds:
          interruptionPolicy.perIncidentCapSeconds,
        interruptionGracePerAttemptSeconds:
          interruptionPolicy.perAttemptAggregateCapSeconds,
      });
      recordBestEffortAudit(fastify, request, ctx, {
        action: "exam.create",
        targetType: "exam",
        targetId: exam.id,
        // Provenance ONLY (design §15): the profile is not runtime authority;
        // the Exam row already contains the applied concrete values.
        ...(profile
          ? {
              metadata: {
                sourceProfileId: profile.id,
                sourceProfileName: profile.name,
              },
            }
          : {}),
      });

      return reply.code(201).send(toExamResponse(exam as Exam));
    },
  );

  fastify.patch(
    "/exams/:id",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireScopedCapability(Permission.ExamUpdate, "exam", "id", {
          teacherAccess: "course_assignment_scoped",
        }),
      ],
      schema: {
        params: idParamsSchema,
        body: UpdateExamRequestBaseSchema,
        security: cookieAuth,
        "x-role": ["Admin", "Teacher"],
        response: {
          200: ExamSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    /**
     * Update an existing exam by ID. ADR-005 §3.7 + construction hard
     * rule: draft = full edit; published = schedule fields only (openAt/closeAt);
     * other states rejected. Lock -> reconcile -> guard -> mutate in ONE tx so a
     * stale persisted status cannot be acted on.
     */
    async (request: FastifyRequest, reply: FastifyReply) => {
      const ctx = ensureTargetOrg(getRequestContext(request));
      const { id } = request.params as { id: string };
      const parsed = UpdateExamRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply
          .code(400)
          .send(buildValidationErrorResponse(request.id, parsed.error));
      }
      const data = parsed.data;
      // Enabling roster admission from this draft writer runs the D2.5
      // clearance under the exam row lock. READ COMMITTED is required there:
      // a REPEATABLE READ snapshot taken before waiting on that lock would
      // miss a provisional redemption/approval committed while it waited.
      const enablesRosterAdmission =
        data.controlFlags?.requireRosterAdmission === true;

      if (Object.keys(data).length === 0) {
        const repo = createExamRepo(fastify.db);
        const exam = (await repo.findById(ctx, id)) as Exam | null;
        if (!exam) {
          return reply
            .code(404)
            .send(buildErrorResponse(request.id, "RESOURCE_NOT_FOUND"));
        }
        return toExamResponse(exam);
      }

      const result = await executeInTransaction(
        fastify.db,
        async (
          tx,
        ): Promise<{ exam: Exam; draftObservation: boolean } | null> => {
          const repo = createExamRepo(tx);

          // 1. Lock the exam row.
          const existing = (await repo.findByIdForUpdate(
            ctx,
            id,
          )) as Exam | null;
          if (!existing) return null;

          // 2. Reconcile status by now (published->open / open->closed lazily).
          const reconciled = await reconcileExamForMutation(
            createExamRepoAdapter(repo, ctx),
            id,
            fastify.now(),
          );
          const exam = reconciled?.exam ?? existing;

          // 3. State guard on the RECONCILED status.
          if (exam.status !== "draft" && exam.status !== "published") {
            throw new ExamUpdateNotAllowedError();
          }
          if (exam.status === "published") {
            // Published exams may only edit the schedule. Any other field is
            // rejected — questions/controlFlags/score policy are frozen.
            const allowed = new Set(["openAt", "closeAt"]);
            const forbidden = Object.keys(data).filter((k) => !allowed.has(k));
            if (forbidden.length > 0) {
              throw new ExamUpdateNotAllowedError();
            }
            // #291: clearing closeAt is legal only for untimed exams
            // (published untimed already carry null). A close-bound published
            // exam (timed_window/deadline) must never lose its cutoff. This
            // route-level early rejection runs BEFORE the same-value no-op
            // and the canonical merged-policy validation below, preserving
            // the legacy response shape for this clear: 400 VALIDATION_ERROR
            // without details.fields (the canonical timing-mode conflict
            // would carry details.fields with EXAM_TIMING_MODE_INVALID).
            if (data.closeAt === null && existing.timingMode !== "untimed") {
              throw new ValidationError("Only untimed exams may clear closeAt");
            }
            // Same-value schedule: skip mutation and audit.
            const sameOpenAt =
              !data.openAt || data.openAt === existing.openAt.toISOString();
            const sameCloseAt =
              data.closeAt === undefined ||
              data.closeAt ===
                (existing.closeAt ? existing.closeAt.toISOString() : null);
            if (sameOpenAt && sameCloseAt) {
              return { exam: existing, draftObservation: false };
            }
            // R-T2-4 (#1053): the schedule edit above is the only published
            // mutation, so re-run the SAME canonical policy validator on the
            // merged window (ADR-005 §3.7: published requires
            // closeAt > openAt). Without it an admin edit could persist an
            // inverted/equal window that reconciles straight to closed at
            // openAt — an exam candidates can never enter. The
            // ValidationError (400) aborts the transaction before
            // repo.update, so neither the row nor the
            // exam.published_schedule_updated audit is written.
            assertExamPolicyInputValid({
              timingMode: exam.timingMode,
              durationMinutes: exam.durationMinutes,
              openAt:
                data.openAt !== undefined ? new Date(data.openAt) : exam.openAt,
              closeAt:
                data.closeAt !== undefined
                  ? data.closeAt === null
                    ? null
                    : new Date(data.closeAt)
                  : exam.closeAt,
              latestStartOffsetMinutes: exam.latestStartOffsetMinutes,
              minSubmitAfterStartMinutes: exam.minSubmitAfterStartMinutes,
              questionSelectionMode: exam.questionSelectionMode,
              questionIds: exam.questionIds,
              retakePolicy: exam.retakePolicy,
              maxAttempts: exam.maxAttempts,
              scoreStrategy: exam.scoreStrategy,
              passingScore: exam.passingScore,
              totalScore: exam.totalScore,
              resultPublicationMode: exam.resultPublicationMode,
              interruptionTimePolicy: exam.interruptionTimePolicy ?? "strict",
              interruptionGracePerIncidentSeconds:
                exam.interruptionGracePerIncidentSeconds ?? null,
              interruptionGracePerAttemptSeconds:
                exam.interruptionGracePerAttemptSeconds ?? null,
              controlFlags: exam.controlFlags,
            });
          }
          // #1040 PATCH presence semantics: resolve the two policy fields
          // the repo persists as whole columns BEFORE the same-value guard,
          // so the guard evaluates exactly the values that would be written.
          // INVARIANT: an omitted field is never "reset to default" —
          // `controlFlags` is a jsonb whole-column update, so a partial
          // payload must merge with the current authoritative flags and
          // re-satisfy the FULL canonical schema (the request schema's
          // `.partial()` shape is wire-only); `resultPublicationMode`
          // resolves from caller presence only (explicit mode > explicitly
          // sent legacy showResultImmediately > keep the persisted mode).
          // Draft only: published is schedule-only (guard above).
          const mergedControlFlags =
            exam.status === "draft" && data.controlFlags !== undefined
              ? ExamSchema.shape.controlFlags.parse({
                  ...exam.controlFlags,
                  ...data.controlFlags,
                })
              : undefined;
          const resolvedResultPublicationMode =
            data.resultPublicationMode !== undefined
              ? data.resultPublicationMode
              : exam.status === "draft"
                ? resolveResultPublicationMode(
                    request.body,
                    exam.resultPublicationMode,
                  )
                : undefined;
          // Same-value draft guard: skip mutation and audit when no field
          // actually differs from the current exam. The guard input carries
          // the resolved policy values (merged flags / resolved mode), so a
          // patch that only re-sends current values stays a no-op.
          if (exam.status === "draft") {
            const guardData = {
              ...data,
              ...(mergedControlFlags !== undefined
                ? { controlFlags: mergedControlFlags }
                : {}),
              ...(resolvedResultPublicationMode !== undefined
                ? { resultPublicationMode: resolvedResultPublicationMode }
                : {}),
            };
            const changedFields = determineChangedExamFields(
              guardData,
              existing,
            );
            if (changedFields.length === 0) {
              return { exam: existing, draftObservation: false };
            }
          }
          // ADR-031 D2.5: the draft controlFlags merge is the second writer
          // of `requireRosterAdmission` (the first is the published-enable
          // command). `unpublish` moves a published paper to draft, where
          // this PATCH can flip the flag; without the same clearance the
          // published-enable command could be bypassed while provisional
          // sessions/attempts from the pre-unpublish window stay live.
          if (
            exam.status === "draft" &&
            mergedControlFlags?.requireRosterAdmission === true &&
            !exam.controlFlags.requireRosterAdmission
          ) {
            // Composition-layer port: exam.ts stays free of admission
            // imports (R1 / ADR-031 D11.3). The implementation is registered
            // by apiSurface before route modules.
            await fastify.assertProvisionalAdmissionCleared(
              tx,
              ctx,
              id,
              fastify.now(),
            );
          }
          if (exam.status === "draft" && data.questionIds) {
            const questionChecks = await Promise.all(
              data.questionIds.map((questionId) =>
                createQuestionRepo(tx).findById(ctx, questionId),
              ),
            );
            // EXSEM-004/OBS-03: a draft may legitimately reference a
            // since-deleted question (hard delete leaves a dangling id), and
            // that must be distinguishable from an existing wrong-course
            // question. The org-scoped lookup already collapses cross-org ids
            // to null, so missing-reference reporting leaks no cross-org
            // existence. Deletion is NOT blocked and the reference is NOT
            // silently repaired; publish stays fail-closed on the same null.
            if (questionChecks.some((q) => q == null)) {
              throw new ValidationError("题目不存在", {
                fields: [
                  {
                    field: "questionIds",
                    code: "RESOURCE_NOT_FOUND",
                    params: { resource: "question" },
                    // i18n-copy-allow: wire-compat — non-authoritative field compatibility message on the wire; field code+params are the contract
                    message: "题目不存在",
                  },
                ],
              });
            }
            if (questionChecks.some((q) => q!.courseId !== exam.courseId)) {
              // i18n-copy-allow: developer-diagnostic — thrown message never reaches the client; the error handler serializes the code only
              throw new ValidationError("题目不属于所选课程", {
                fields: [
                  {
                    field: "questionIds",
                    code: "QUESTION_COURSE_MISMATCH",
                    // i18n-copy-allow: wire-compat — non-authoritative field compatibility message on the wire; field code+params are the contract
                    message: "题目不属于所选课程",
                  },
                ],
              });
            }
          }

          // 4. Mutate. Built field-wise into the narrowed repo input (no
          // whole-object cast): openAt/closeAt coerce to Date, controlFlags
          // carries the merged canonical object, and resultPublicationMode
          // only carries caller-resolved input (#1040: "not provided" and
          // "resolved to the persisted value" both mean no column write).
          const {
            openAt: patchOpenAt,
            closeAt: patchCloseAt,
            controlFlags: _partialControlFlags,
            ...patchRest
          } = data;
          const updateData: ExamUpdateInput = {
            ...definedPatchEntries(patchRest),
            ...(patchOpenAt !== undefined
              ? { openAt: new Date(patchOpenAt) }
              : {}),
            ...(patchCloseAt !== undefined
              ? {
                  closeAt:
                    patchCloseAt === null ? null : new Date(patchCloseAt),
                }
              : {}),
            ...(mergedControlFlags !== undefined
              ? { controlFlags: mergedControlFlags }
              : {}),
            ...(resolvedResultPublicationMode !== undefined &&
            resolvedResultPublicationMode !== exam.resultPublicationMode
              ? { resultPublicationMode: resolvedResultPublicationMode }
              : {}),
          };
          // ADR-013 §3: interruption policy is a substantive authoring field,
          // mutable only while the exam is `draft` (the published guard above
          // already rejected any non-schedule field). When any interruption
          // field is present, merge the partial input with the exam's current
          // resolved policy and re-validate the cross-field rules. The raw
          // optional fields spread from `data` are replaced by the normalized
          // result so the persisted shape always satisfies ADR-013.
          if (exam.status === "draft") {
            const hasInterruptionInput =
              data.interruptionTimePolicy !== undefined ||
              data.interruptionGracePerIncidentSeconds !== undefined ||
              data.interruptionGracePerAttemptSeconds !== undefined;
            if (hasInterruptionInput) {
              let resolved;
              try {
                resolved = normalizeInterruptionPolicyConfiguration({
                  policy:
                    data.interruptionTimePolicy ??
                    exam.interruptionTimePolicy ??
                    "strict",
                  perIncidentCapSeconds:
                    data.interruptionGracePerIncidentSeconds === undefined
                      ? (exam.interruptionGracePerIncidentSeconds ?? null)
                      : data.interruptionGracePerIncidentSeconds,
                  perAttemptAggregateCapSeconds:
                    data.interruptionGracePerAttemptSeconds === undefined
                      ? (exam.interruptionGracePerAttemptSeconds ?? null)
                      : data.interruptionGracePerAttemptSeconds,
                });
              } catch (err) {
                // Normalize the normalizer's ZodError into the route's
                // VALIDATION_ERROR contract (details.fields). The normalizer
                // validates with internal names, so map each issue back to
                // its API field so the response never leaks
                // perIncidentCapSeconds.
                const issues =
                  err instanceof ZodError
                    ? err.issues
                    : [
                        {
                          code: "custom" as const,
                          path: [] as (string | number)[],
                          message: "Invalid interruption policy configuration",
                        },
                      ];
                const apiFieldByNormalizerKey: Record<string, string> = {
                  policy: "interruptionTimePolicy",
                  perIncidentCapSeconds: "interruptionGracePerIncidentSeconds",
                  perAttemptAggregateCapSeconds:
                    "interruptionGracePerAttemptSeconds",
                };
                throw new ValidationError(
                  "Invalid interruption policy configuration",
                  {
                    fields: issues.map((issue) => ({
                      field:
                        apiFieldByNormalizerKey[String(issue.path[0] ?? "")] ??
                        "interruptionTimePolicy",
                      code: "INVALID_INTERRUPTION_POLICY",
                      message: issue.message,
                    })),
                  },
                );
              }
              updateData.interruptionTimePolicy = resolved.policy;
              updateData.interruptionGracePerIncidentSeconds =
                resolved.perIncidentCapSeconds;
              updateData.interruptionGracePerAttemptSeconds =
                resolved.perAttemptAggregateCapSeconds;
            }
          }

          // Canonical cross-field policy validation on draft update
          // (design §21). Published schedule edits are validated above by the
          // SAME canonical owner (merged onto the frozen policy); this block
          // is the draft leg. For draft, validate the FULL merged policy that
          // will result from this patch, so an invalid combination is
          // rejected at authoring time, not only at publish. This function is
          // the ONE semantic owner for passingScore<=totalScore /
          // openAt<closeAt / interruption caps / max_attempts on the update
          // path (no separate inline guard).
          if (exam.status === "draft") {
            assertExamPolicyInputValid({
              timingMode:
                (updateData.timingMode as Exam["timingMode"] | undefined) ??
                exam.timingMode,
              // Nullable (#291): `null` duration/closeAt is business
              // semantics (deadline/untimed), merged with `!== undefined` —
              // never `??`, which would resurrect the old value over null.
              durationMinutes:
                updateData.durationMinutes !== undefined
                  ? (updateData.durationMinutes as number | null)
                  : exam.durationMinutes,
              openAt: (updateData.openAt as Date | undefined) ?? exam.openAt,
              closeAt:
                updateData.closeAt !== undefined
                  ? (updateData.closeAt as Date | null)
                  : exam.closeAt,
              // Nullable fields: `null` is business semantics (e.g. clearing
              // interruption caps when switching bounded_grace → strict), so
              // merge with `!== undefined` — never `??`, which would resurrect
              // the old value over an explicit null.
              latestStartOffsetMinutes:
                updateData.latestStartOffsetMinutes !== undefined
                  ? (updateData.latestStartOffsetMinutes as number | null)
                  : exam.latestStartOffsetMinutes,
              minSubmitAfterStartMinutes:
                updateData.minSubmitAfterStartMinutes !== undefined
                  ? (updateData.minSubmitAfterStartMinutes as number | null)
                  : exam.minSubmitAfterStartMinutes,
              questionSelectionMode:
                (updateData.questionSelectionMode as
                  | Exam["questionSelectionMode"]
                  | undefined) ?? exam.questionSelectionMode,
              questionIds:
                (updateData.questionIds as string[] | undefined) ??
                exam.questionIds,
              retakePolicy:
                (updateData.retakePolicy as Exam["retakePolicy"] | undefined) ??
                exam.retakePolicy,
              maxAttempts:
                (updateData.maxAttempts as number | undefined) ??
                exam.maxAttempts,
              scoreStrategy:
                (updateData.scoreStrategy as
                  | Exam["scoreStrategy"]
                  | undefined) ?? exam.scoreStrategy,
              passingScore:
                (updateData.passingScore as number | undefined) ??
                exam.passingScore,
              totalScore:
                (updateData.totalScore as number | undefined) ??
                exam.totalScore,
              resultPublicationMode:
                (updateData.resultPublicationMode as
                  | Exam["resultPublicationMode"]
                  | undefined) ?? exam.resultPublicationMode,
              interruptionTimePolicy:
                (updateData.interruptionTimePolicy as
                  | Exam["interruptionTimePolicy"]
                  | undefined) ??
                exam.interruptionTimePolicy ??
                "strict",
              interruptionGracePerIncidentSeconds:
                updateData.interruptionGracePerIncidentSeconds !== undefined
                  ? (updateData.interruptionGracePerIncidentSeconds as
                      | number
                      | null)
                  : (exam.interruptionGracePerIncidentSeconds ?? null),
              interruptionGracePerAttemptSeconds:
                updateData.interruptionGracePerAttemptSeconds !== undefined
                  ? (updateData.interruptionGracePerAttemptSeconds as
                      | number
                      | null)
                  : (exam.interruptionGracePerAttemptSeconds ?? null),
              controlFlags: mergedControlFlags ?? exam.controlFlags,
            });
          }
          // The patch payload is schema-shaped, never a lifecycle write:
          // `status` is not an UpdateExamRequest field, and transitions run
          // through the engine funnel (reconcileExamForMutation / lifecycle
          // commands). The narrowed ExamUpdateInput type already excludes the
          // lifecycle columns at compile time; this runtime assert keeps the
          // boundary fail-closed against future schema drift. Initial state
          // belongs to create commands.
          if ("status" in updateData || "gradingStatus" in updateData) {
            throw new Error(
              "Exam update payload must not carry lifecycle columns",
            );
          }
          const updated = (await repo.update(
            ctx,
            id,
            updateData,
          )) as Exam | null;
          if (!updated) return null;
          if (exam.status === "published") {
            await recordAtomicHttpAudit(tx, request, ctx, {
              action: "exam.published_schedule_updated",
              targetType: "exam",
              targetId: id,
              metadata: { changedFields: Object.keys(data) },
            });
          }
          return { exam: updated, draftObservation: exam.status === "draft" };
        },
        enablesRosterAdmission ? { isolationLevel: "read committed" } : {},
      );

      if (!result) {
        return reply
          .code(404)
          .send(buildErrorResponse(request.id, "RESOURCE_NOT_FOUND"));
      }
      if (result.draftObservation) {
        recordBestEffortAudit(fastify, request, ctx, {
          action: "exam.update",
          targetType: "exam",
          targetId: id,
          metadata: { changedFields: Object.keys(data) },
        });
      }
      return toExamResponse(result.exam);
    },
  );

  fastify.post(
    "/exams/:id/publish",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireScopedCapability(Permission.ExamPublish, "exam", "id", {
          teacherAccess: "course_assignment_scoped",
        }),
      ],
      schema: {
        params: idParamsSchema,
        security: cookieAuth,
        "x-role": ["Admin", "Teacher"],
        response: {
          200: ExamSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    /**
     * Publish a draft exam, transitioning it to published status and
     * snapshotting questions. ADR-005 construction hard rule: lock ->
     * reconcile -> assert -> mutate -> audit, via the shared admin
     * transition executor. Throws ExamAlreadyPublishedError if not in draft
     * state.
     */
    async (request: FastifyRequest, reply: FastifyReply) => {
      const ctx = ensureTargetOrg(getRequestContext(request));
      const { id } = request.params as { id: string };

      let result: TransitionResult<Exam> | null;
      try {
        result = await executeAdminExamTransition(
          fastify.db,
          ctx,
          id,
          fastify.now(),
          async ({ tx, repo, exam }) => {
            // INVARIANT: the frozen question set is resolved INSIDE the
            // locked transaction from the in-transaction exam.questionIds.
            // An out-of-transaction pre-read is stale against a concurrent
            // draft PATCH committing under the row lock, which diverges the
            // persisted snapshot from the exam's committed questionIds.
            // EXSEM-004: a dangling draft reference still fails closed —
            // the dropped null is rejected by publishExam's snapshot build.
            const questionRepo = createQuestionRepo(tx);
            const questions = (
              await Promise.all(
                exam.questionIds.map((qid) => questionRepo.findById(ctx, qid)),
              )
            ).filter(
              (q): q is NonNullable<typeof q> => q !== null,
            ) as Question[];
            // ADR-022 Phase 2 (#678): the composition root's resolved
            // configuration is consulted per call and handed to the engine
            // freeze gate, so publish judges the current draft material
            // against the deployment ceiling no matter which channel built
            // the draft (authoring UI, template, direct API, republish).
            return publishExam(
              repo,
              id,
              questions,
              getResolvedProductConfiguration(),
            );
          },
          request,
          () => [
            {
              action: "exam.publish",
              targetType: "exam",
              targetId: id,
            },
          ],
        );
      } catch (err) {
        if (err instanceof InvalidStateTransitionError) {
          throw new ExamAlreadyPublishedError();
        }
        throw err;
      }

      if (!result) {
        return reply
          .code(404)
          .send(buildErrorResponse(request.id, "RESOURCE_NOT_FOUND"));
      }

      return toExamResponse(result.data);
    },
  );

  /**
   * Zod schema for the close request body: an optional human-readable reason.
   */
  const closeExamRequestSchema = z.object({
    reason: z.string().trim().max(500).optional(),
  });

  fastify.post(
    "/exams/:id/close",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireScopedCapability(Permission.ExamClose, "exam", "id", {
          teacherAccess: "course_assignment_scoped",
        }),
      ],
      schema: {
        params: idParamsSchema,
        body: closeExamRequestSchema,
        security: cookieAuth,
        "x-role": ["Admin", "Teacher"],
        response: {
          200: ExamSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    /**
     * Close an open exam (open -> closed). ADR-005.
     *
     * Construction hard rule: lock -> reconcile -> unresolved guard -> assert
     * -> mutate -> audit. The engine `closeExam` is idempotent for `closed`,
     * so we detect the no-op case (reconciled status already `closed`) and
     * suppress the duplicate audit.
     *
     * Close is rejected with EXAM_CLOSE_NOT_ALLOWED / details.reason =
     * UNRESOLVED_ATTEMPTS_EXIST when active/in-flight attempts remain, so
     * scores/export stay semantically valid after.
     */
    async (request: FastifyRequest, reply: FastifyReply) => {
      const ctx = ensureTargetOrg(getRequestContext(request));
      const { id } = request.params as { id: string };
      const reason = ((request.body as Record<string, unknown>)?.reason ??
        undefined) as string | undefined;

      const result = await executeAdminExamTransition(
        fastify.db,
        ctx,
        id,
        fastify.now(),
        async ({ tx, repo, exam }) => {
          const attemptRepo = createAttemptRepo(tx);

          // Unresolved-attempts guard: reject if active/in-flight attempts
          // remain (review decision #3).
          const unresolvedCount = await attemptRepo.countUnresolvedByExam(
            ctx,
            id,
          );
          if (unresolvedCount > 0) {
            throw new ExamCloseNotAllowedError({
              reason: "UNRESOLVED_ATTEMPTS_EXIST",
              activeAttemptCount: unresolvedCount,
            });
          }

          // Assert + mutate via the engine. closeExam is idempotent for
          // `closed` (returns as-is). A non-open, non-closed reconciled
          // status raises InvalidStateTransitionError; surfaced uniformly as
          // EXAM_CLOSE_NOT_ALLOWED (no UNRESOLVED reason) per ADR-005 §3.3.
          let closed: Exam;
          try {
            closed = await closeExam(repo, id);
          } catch (err) {
            if (err instanceof InvalidStateTransitionError) {
              throw new ExamCloseNotAllowedError();
            }
            throw err;
          }
          return {
            closed,
            fromStatus: exam.status,
            unresolvedCount,
          };
        },
        request,
        (data) =>
          data.fromStatus === "closed"
            ? []
            : [
                {
                  action: "exam.close",
                  targetType: "exam",
                  targetId: id,
                  metadata: {
                    reason,
                    fromStatus: data.fromStatus,
                    toStatus: "closed",
                    activeAttemptCount: data.unresolvedCount,
                  },
                },
              ],
      );

      if (!result) {
        return reply
          .code(404)
          .send(buildErrorResponse(request.id, "RESOURCE_NOT_FOUND"));
      }

      const { closed } = result.data;

      return toExamResponse(closed);
    },
  );

  /**
   * Zod schema for the extend request body: positive minutes + optional reason.
   */
  const extendExamRequestSchema = z.object({
    extendMinutes: z.number().int().positive(),
    reason: z.string().trim().max(500).optional(),
  });

  /**
   * Unpublish a published exam (published -> draft). ADR-005 §3.2.
   *
   * Stale-state protection: lock -> reconcile first; if reconciliation advanced
   * the exam to `open` (openAt already passed), reject — a live exam cannot be
   * rewound to draft. Never allows open -> draft.
   */
  fastify.post(
    "/exams/:id/unpublish",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireCapability(Permission.ExamUnpublish),
      ],
      schema: {
        params: idParamsSchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: ExamSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const ctx = ensureTargetOrg(getRequestContext(request));
      const { id } = request.params as { id: string };

      const result = await executeAdminExamTransition(
        fastify.db,
        ctx,
        id,
        fastify.now(),
        async ({ repo, exam }) => {
          // After reconcile, only a still-`published` exam may unpublish.
          if (exam.status !== "published") {
            throw new ExamUnpublishNotAllowedError();
          }
          const updated = await unpublishExam(repo, id);
          return { exam: updated, fromStatus: exam.status };
        },
        request,
        (data) => [
          {
            action: "exam.unpublish",
            targetType: "exam",
            targetId: id,
            metadata: { fromStatus: data.fromStatus, toStatus: "draft" },
          },
        ],
      );
      if (!result) {
        return reply
          .code(404)
          .send(buildErrorResponse(request.id, "RESOURCE_NOT_FOUND"));
      }
      return toExamResponse(result.data.exam);
    },
  );

  /**
   * Extend an open exam's closeAt (open -> open). ADR-005 §3.4.
   *
   * Stale-state protection: lock -> reconcile first; if reconciliation advanced
   * the exam to `closed` (closeAt already passed), reject — a dead exam cannot
   * be revived by pushing closeAt forward.
   */
  fastify.post(
    "/exams/:id/extend",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireCapability(Permission.ExamExtend),
      ],
      schema: {
        params: idParamsSchema,
        body: extendExamRequestSchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: ExamSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const ctx = ensureTargetOrg(getRequestContext(request));
      const { id } = request.params as { id: string };
      const { extendMinutes, reason } = request.body as {
        extendMinutes: number;
        reason?: string;
      };

      const result = await executeAdminExamTransition(
        fastify.db,
        ctx,
        id,
        fastify.now(),
        async ({ repo, exam }) => {
          if (exam.status !== "open") {
            throw new ExamExtendNotAllowedError({
              reason: exam.status === "closed" ? "ALREADY_CLOSED" : "NOT_OPEN",
            });
          }
          // extendExam fails closed on untimed exams (#291): they
          // have no closeAt to extend. The non-null assertion is proven by
          // that guard — extendExam only returns on a successful extension.
          const oldCloseAt = new Date(exam.closeAt!);
          const updated = await extendExam(repo, id, extendMinutes);
          return {
            exam: updated,
            oldCloseAt,
            newCloseAt: new Date(updated.closeAt!),
          };
        },
        request,
        (data) => [
          {
            action: "exam.extend",
            targetType: "exam",
            targetId: id,
            metadata: {
              extendMinutes,
              oldCloseAt: data.oldCloseAt.toISOString(),
              newCloseAt: data.newCloseAt.toISOString(),
              reason,
            },
          },
        ],
      );
      if (!result) {
        return reply
          .code(404)
          .send(buildErrorResponse(request.id, "RESOURCE_NOT_FOUND"));
      }
      return toExamResponse(result.data.exam);
    },
  );

  /**
   * Zod schema for the cancel request body: optional reason.
   */
  const cancelExamRequestSchema = z.object({
    reason: z.string().trim().max(500).optional(),
  });

  /**
   * Cancel an exam abnormally (published/open -> canceled). ADR-005.
   *
   * Construction hard rule: lock -> reconcile -> unresolved guard -> assert
   * -> mutate -> audit in one transaction. The unresolved guard (open with
   * active attempts) rejects with EXAM_CANCEL_NOT_ALLOWED /
   * UNRESOLVED_ATTEMPTS_EXIST. cancel does NOT void or force-submit attempts.
   * cancel is NOT idempotent (canceled -> canceled rejected); archive to settle.
   */
  fastify.post(
    "/exams/:id/cancel",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireCapability(Permission.ExamCancel),
      ],
      schema: {
        params: idParamsSchema,
        body: cancelExamRequestSchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: ExamSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const ctx = ensureTargetOrg(getRequestContext(request));
      const { id } = request.params as { id: string };
      const reason = ((request.body as Record<string, unknown>)?.reason ??
        undefined) as string | undefined;

      const result = await executeAdminExamTransition(
        fastify.db,
        ctx,
        id,
        fastify.now(),
        async ({ tx, repo, exam }) => {
          const attemptRepo = createAttemptRepo(tx);

          // Unresolved-attempts guard (only meaningful for open, but cheap).
          const unresolvedCount = await attemptRepo.countUnresolvedByExam(
            ctx,
            id,
          );
          if (unresolvedCount > 0) {
            throw new ExamCancelNotAllowedError({
              reason: "UNRESOLVED_ATTEMPTS_EXIST",
              activeAttemptCount: unresolvedCount,
            });
          }

          // Assert + mutate via the engine. Non-cancellable states
          // (draft/closed/canceled/archived) raise
          // InvalidStateTransitionError -> surfaced as EXAM_CANCEL_NOT_ALLOWED.
          let canceled: Exam;
          try {
            canceled = await cancelExam(repo, id);
          } catch (err) {
            if (err instanceof InvalidStateTransitionError) {
              throw new ExamCancelNotAllowedError();
            }
            throw err;
          }
          return {
            exam: canceled,
            fromStatus: exam.status,
            unresolvedCount,
          };
        },
        request,
        (data) => [
          {
            action: "exam.cancel",
            targetType: "exam",
            targetId: id,
            metadata: {
              reason,
              fromStatus: data.fromStatus,
              toStatus: "canceled",
              activeAttemptCount: data.unresolvedCount,
            },
          },
        ],
      );

      if (!result) {
        return reply
          .code(404)
          .send(buildErrorResponse(request.id, "RESOURCE_NOT_FOUND"));
      }

      return toExamResponse(result.data.exam);
    },
  );

  fastify.post(
    "/exams/:id/archive",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireCapability(Permission.ExamArchive),
      ],
      schema: {
        params: idParamsSchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: ExamSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    /**
     * Archive an exam (published/closed/canceled -> archived).
     * Brought under the ADR-005 construction hard rule so it is consistent
     * with close/unpublish/extend/cancel — lock -> reconcile -> assert ->
     * mutate inside ONE transaction, with 404 for a missing exam, 409 for an
     * invalid transition, idempotent already-archived behavior (no duplicate
     * audit), and an atomic audit row in the same transaction.
     */
    async (request: FastifyRequest, reply: FastifyReply) => {
      const ctx = ensureTargetOrg(getRequestContext(request));
      const { id } = request.params as { id: string };
      const now = fastify.now();

      const result = await executeAdminExamTransition(
        fastify.db,
        ctx,
        id,
        now,
        async ({ repo, exam }) => {
          // Idempotent already-archived: detect no-op before calling archiveExam.
          if (exam.status === "archived") {
            return { archived: exam, fromStatus: exam.status };
          }
          let archived: Exam;
          try {
            archived = await archiveExam(repo, id);
          } catch (err) {
            if (err instanceof InvalidStateTransitionError) {
              throw new ExamArchiveNotAllowedError();
            }
            throw err;
          }
          return { archived, fromStatus: exam.status };
        },
        request,
        (data) =>
          data.fromStatus === "archived"
            ? []
            : [
                {
                  action: "exam.archive",
                  targetType: "exam",
                  targetId: id,
                  metadata: {
                    fromStatus: data.fromStatus,
                    toStatus: "archived",
                  },
                },
              ],
      );

      if (!result) {
        return reply
          .code(404)
          .send(buildErrorResponse(request.id, "RESOURCE_NOT_FOUND"));
      }

      const { archived } = result.data;

      return toExamResponse(archived);
    },
  );

  /**
   * Zod schema for the publish-results response payload.
   * `alreadyPublished` lets the caller detect the idempotent no-op case.
   */
  const publishResultsResponseSchema = z.object({
    ok: z.literal(true),
    resultsPublishedAt: z.string().datetime(),
    alreadyPublished: z.boolean(),
  });

  /**
   * POST /exams/:id/publish-results — Sets `resultsPublishedAt` so manual-mode
   * result visibility flips from hidden → visible.
   *
   * Allowed only from `published | open | closed` (after reconciliation);
   * `draft | canceled | archived` return 409 EXAM_PUBLISH_RESULTS_NOT_ALLOWED.
   * Idempotent: a repeat call returns ok=true with `alreadyPublished: true`
   * and leaves the stored timestamp unchanged.
   *
   * NOTE: this does NOT advance grading. Attempts still pending manual grading
   * stay hidden behind the `not_graded` hiddenReason.
   */
  fastify.post(
    "/exams/:id/publish-results",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireScopedCapability(
          Permission.ExamResultPublish,
          "exam",
          "id",
          { teacherAccess: "course_assignment_scoped" },
        ),
      ],
      schema: {
        params: idParamsSchema,
        security: cookieAuth,
        "x-role": ["Admin", "Teacher"],
        response: {
          200: publishResultsResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const ctx = ensureTargetOrg(getRequestContext(request));
      const { id } = request.params as { id: string };
      let result: { exam: Exam; alreadyPublished: boolean } | null = null;
      const operationNow = fastify.now();
      try {
        result = await executeInTransaction(fastify.db, async (tx) => {
          const published = await publishResults(
            createExamRepoAdapter(createExamRepo(tx), ctx),
            id,
            operationNow,
          );
          if (!published.alreadyPublished) {
            // Atomic fan-out: result mutation + Inbox rows +
            // required outbox rows commit together inside this transaction.
            // SMTP is NOT called here; the worker drains the outbox
            // asynchronously. A failed required Inbox/outbox write
            // rolls back the publication.
            //
            // Account-less candidates are skipped as recipients: the Inbox is
            // account-addressed (recipient_user_id NOT NULL), and D6/Q8
            // delivers their results offline after this publish gate. The
            // skip is an audit fact on the publication row, not a swallowed
            // error. Resolve BEFORE the audit so the row carries the count.
            const { recipients, skippedUnboundCandidateIds } =
              await resolveResultPublishedRecipients(tx, ctx, published.exam);
            await recordAtomicHttpAudit(tx, request, ctx, {
              action: "exam.publish_results",
              targetType: "exam",
              targetId: id,
              metadata: {
                resultsPublishedAt:
                  published.exam.resultsPublishedAt!.toISOString(),
                ...(skippedUnboundCandidateIds.length > 0
                  ? {
                      skippedUnboundCandidateCount:
                        skippedUnboundCandidateIds.length,
                    }
                  : {}),
              },
            });
            if (recipients.length > 0) {
              const config = getRuntimeConfig();
              await dispatchResultPublishedFanOut({
                db: tx,
                ctx,
                examTitle: published.exam.title,
                examId: published.exam.id,
                recipients,
                publicWebOrigin: config.publicWebOrigin.origin,
                emailMaxAttempts: config.email.maxAttempts,
                now: operationNow,
              });
            }
          }
          return published;
        });
      } catch (err) {
        if (err instanceof InvalidStateTransitionError) {
          throw new ExamPublishResultsNotAllowedError();
        }
        // ValidationError here means the exam was not found.
        if (err instanceof ValidationError) {
          return reply
            .code(404)
            .send(buildErrorResponse(request.id, "RESOURCE_NOT_FOUND"));
        }
        throw err;
      }
      const { exam, alreadyPublished } = result;
      return {
        ok: true as const,
        resultsPublishedAt: exam.resultsPublishedAt!.toISOString(),
        alreadyPublished,
      };
    },
  );

  fastify.delete(
    "/exams/:id",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireCapability(Permission.ExamDelete),
      ],
      schema: {
        params: idParamsSchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          204: z.null(),
        },
      },
    },
    /** Delete a draft exam by ID. Only draft exams can be deleted; returns 404 if not found. */
    async (request: FastifyRequest, reply: FastifyReply) => {
      const ctx = ensureTargetOrg(getRequestContext(request));
      const { id } = request.params as { id: string };
      let deleted: boolean;
      try {
        deleted = await executeInTransaction(fastify.db, async (tx) => {
          const txRepo = createExamRepo(tx);
          const exam = (await txRepo.findByIdForUpdate(ctx, id)) as Exam | null;
          if (!exam) return false;
          if (exam.status !== "draft") throw new ExamNotDraftError();
          // Grader episodes die with the exam (composite FK would otherwise
          // block deletion); the compliance record lives in audit_logs.
          await createGraderExamAssignmentRepo(tx).deleteByExam(ctx, id);
          if (!(await txRepo.delete(ctx, id))) return false;
          await recordAtomicHttpAudit(tx, request, ctx, {
            action: "exam.delete",
            targetType: "exam",
            targetId: id,
          });
          return true;
        });
      } catch (err) {
        // D5.2 :1180-1183: a draft exam still referenced by admission
        // integration evidence (external_exam_bindings / launch_grants)
        // cannot be deleted — the composite FK is the protection and this
        // mapping is its contract; such an exam can only be archived.
        if (hasPostgresErrorCode(err, "23503")) {
          throw new ConflictError(
            "exam is still referenced by admission integration records",
          );
        }
        throw err;
      }
      if (!deleted) {
        return reply
          .code(404)
          .send(buildErrorResponse(request.id, "RESOURCE_NOT_FOUND"));
      }
      return reply.code(204).send();
    },
  );

  fastify.get(
    "/exams/:examId/enrollments",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireScopedCapability(
          Permission.ExamEnrollmentManage,
          "exam",
          "examId",
          { teacherAccess: "course_assignment_scoped" },
        ),
      ],
      schema: {
        params: examIdParamsSchema,
        security: cookieAuth,
        "x-role": ["Admin", "Teacher"],
        response: {
          200: z.array(enrollmentListItemSchema),
          404: ErrorResponseSchema,
        },
      },
    },
    /** List all enrollments for a given exam, including candidate display names and identity fields. Returns 404 if exam not found. */
    async (request: FastifyRequest, reply: FastifyReply) => {
      const ctx = ensureTargetOrg(getRequestContext(request));
      const { examId } = request.params as { examId: string };
      const examRepo = createExamRepo(fastify.db);
      const exam = (await examRepo.findById(ctx, examId)) as Exam | null;
      if (!exam) {
        return reply
          .code(404)
          .send(buildErrorResponse(request.id, "RESOURCE_NOT_FOUND"));
      }

      const enrollmentRepo = createEnrollmentRepo(fastify.db);
      const enrollments = await enrollmentRepo.listByExam(ctx, examId);
      const candidateRepo = createCandidateRepo(fastify.db);
      const userRepo = createUserRepo(fastify.db);
      const candidateDisplay = createCandidateDisplayProjector(fastify.db, ctx);

      return Promise.all(
        enrollments.map(async (enrollment) => {
          const candidate = await candidateRepo.findById(
            ctx,
            enrollment.candidateId,
          );
          const user =
            candidate && candidate.userId !== null
              ? await userRepo.findById(ctx, candidate.userId)
              : null;
          return {
            id: enrollment.id,
            examId: enrollment.examId,
            candidateId: enrollment.candidateId,
            candidateDisplayName: await candidateDisplay.nameFor(
              examId,
              enrollment.candidateId,
              user?.name,
              candidate?.source ?? "roster",
            ),
            candidateIdentity:
              Object.values(candidate?.fields ?? {})
                .map(String)
                .join(" / ") || undefined,
            status: enrollment.status,
            attemptCount: enrollment.attemptCount,
            finalScore: enrollment.finalScore ?? null,
            finalPassed: enrollment.finalPassed ?? null,
          };
        }),
      );
    },
  );

  fastify.post(
    "/exams/:examId/enrollments",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireScopedCapability(
          Permission.ExamEnrollmentManage,
          "exam",
          "examId",
          { teacherAccess: "course_assignment_scoped" },
        ),
      ],
      schema: {
        params: examIdParamsSchema,
        body: EnrollCandidatesRequestSchema,
        security: cookieAuth,
        "x-role": ["Admin", "Teacher"],
        response: {
          200: enrollmentAddResponseSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    /**
     * Batch enroll candidates into an exam. Skips already-enrolled or
     * non-existent candidates. Returns counts of added and skipped.
     *
     * Each effective (new) enrollment commits atomically with its audit row
     * and its exam_assigned Inbox/Email notification (#299, ADR-011 §17);
     * a duplicate or unknown candidate is skipped without notifying.
     */
    async (request, reply) => {
      const ctx = ensureTargetOrg(getRequestContext(request));
      const { examId } = request.params as { examId: string };
      const parsedBody = EnrollCandidatesRequestSchema.safeParse(request.body);
      if (!parsedBody.success) {
        return reply
          .code(400)
          .send(buildValidationErrorResponse(request.id, parsedBody.error));
      }
      const { candidateIds } = parsedBody.data;

      const examRepo = createExamRepo(fastify.db);
      const exam = (await examRepo.findById(ctx, examId)) as Exam | null;
      if (!exam) {
        return reply
          .code(404)
          .send(buildErrorResponse(request.id, "RESOURCE_NOT_FOUND"));
      }

      const enrollmentRepo = createEnrollmentRepo(fastify.db);
      const candidateRepo = createCandidateRepo(fastify.db);
      const candidateDisplay = createCandidateDisplayProjector(fastify.db, ctx);
      const existing = await enrollmentRepo.listByExam(ctx, examId);
      const existingIds = new Set(existing.map((e) => e.candidateId));
      const config = getRuntimeConfig();
      const operationNow = fastify.now();

      let added = 0;
      let skipped = 0;
      const enrollments: unknown[] = [];
      // Per-skip reason reporting: which candidate IDs were skipped and why.
      const skippedCandidates: {
        candidateId: string;
        reason: "DUPLICATE" | "NOT_FOUND";
      }[] = [];

      for (const candidateId of candidateIds) {
        if (existingIds.has(candidateId)) {
          skipped++;
          skippedCandidates.push({ candidateId, reason: "DUPLICATE" });
          continue;
        }
        const candidate = await candidateRepo.findById(ctx, candidateId);
        if (!candidate) {
          skipped++;
          skippedCandidates.push({ candidateId, reason: "NOT_FOUND" });
          continue;
        }
        const { enrollment, recipientUser } = await executeInTransaction(
          fastify.db,
          async (tx) => {
            const created = await createEnrollmentRepo(tx).create(ctx, {
              examId,
              candidateId,
              status: "assigned",
              attemptCount: 0,
            });
            // An account-less candidate has no Inbox recipient
            // (notifications.recipient_user_id is NOT NULL). Enrollment and
            // its audit commit; the notification legs are skipped and the
            // audit row carries the explicit skip fact (ADR-030 D6).
            const boundUserId = candidate.userId;
            await recordAtomicHttpAudit(tx, request, ctx, {
              action: "enrollment.add",
              targetType: "enrollment",
              targetId: created.id,
              metadata: {
                examId,
                candidateId,
                ...(boundUserId === null
                  ? { notificationSkipped: "unbound_candidate" }
                  : {}),
              },
            });
            // #299 — Inbox + optional Email ride the SAME transaction
            // (ADR-011 §17): a failed required write rolls back the
            // enrollment. The recipient identity/email resolve from the
            // canonical candidateProfile → users row, never from request
            // input. Duplicates never reach here (skipped above), so one
            // effective assignment produces exactly one notification;
            // re-enrollment after removal is a new assignment and notifies
            // again (dedupe identity = the enrollment row).
            const user =
              boundUserId === null
                ? null
                : await createUserRepo(tx).findById(ctx, boundUserId);
            if (boundUserId !== null) {
              await dispatchExamAssigned({
                db: tx,
                ctx,
                enrollmentId: created.id,
                examTitle: exam.title,
                recipientUserId: boundUserId,
                recipientEmail: user?.email ?? null,
                publicWebOrigin: config.publicWebOrigin.origin,
                emailMaxAttempts: config.email.maxAttempts,
                now: operationNow,
              });
            }
            return { enrollment: created, recipientUser: user };
          },
        );
        // INVARIANT: sync after commit — a rolled-back enrollment must not
        // be treated as already-enrolled by later payload items.
        existingIds.add(candidateId);
        added++;
        enrollments.push({
          id: enrollment.id,
          examId: enrollment.examId,
          candidateId: enrollment.candidateId,
          candidateDisplayName: await candidateDisplay.nameFor(
            examId,
            candidateId,
            recipientUser?.name,
            candidate.source,
          ),
          status: enrollment.status,
          attemptCount: enrollment.attemptCount,
          finalScore: enrollment.finalScore ?? null,
          finalPassed: enrollment.finalPassed ?? null,
        });
      }

      return { added, skipped, enrollments, skippedCandidates };
    },
  );

  fastify.delete(
    "/exams/:examId/enrollments/:enrollmentId",
    {
      preHandler: [
        fastify.authenticateAccount,
        // The path's examId is the durable scope anchor; the handler still
        // verifies enrollment↔exam consistency in-transaction.
        fastify.requireScopedCapability(
          Permission.ExamEnrollmentManage,
          "exam",
          "examId",
          { teacherAccess: "course_assignment_scoped" },
        ),
      ],
      schema: {
        params: enrollmentIdParamsSchema,
        security: cookieAuth,
        "x-role": ["Admin", "Teacher"],
        response: {
          204: z.null(),
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    /** Remove an enrollment from an exam. Only enrollments with status "assigned" can be removed. Returns 404 if not found, 409 if already started. */
    async (request: FastifyRequest, reply: FastifyReply) => {
      const ctx = ensureTargetOrg(getRequestContext(request));
      const { examId, enrollmentId } = request.params as {
        examId: string;
        enrollmentId: string;
      };
      const removalResult = await executeInTransaction(
        fastify.db,
        async (tx) => {
          const txRepo = createEnrollmentRepo(tx);
          const enrollment = await txRepo.findByIdForUpdate(ctx, enrollmentId);
          if (!enrollment || enrollment.examId !== examId) {
            return "not_found" as const;
          }
          if (enrollment.status !== "assigned") {
            return "not_removable" as const;
          }
          if (!(await txRepo.delete(ctx, enrollmentId))) {
            return "not_found" as const;
          }
          await recordAtomicHttpAudit(tx, request, ctx, {
            action: "enrollment.remove",
            targetType: "enrollment",
            targetId: enrollmentId,
            metadata: { examId, candidateId: enrollment.candidateId },
          });
          return "removed" as const;
        },
      );
      if (removalResult === "not_found") {
        return reply
          .code(404)
          .send(buildErrorResponse(request.id, "RESOURCE_NOT_FOUND"));
      }
      if (removalResult === "not_removable") {
        return reply
          .code(409)
          .send(buildErrorResponse(request.id, "ENROLLMENT_NOT_REMOVABLE"));
      }
      return reply.code(204).send();
    },
  );

  /**
   * GET /admin/exams/:examId/candidates/status — Returns the live status of
   * every enrolled candidate for a given exam. Used by the proctor dashboard
   * (P2C-J5) which polls this endpoint every 5 seconds. Admin and Teacher.
   */
  fastify.get(
    "/admin/exams/:examId/candidates/status",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireScopedCapability(
          Permission.ExamEnrollmentManage,
          "exam",
          "examId",
          { teacherAccess: "course_assignment_scoped" },
        ),
      ],
      schema: {
        params: examIdParamsSchema,
        security: cookieAuth,
        "x-role": ["Admin", "Teacher"],
        response: {
          200: CandidateStatusResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const ctx = ensureTargetOrg(getRequestContext(request));
      const { examId } = request.params as { examId: string };
      const examRepo = createExamRepo(fastify.db);
      const exam = (await examRepo.findById(ctx, examId)) as Exam | null;
      if (!exam) {
        return reply
          .code(404)
          .send(buildErrorResponse(request.id, "RESOURCE_NOT_FOUND"));
      }

      const candidates = await buildCandidateStatusItems(
        fastify.db,
        ctx,
        examId,
      );

      return CandidateStatusResponseSchema.parse({
        candidates,
        total: candidates.length,
      });
    },
  );

  /**
   * GET /admin/exams/:examId/admissions — operator visibility over the
   * durable admission queue (#292). READ-ONLY by design: admission is owned
   * by the automatic batch policy derived from the frozen exam flags, and no
   * manual-admit product semantic exists, so there are no operator actions
   * to authorize or audit beyond this scoped view.
   */
  fastify.get(
    "/admin/exams/:examId/admissions",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireScopedCapability(Permission.ExamView, "exam", "examId", {
          teacherAccess: "course_assignment_scoped",
        }),
      ],
      schema: {
        params: examIdParamsSchema,
        security: cookieAuth,
        "x-role": ["Admin", "Teacher"],
        response: {
          200: ExamAdmissionsResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const ctx = ensureTargetOrg(getRequestContext(request));
      const { examId } = request.params as { examId: string };
      const exam = (await createExamRepo(fastify.db).findById(
        ctx,
        examId,
      )) as Exam | null;
      if (!exam) {
        return reply
          .code(404)
          .send(buildErrorResponse(request.id, "RESOURCE_NOT_FOUND"));
      }

      const records = await createExamAdmissionRepo(fastify.db).listByExam(
        ctx,
        ctx.organizationId,
        examId,
      );
      const items = deriveAdmissionViews(records).map((item) => ({
        candidateId: item.candidateId,
        status: item.state,
        position: item.position,
        joinedAt: item.joinedAt.toISOString(),
        admittedAt: item.admittedAt?.toISOString() ?? null,
        consumedAt: item.consumedAt?.toISOString() ?? null,
        consumedAttemptId: item.consumedAttemptId,
        canceledAt: item.canceledAt?.toISOString() ?? null,
      }));

      return ExamAdmissionsResponseSchema.parse({
        examId,
        batchSize: exam.controlFlags.batchSize,
        batchIntervalSeconds: exam.controlFlags.batchInterval,
        items,
      });
    },
  );
};

/**
 * Zod types every optional output field as `T | undefined`, but the narrowed
 * repo update input is compiled with `exactOptionalPropertyTypes` — a key is
 * acceptable only when it carries a real value. A JSON request body never
 * materializes explicit `undefined` entries, so dropping them is a pure
 * narrowing of the same runtime patch value ahead of the field-wise
 * `ExamUpdateInput` construction.
 */
type DefinedPatchEntries<T> = {
  [K in keyof T]: Exclude<T[K], undefined>;
};

/**
 * Strips `undefined`-valued entries from a parsed PATCH body (see
 * {@link DefinedPatchEntries}). `null` survives: on nullish wire fields it is
 * explicit business semantics, never absence.
 */
function definedPatchEntries<T extends Record<string, unknown>>(
  source: T,
): DefinedPatchEntries<T> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined) out[key] = value;
  }
  return out as DefinedPatchEntries<T>;
}

/**
 * Key-order-insensitive JSON serialization: PostgreSQL jsonb canonicalizes
 * key order (length, then bytes) while zod output keeps schema order, so a
 * naive `JSON.stringify` equality would flag structurally-equal values (e.g.
 * a re-parsed `controlFlags`) as changed.
 */
function stableJsonStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJsonStringify).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const body = Object.keys(record)
      .sort()
      .map(
        (key) => `${JSON.stringify(key)}:${stableJsonStringify(record[key])}`,
      )
      .join(",");
    return `{${body}}`;
  }
  return JSON.stringify(value);
}

/**
 * Returns the subset of request fields whose value differs from the current
 * exam. Fields not present in `data` are ignored. Used to skip no-op PATCH
 * mutations and their audits.
 */
function determineChangedExamFields(
  data: Record<string, unknown>,
  existing: Exam,
): string[] {
  return Object.entries(data)
    .filter(([key, value]) => {
      if (value === undefined) return false;
      const current = (existing as unknown as Record<string, unknown>)[key];
      if (current instanceof Date) {
        return value !== current.toISOString();
      }
      if (
        typeof value === "object" &&
        value !== null &&
        typeof current === "object" &&
        current !== null
      ) {
        return stableJsonStringify(value) !== stableJsonStringify(current);
      }
      return value !== current;
    })
    .map(([key]) => key);
}

export default examRoutes;
