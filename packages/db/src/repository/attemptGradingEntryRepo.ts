import type { Database } from "../types.js";
import {
  attemptGradingEntries,
  examAttempts,
  exams,
  candidateProfiles,
  users,
} from "../schema/pg.js";
import {
  createAsyncTenantCrudRepo,
  resolveOrganizationId,
} from "./baseRepo.js";
import type { TenantContext } from "../types.js";
import type {
  AttemptGradingEntry,
  GradingEntryMode,
  GradingEntryStatus,
  RequestContext,
} from "@exam/domain";
import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";

type AttemptGradingEntrySelect = (typeof attemptGradingEntries)["$inferSelect"];

/**
 * Tenant-eligibility conditions shared by listPendingManualQueue and
 * countPendingManualQueue: both methods MUST address the same row set —
 * the driving grading entry, the attempt, and the exam/profile/user
 * identity chain must ALL belong to the caller org. The links
 * (attempt_grading_entries.attempt_id, exam_attempts.exam_id,
 * exam_attempts.candidate_id, candidate_profiles.user_id) are global FKs,
 * so org-scoping the driving table alone can neither stop a foreign-org
 * attempt row from being projected nor keep the pagination total in sync
 * with rows the list's identity joins drop.
 *
 * The User link is OPTIONAL (candidate_profiles.user_id nullable, ADR-030
 * D2), so the same-org User predicate lives in the LEFT JOIN ON (a NULL
 * `users.organization_id` would otherwise drop unbound rows). The
 * null-tolerant arm below keeps an unbound profile visible while still
 * dropping a BOUND profile whose same-org User does not resolve — the
 * pre-existing cross-org projection contract.
 */
function pendingManualQueueEligibility(orgId: string) {
  return [
    eq(attemptGradingEntries.organizationId, orgId),
    eq(attemptGradingEntries.gradingMode, "manual" as GradingEntryMode),
    eq(attemptGradingEntries.status, "pending_manual" as GradingEntryStatus),
    eq(examAttempts.organizationId, orgId),
    eq(exams.organizationId, orgId),
    eq(candidateProfiles.organizationId, orgId),
    or(isNull(candidateProfiles.userId), isNotNull(users.id)),
  ];
}

/**
 * examId / examIds scope filter shared by the pending-manual queue
 * queries so list and count always apply the SAME filter (the grading
 * queue route contract: pagination totals agree). Empty examIds is the
 * zero-rows contract, never "no filter" (explicit `false` beats any
 * driver quirk around `IN ()`).
 */
function examScopeConditions(options: { examId?: string; examIds?: string[] }) {
  const conditions = [];
  if (options.examId) {
    conditions.push(eq(examAttempts.examId, options.examId));
  }
  if (options.examIds) {
    if (options.examIds.length === 0) {
      conditions.push(sql`false`);
    } else {
      conditions.push(inArray(examAttempts.examId, options.examIds));
    }
  }
  return conditions;
}

/**
 * Input shape for bulk-inserting grading workset entries at submit-freeze
 * time. One entry per frozen question.
 */
export interface AttemptGradingEntryBulkInsertInput {
  attemptId: string;
  questionId: string;
  gradingMode: GradingEntryMode;
  status: GradingEntryStatus;
  maxScore: number;
  earnedScore: number | null;
  candidateAnswer: unknown;
  standardAnswer: unknown;
  correct: boolean | null;
}

/**
 * Input shape for updating a manual grading entry from pending_manual to
 * completed_manual.
 */
export interface ManualScoreUpdateInput {
  attemptId: string;
  questionId: string;
  earnedScore: number;
  maxScore: number;
  comment: string;
  gradedBy: string;
  gradedAt: Date;
  now: Date;
}

/**
 * Creates the attempt-grading-entry repository. This is the single
 * durable grading truth surface. All grading queue, manual scoring, and
 * terminal aggregation reads/writes flow through here.
 *
 * Every method receives a tenant context and is scoped to `organizationId`.
 */
export function createAttemptGradingEntryRepo(db: Database) {
  const repo = createAsyncTenantCrudRepo(db, attemptGradingEntries);

  return {
    findById: repo.findById,

    /**
     * Lists all grading entries for an attempt, scoped to the tenant.
     * Ordered by `questionId` for deterministic aggregation.
     */
    async findByAttempt(
      ctx: TenantContext | RequestContext,
      attemptId: string,
    ): Promise<AttemptGradingEntrySelect[]> {
      const orgId = resolveOrganizationId(ctx);
      return db
        .select()
        .from(attemptGradingEntries)
        .where(
          and(
            eq(attemptGradingEntries.organizationId, orgId),
            eq(attemptGradingEntries.attemptId, attemptId),
          ),
        )
        .orderBy(asc(attemptGradingEntries.questionId));
    },

    /**
     * Finds the single grading entry for a given attempt + question, scoped
     * to the tenant. Returns null when no entry exists.
     */
    async findByAttemptAndQuestion(
      ctx: TenantContext | RequestContext,
      attemptId: string,
      questionId: string,
    ): Promise<AttemptGradingEntrySelect | null> {
      const orgId = resolveOrganizationId(ctx);
      const rows = await db
        .select()
        .from(attemptGradingEntries)
        .where(
          and(
            eq(attemptGradingEntries.organizationId, orgId),
            eq(attemptGradingEntries.attemptId, attemptId),
            eq(attemptGradingEntries.questionId, questionId),
          ),
        );
      return (rows[0] as AttemptGradingEntrySelect | undefined) ?? null;
    },

    /**
     * Bulk-inserts the materialized grading workset for an attempt at
     * submit-freeze time. Exactly one entry per frozen question. Must be
     * called inside the submit transaction holding the attempt row lock.
     *
     * Throws on unique-constraint violation if entries already exist for
     * this attempt (retry must not duplicate work — the caller checks for
     * existing entries first or wraps in a transaction that has already
     * verified the attempt is not yet submitted).
     */
    async bulkCreate(
      ctx: TenantContext | RequestContext,
      inputs: AttemptGradingEntryBulkInsertInput[],
    ): Promise<AttemptGradingEntrySelect[]> {
      if (inputs.length === 0) return [];
      const orgId = resolveOrganizationId(ctx);
      const rows = inputs.map((input) => ({
        id: randomUUID(),
        organizationId: orgId,
        attemptId: input.attemptId,
        questionId: input.questionId,
        gradingMode: input.gradingMode,
        status: input.status,
        maxScore: input.maxScore,
        earnedScore: input.earnedScore,
        candidateAnswer: input.candidateAnswer,
        standardAnswer: input.standardAnswer,
        correct: input.correct,
        comment: "",
        gradedBy: null,
        gradedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      }));
      const inserted = await db
        .insert(attemptGradingEntries)
        .values(rows)
        .returning();
      return inserted as AttemptGradingEntrySelect[];
    },

    /**
     * Updates a pending_manual entry to completed_manual with the grader's
     * awarded score, comment, and identity. Targets exactly one row by the
     * unique (attemptId, questionId) constraint, scoped to the tenant. Must be
     * called inside a transaction holding the attempt row lock.
     *
     * Authoritative manual-score write path: the manual grading command reads
     * the entry first (fail-closed when missing, reject when gradingMode !=
     * manual, reject when status != pending_manual) and then calls this to
     * UPDATE the SAME entry. No second row is ever created. The command
     * guarantees the entry is pending when this is called.
     *
     * Defense-in-depth: the WHERE clause additionally constrains
     * `grading_mode = 'manual'` AND `status = 'pending_manual'`. The engine
     * guard remains the primary state-machine authority, but the SQL layer now
     * refuses to overwrite a `completed_manual` entry or complete an `auto`
     * entry even if the engine guard were ever bypassed. A non-matching UPDATE
     * returns null (no rows touched); the engine fails closed on null.
     */
    async completeManualEntry(
      ctx: TenantContext | RequestContext,
      input: ManualScoreUpdateInput,
    ): Promise<AttemptGradingEntrySelect | null> {
      const orgId = resolveOrganizationId(ctx);
      const updated = await db
        .update(attemptGradingEntries)
        .set({
          status: "completed_manual" as GradingEntryStatus,
          earnedScore: input.earnedScore,
          correct: input.earnedScore >= input.maxScore,
          comment: input.comment,
          gradedBy: input.gradedBy,
          gradedAt: input.gradedAt,
          updatedAt: input.now,
        })
        .where(
          and(
            eq(attemptGradingEntries.organizationId, orgId),
            eq(attemptGradingEntries.attemptId, input.attemptId),
            eq(attemptGradingEntries.questionId, input.questionId),
            eq(attemptGradingEntries.gradingMode, "manual" as GradingEntryMode),
            eq(
              attemptGradingEntries.status,
              "pending_manual" as GradingEntryStatus,
            ),
          ),
        )
        .returning();
      return (updated[0] as AttemptGradingEntrySelect | undefined) ?? null;
    },

    /**
     * Counts the remaining pending_manual manual-mode entries for an attempt,
     * scoped to the tenant. The manual grading command uses this to detect
     * terminal completion (when the last manual question is scored).
     */
    async countPendingManualForAttempt(
      ctx: TenantContext | RequestContext,
      attemptId: string,
    ): Promise<number> {
      const orgId = resolveOrganizationId(ctx);
      const rows = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(attemptGradingEntries)
        .where(
          and(
            eq(attemptGradingEntries.organizationId, orgId),
            eq(attemptGradingEntries.attemptId, attemptId),
            eq(attemptGradingEntries.gradingMode, "manual" as GradingEntryMode),
            eq(
              attemptGradingEntries.status,
              "pending_manual" as GradingEntryStatus,
            ),
          ),
        );
      return Number((rows[0] as { count: number } | undefined)?.count ?? 0);
    },

    /**
     * Lists attempts that have at least one pending_manual grading entry,
     * joining with exam/candidate/user for the queue view. The work items
     * themselves are durable rows in `attempt_grading_entries`; this query
     * groups them by attempt for the API response.
     *
     * Scoped to the tenant: only attempts whose own row AND identity chain
     * (exam/profile/user) all resolve in the caller org are eligible —
     * see {@link pendingManualQueueEligibility}. Optionally filtered to
     * one exam or an assigned-exam scope.
     */
    async listPendingManualQueue(
      ctx: TenantContext | RequestContext,
      options: {
        examId?: string;
        /** Assigned-exam scope filter. Empty array = assigned to
         * nothing → zero rows BY CONTRACT (applied BEFORE pagination). */
        examIds?: string[];
        limit?: number;
        offset?: number;
      } = {},
    ) {
      const orgId = resolveOrganizationId(ctx);
      const conditions = [
        ...pendingManualQueueEligibility(orgId),
        ...examScopeConditions(options),
      ];

      const baseQuery = db
        .select({
          attempt: examAttempts,
          exam: exams,
          candidateProfile: candidateProfiles,
          candidateUser: users,
          pendingCount: sql<number>`count(${attemptGradingEntries.id})::int`,
        })
        .from(attemptGradingEntries)
        .innerJoin(
          examAttempts,
          eq(attemptGradingEntries.attemptId, examAttempts.id),
        )
        .innerJoin(exams, eq(examAttempts.examId, exams.id))
        .innerJoin(
          candidateProfiles,
          eq(examAttempts.candidateId, candidateProfiles.id),
        )
        .leftJoin(
          users,
          and(
            eq(candidateProfiles.userId, users.id),
            eq(users.organizationId, orgId),
          ),
        )
        .where(and(...conditions))
        .groupBy(examAttempts.id, exams.id, candidateProfiles.id, users.id)
        .orderBy(examAttempts.submittedAt);

      const rows = options.limit
        ? await baseQuery.limit(options.limit).offset(options.offset ?? 0)
        : await baseQuery.offset(options.offset ?? 0);
      return rows as Array<{
        attempt: (typeof examAttempts)["$inferSelect"];
        exam: (typeof exams)["$inferSelect"];
        candidateProfile: (typeof candidateProfiles)["$inferSelect"];
        candidateUser: (typeof users)["$inferSelect"] | null;
        pendingCount: number;
      }>;
    },

    /**
     * Counts distinct attempts that have at least one pending_manual grading
     * entry, scoped to the tenant; optionally filtered to one exam or an
     * assigned-exam scope. This is the pagination total for
     * listPendingManualQueue, so it joins the same identity chain and
     * applies the same shared eligibility + scope conditions — the two
     * methods MUST address the same tenant-eligible row set.
     */
    async countPendingManualQueue(
      ctx: TenantContext | RequestContext,
      options: {
        examId?: string;
        /** Assigned-exam scope filter. Empty array = zero total
         * BY CONTRACT — list and count MUST agree on the same filter. */
        examIds?: string[];
      } = {},
    ): Promise<number> {
      const orgId = resolveOrganizationId(ctx);
      const conditions = [
        ...pendingManualQueueEligibility(orgId),
        ...examScopeConditions(options),
      ];
      const rows = await db
        .select({
          count: sql<number>`count(DISTINCT ${attemptGradingEntries.attemptId})`,
        })
        .from(attemptGradingEntries)
        .innerJoin(
          examAttempts,
          eq(attemptGradingEntries.attemptId, examAttempts.id),
        )
        // Identity joins exist solely so the shared eligibility
        // predicates address the same rows the list projects; the FKs
        // guarantee these rows exist. The User link is the one optional
        // edge (nullable user_id) and carries its same-org predicate in ON.
        .innerJoin(exams, eq(examAttempts.examId, exams.id))
        .innerJoin(
          candidateProfiles,
          eq(examAttempts.candidateId, candidateProfiles.id),
        )
        .leftJoin(
          users,
          and(
            eq(candidateProfiles.userId, users.id),
            eq(users.organizationId, orgId),
          ),
        )
        .where(and(...conditions));
      return Number((rows[0] as { count: number }).count);
    },
  };
}

/** Type guard: narrows a DB row to the domain {@link AttemptGradingEntry}. */
export function toDomainEntry(
  row: AttemptGradingEntrySelect,
): AttemptGradingEntry {
  return {
    id: row.id,
    organizationId: row.organizationId,
    attemptId: row.attemptId,
    questionId: row.questionId,
    gradingMode: row.gradingMode as GradingEntryMode,
    status: row.status as GradingEntryStatus,
    maxScore: row.maxScore,
    earnedScore: row.earnedScore,
    candidateAnswer: row.candidateAnswer,
    standardAnswer: row.standardAnswer,
    correct: row.correct,
    comment: row.comment,
    gradedBy: row.gradedBy,
    gradedAt: row.gradedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}
