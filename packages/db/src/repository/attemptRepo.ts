import type { Database } from "../types.js";
import { pgNum } from "../types.js";
import {
  examAttempts,
  examAnswerSaveReceipts,
  candidateProfiles,
  users,
  exams,
  courses,
  organizations,
} from "../schema/pg.js";
import {
  createAsyncTenantCrudRepo,
  resolveOptionalOrganizationId,
  type TenantCrudUpdateInput,
} from "./baseRepo.js";
import { resolveOrganizationId } from "./baseRepo.js";
import type { TenantContext } from "../types.js";
import type { RequestContext } from "@exam/domain";
import {
  and,
  eq,
  inArray,
  isNotNull,
  isNull,
  lte,
  or,
  sql,
  type SQL,
} from "drizzle-orm";

type AttemptSelect = typeof examAttempts.$inferSelect;
type CandidateSelect = typeof candidateProfiles.$inferSelect;
type UserSelect = typeof users.$inferSelect;

/**
 * Attempt statuses that can carry a non-finalized attempt. `graded` and
 * `voided` are finalized; `not_started` is intentionally absent because it
 * has no production writer and cannot carry an answered/in-flight attempt.
 * Single source for the unresolved predicate shared by the close/scores/
 * export guards and the exam-list availability projection.
 */
const UNRESOLVED_ATTEMPT_STATUSES = [
  "queued",
  "in_progress",
  "disrupted",
  "submitted",
] as const;

/**
 * Non-lifecycle update input for the `exam_attempts` row (EXSEM-014).
 * `status` and `gradingStatus` are the attempt lifecycle/scoring state:
 * they are written only by the engine command funnel through
 * {@link createAttemptRepo}'s `updateIncludingLifecycleState` seam
 * (ADR-005 lock-reconcile-assert-mutate), never through `update`.
 */
type AttemptUpdateInput = Omit<
  TenantCrudUpdateInput<typeof examAttempts>,
  "status" | "gradingStatus"
>;

/**
 * One SaveAnswer replay receipt row (`exam_answer_save_receipts`, #669).
 * Rows written after the receipt migration carry `answerIdentity` (sha256 hex of the deterministic
 * serialization of the canonical answer); rows backfilled by migration 0044
 * carry the legacy payload in `legacyAnswer` instead — exactly one of the two
 * is present (DB CHECK). The adapter layer derives identity for legacy rows
 * with the same JS authority and never writes it back.
 */
export interface AnswerSaveReceiptRow {
  organizationId: string;
  attemptId: string;
  questionId: string;
  clientSeq: number;
  answerIdentity: string | null;
  legacyAnswer: unknown;
  acceptedVersion: number;
  savedAt: Date;
}

/** Input for appending one new replay receipt (identity representation). */
export interface AppendAnswerSaveReceiptInput {
  attemptId: string;
  questionId: string;
  clientSeq: number;
  answerIdentity: string;
  acceptedVersion: number;
  savedAt: Date;
}

/**
 * Creates the exam attempt repository with CRUD plus lookup methods
 * for finding attempts by enrollment, candidate, and status.
 * @param db - Database instance.
 */
export function createAttemptRepo(db: Database) {
  const repo = createAsyncTenantCrudRepo(db, examAttempts);

  /**
   * Batch-loads attempts by id, scoped to the tenant. Empty input returns [].
   * Used by the result_published recipient composition to avoid an N+1 over
   * enrollments. Returns at most one row per requested id; missing
   * ids are simply absent from the result (no error).
   */
  async function findByIds(
    ctx: TenantContext | RequestContext,
    attemptIds: string[],
  ) {
    if (attemptIds.length === 0) return [];
    const orgId = resolveOrganizationId(ctx);
    const rows = await db
      .select()
      .from(examAttempts)
      .where(
        and(
          eq(examAttempts.organizationId, orgId),
          inArray(examAttempts.id, attemptIds),
        ),
      );
    return rows as (typeof examAttempts.$inferSelect)[];
  }

  /**
   * Shared monotone heartbeat write: `last_activity_at = greatest(old, now)`
   * iff the row is `in_progress` AND every extra caller predicate holds.
   * `updated_at` uses the DB clock (storage stamp); the business instant is
   * the caller's `now`. One implementation for every heartbeat variant so the
   * monotone/status semantics cannot drift.
   */
  async function refreshLastActivityWhere(
    ctx: TenantContext | RequestContext,
    attemptId: string,
    now: Date,
    ...extra: SQL[]
  ): Promise<AttemptSelect | null> {
    const orgId = resolveOrganizationId(ctx);
    const rows = await db
      .update(examAttempts)
      .set({
        // Raw-SQL parameters bypass Drizzle's column Date mapping, so bind
        // the instant as an explicit timestamptz text cast.
        lastActivityAt: sql`greatest(${examAttempts.lastActivityAt}, ${now.toISOString()}::timestamptz)`,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(examAttempts.organizationId, orgId),
          eq(examAttempts.id, attemptId),
          eq(examAttempts.status, "in_progress"),
          ...extra,
        ),
      )
      .returning();
    return (rows[0] as AttemptSelect | undefined) ?? null;
  }

  return {
    ...repo,
    /**
     * EXSEM-014: input excludes the lifecycle columns `status` and
     * `gradingStatus`. Attempt lifecycle transitions and scoring-lifecycle
     * labels run through the engine command funnel
     * (`updateIncludingLifecycleState`). This narrowed override delegates to
     * the base `update` for non-lifecycle fields only.
     */
    update(
      ctx: TenantContext | RequestContext,
      attemptId: string,
      input: AttemptUpdateInput,
    ) {
      return repo.update(ctx, attemptId, input);
    },
    findByIds,
    /**
     * O(1) indexed replay-receipt lookup for ONE (attempt, question,
     * clientSeq) key (#669). The composite PK serves the lookup
     * (org+attempt equality prefix) — replay recognition is bounded by the
     * lookup key, never proportional to the attempt's receipt history. Must
     * be created on the caller's transaction handle so the read participates
     * in the SaveAnswer protocol commit.
     */
    async findAnswerReceiptByKey(
      ctx: TenantContext | RequestContext,
      attemptId: string,
      questionId: string,
      clientSeq: number,
    ): Promise<AnswerSaveReceiptRow | null> {
      const orgId = resolveOrganizationId(ctx);
      const rows = await db
        .select()
        .from(examAnswerSaveReceipts)
        .where(
          and(
            eq(examAnswerSaveReceipts.organizationId, orgId),
            eq(examAnswerSaveReceipts.attemptId, attemptId),
            eq(examAnswerSaveReceipts.questionId, questionId),
            eq(examAnswerSaveReceipts.clientSeq, clientSeq),
          ),
        )
        .limit(1);
      return (rows[0] as AnswerSaveReceiptRow | undefined) ?? null;
    },
    /**
     * Highest accepted clientSeq per question for one attempt (#669 Phase
     * D2): the candidate take-snapshot projection restores the client's
     * next-clientSeq bookkeeping from this after a reload. MAX (not
     * "latest accepted") so restored+1 cannot collide with ANY accepted
     * receipt; identical to the previous inline-derived value for the supported
     * monotonic client (ADR-012). Served by the composite PK's org+attempt
     * prefix; empty map when the attempt has no receipts.
     */
    async findMaxClientSeqByQuestion(
      ctx: TenantContext | RequestContext,
      attemptId: string,
    ): Promise<Map<string, number>> {
      const orgId = resolveOrganizationId(ctx);
      const rows = await db
        .select({
          questionId: examAnswerSaveReceipts.questionId,
          maxSeq: sql<number>`max(${examAnswerSaveReceipts.clientSeq})::int`,
        })
        .from(examAnswerSaveReceipts)
        .where(
          and(
            eq(examAnswerSaveReceipts.organizationId, orgId),
            eq(examAnswerSaveReceipts.attemptId, attemptId),
          ),
        )
        .groupBy(examAnswerSaveReceipts.questionId);
      return new Map(rows.map((r) => [r.questionId, Number(r.maxSeq)]));
    },

    /**
     * #866 read-only receipt summary for one attempt: count / MAX clientSeq /
     * last server `savedAt` over `exam_answer_save_receipts`. Receipts exist
     * only for ACCEPTED saves — an empty aggregate is "no accepted-save
     * receipts", never "never saved". Served by the (org, attempt) PK prefix
     * (same query shape as findMaxClientSeqByQuestion); no new index, no
     * content, no per-question breakdown (deliberately weak evidence).
     */
    async summarizeSaveReceipts(
      ctx: TenantContext | RequestContext,
      attemptId: string,
    ): Promise<{
      receiptCount: number;
      maxClientSeq: number | null;
      lastSavedAt: Date | null;
    }> {
      const orgId = resolveOrganizationId(ctx);
      const rows = await db
        .select({
          receiptCount: sql<number>`count(*)::int`,
          maxClientSeq: sql<
            number | null
          >`max(${examAnswerSaveReceipts.clientSeq})`,
          lastSavedAt: sql<Date | null>`max(${examAnswerSaveReceipts.savedAt})`,
        })
        .from(examAnswerSaveReceipts)
        .where(
          and(
            eq(examAnswerSaveReceipts.organizationId, orgId),
            eq(examAnswerSaveReceipts.attemptId, attemptId),
          ),
        );
      const row = rows[0];
      // Raw-SQL aggregates bypass the column-level `mode: "date"` mapping —
      // the driver may hand back the timestamptz as a string; normalize so
      // callers always get a Date (or null when no receipts exist).
      const lastSavedAt =
        row?.lastSavedAt === null || row?.lastSavedAt === undefined
          ? null
          : new Date(row.lastSavedAt as unknown as string | Date);
      return {
        receiptCount: Number(row?.receiptCount ?? 0),
        maxClientSeq:
          row?.maxClientSeq === null || row?.maxClientSeq === undefined
            ? null
            : Number(row.maxClientSeq),
        lastSavedAt,
      };
    },
    /**
     * Appends one immutable replay receipt. Called inside the SaveAnswer
     * transaction so receipt creation and the accepted answers write commit
     * atomically; the composite PK rejects a duplicate replay key (one key →
     * at most one accepted canonical identity) at the database.
     */
    async appendAnswerSaveReceipt(
      ctx: TenantContext | RequestContext,
      receipt: AppendAnswerSaveReceiptInput,
    ): Promise<void> {
      const orgId = resolveOrganizationId(ctx);
      await db.insert(examAnswerSaveReceipts).values({
        organizationId: orgId,
        attemptId: receipt.attemptId,
        questionId: receipt.questionId,
        clientSeq: receipt.clientSeq,
        answerIdentity: receipt.answerIdentity,
        legacyAnswer: null,
        acceptedVersion: receipt.acceptedVersion,
        savedAt: receipt.savedAt,
      });
    },
    /**
     * Batch-loads own-attempt ownership chains for multiple attempt ids.
     * Returns a Map<attemptId, { ownerUserId, examId }> for attempts where
     * the actor is the owning candidate. Missing or unowned attempts are
     * absent from the map (fail closed — same semantics as
     * findOwnAttemptChain returning null).
     *
     * O(1) DB round trips regardless of batch size.
     */
    async findOwnAttemptChains(
      ctx: TenantContext | RequestContext,
      attemptIds: string[],
    ): Promise<
      Map<string, { ownerUserId: string | null; examId: string | null }>
    > {
      if (attemptIds.length === 0) return new Map();
      const orgId = resolveOrganizationId(ctx);
      const rows = await db
        .select({
          attemptId: examAttempts.id,
          ownerUserId: candidateProfiles.userId,
          linkedExamId: examAttempts.examId,
          examId: exams.id,
        })
        .from(examAttempts)
        .leftJoin(
          candidateProfiles,
          eq(examAttempts.candidateId, candidateProfiles.id),
        )
        .leftJoin(exams, eq(examAttempts.examId, exams.id))
        .where(
          and(
            eq(examAttempts.organizationId, orgId),
            inArray(examAttempts.id, attemptIds),
          ),
        );
      const result = new Map<
        string,
        { ownerUserId: string | null; examId: string | null }
      >();
      for (const row of rows) {
        result.set(row.attemptId, {
          ownerUserId: row.ownerUserId ?? null,
          examId: row.examId ?? null,
        });
      }
      return result;
    },
    async findAuthorizationChain(
      ctx: TenantContext | RequestContext,
      attemptId: string,
    ) {
      const orgId = resolveOrganizationId(ctx);
      const rows = await db
        .select({
          attemptId: examAttempts.id,
          attemptOrganizationId: examAttempts.organizationId,
          linkedExamId: examAttempts.examId,
          examId: exams.id,
          examOrganizationId: exams.organizationId,
          linkedCourseId: exams.courseId,
          courseId: courses.id,
          courseOrganizationId: courses.organizationId,
          organizationId: organizations.id,
        })
        .from(examAttempts)
        .leftJoin(exams, eq(examAttempts.examId, exams.id))
        .leftJoin(courses, eq(exams.courseId, courses.id))
        .leftJoin(organizations, eq(courses.organizationId, organizations.id))
        .where(
          and(
            eq(examAttempts.organizationId, orgId),
            eq(examAttempts.id, attemptId),
          ),
        )
        .limit(1);
      return rows[0] ?? null;
    },
    /**
     * Score-authorization ownership chain (RBAC-SCOPED-AUTHORIZATION-CORRECTIVE-1).
     *
     * Extends {@link findAuthorizationChain} with the attempt's candidate +
     * candidate-user identity, so the score capability preHandler can arbitrate
     * `score.own.view` (requires `attempt.candidateProfile.userId === actorId`)
     * vs `score.all.view` (org-scoped, any attempt) without role-name branching.
     *
     * Source of truth per ADR §Resource Resolver Matrix: `score → attempt →
     * candidate + exam`; the ownership fact is `candidateProfiles.userId`.
     */
    async findScoreOwnershipChain(
      ctx: TenantContext | RequestContext,
      attemptId: string,
    ) {
      const orgId = resolveOrganizationId(ctx);
      const rows = await db
        .select({
          attemptId: examAttempts.id,
          attemptOrganizationId: examAttempts.organizationId,
          candidateId: examAttempts.candidateId,
          ownerUserId: candidateProfiles.userId,
          linkedExamId: examAttempts.examId,
          examId: exams.id,
          examOrganizationId: exams.organizationId,
          linkedCourseId: exams.courseId,
          courseId: courses.id,
          courseOrganizationId: courses.organizationId,
          organizationId: organizations.id,
        })
        .from(examAttempts)
        .leftJoin(
          candidateProfiles,
          eq(examAttempts.candidateId, candidateProfiles.id),
        )
        .leftJoin(exams, eq(examAttempts.examId, exams.id))
        .leftJoin(courses, eq(exams.courseId, courses.id))
        .leftJoin(organizations, eq(courses.organizationId, organizations.id))
        .where(
          and(
            eq(examAttempts.organizationId, orgId),
            eq(examAttempts.id, attemptId),
          ),
        )
        .limit(1);
      return rows[0] ?? null;
    },
    /**
     * Own-attempt ownership chain (archetype C/D).
     *
     * Extends {@link findAuthorizationChain} with the attempt's candidate +
     * candidate-user identity, so the own-attempt capability preHandler can
     * authorize `attempt.candidateProfile.userId === actorId` without role-name
     * branching. Source of truth per ADR-010 §Candidate Own-Scope Policy +
     * §Resource Resolver Matrix: `own_attempt -> attempt -> candidate + exam`;
     * the ownership fact is `candidateProfiles.userId`.
     *
     * The resolver (ownAttemptResolver.ts) validates the chain and org anchor.
     * The capability preHandler (ownAttemptCapability.ts) compares
     * `ownerUserId === ctx.actorId` and maps non-owner to HTTP 404.
     */
    async findOwnAttemptChain(
      ctx: TenantContext | RequestContext,
      attemptId: string,
    ) {
      const orgId = resolveOrganizationId(ctx);
      const rows = await db
        .select({
          attemptId: examAttempts.id,
          attemptOrganizationId: examAttempts.organizationId,
          candidateId: examAttempts.candidateId,
          ownerUserId: candidateProfiles.userId,
          candidateProfileOrganizationId: candidateProfiles.organizationId,
          linkedExamId: examAttempts.examId,
          examId: exams.id,
          examOrganizationId: exams.organizationId,
          linkedCourseId: exams.courseId,
          courseId: courses.id,
          courseOrganizationId: courses.organizationId,
          organizationId: organizations.id,
        })
        .from(examAttempts)
        .leftJoin(
          candidateProfiles,
          eq(examAttempts.candidateId, candidateProfiles.id),
        )
        .leftJoin(exams, eq(examAttempts.examId, exams.id))
        .leftJoin(courses, eq(exams.courseId, courses.id))
        .leftJoin(organizations, eq(courses.organizationId, organizations.id))
        .where(
          and(
            eq(examAttempts.organizationId, orgId),
            eq(examAttempts.id, attemptId),
          ),
        )
        .limit(1);
      return rows[0] ?? null;
    },
    /**
     * Finds an attempt by `id` with `FOR UPDATE` row lock, scoped to the tenant.
     * Used for optimistic concurrency during answer saves and submissions.
     */
    async findByIdForUpdate(
      ctx: TenantContext | RequestContext,
      attemptId: string,
    ): Promise<AttemptSelect | null> {
      const orgId = resolveOrganizationId(ctx);
      const rows = await db
        .select()
        .from(examAttempts)
        .for("update")
        .where(
          and(
            eq(examAttempts.organizationId, orgId),
            eq(examAttempts.id, attemptId),
          ),
        );
      return (rows[0] as AttemptSelect | undefined) ?? null;
    },
    /**
     * Atomic status-qualified heartbeat write (ADR-013 §4 scanner/heartbeat
     * serialization). Updates `last_activity_at` (and `updated_at`) iff the
     * row is still `in_progress`, returning the updated row or null when zero
     * rows matched. This is the write-time predicate that closes the
     * heartbeat/scanner TOCTOU: a `disrupted` or terminal row updates zero
     * rows and cannot produce heartbeat success or mutate `lastActivityAt`.
     *
     * The caller-supplied `now` is the single ADR-006 business-time sample
     * for the heartbeat; `updated_at` uses the DB `now()` so the row's
     * storage stamp is independent of the business clock.
     *
     * INVARIANT: `last_activity_at` is monotone non-decreasing — the stored
     * fact is the high-water mark of captured instants. Two heartbeats can
     * commit out of capture order (a delayed request), and a backward host
     * clock step must not regress the fact either; either regression would be
     * read by the scanner's staleness decision (`markDisrupted`) as real
     * inactivity and could disrupt a live client.
     */
    async refreshLastActivityIfInProgress(
      ctx: TenantContext | RequestContext,
      attemptId: string,
      now: Date,
    ): Promise<AttemptSelect | null> {
      return refreshLastActivityWhere(ctx, attemptId, now);
    },
    /**
     * Heartbeat under the CURRENT answer-lease holder proof (ADR-030 D8).
     * ONE conditional UPDATE: the generation predicate lives in the SAME
     * statement as org/id/status, and the active lease row must carry the
     * presented token digest, the attempt's current generation AND be
     * unexpired at this operation's `now` — the same liveness definition the
     * lease guard's holder decision uses (`expiresAt > now`), so an expired
     * lease cannot keep the activity clock running past its own boundary.
     * Zero rows means terminal status, a stale/superseded/expired token, or
     * a generation move — the caller classifies those from an already-passed
     * ownership premise; it never issues a read-then-write pair to decide
     * the heartbeat.
     */
    async refreshLastActivityIfInProgressAndHolder(
      ctx: TenantContext | RequestContext,
      attemptId: string,
      now: Date,
      tokenDigest: string,
    ): Promise<AttemptSelect | null> {
      return refreshLastActivityWhere(
        ctx,
        attemptId,
        now,
        sql`EXISTS (
          SELECT 1 FROM "attempt_leases" l
          WHERE l."organization_id" = ${examAttempts.organizationId}
            AND l."attempt_id" = ${examAttempts.id}
            AND l."revoked_at" IS NULL
            AND l."superseded_at" IS NULL
            AND l."token_digest" = ${tokenDigest}
            AND l."generation" = ${examAttempts.leaseGeneration}
            AND l."expires_at" > ${now.toISOString()}::timestamptz
        )`,
      );
    },
    /**
     * Heartbeat at an explicit generation with no token predicate. Reserved
     * for the generation-0 same-session bootstrap and the pre-lease
     * first-request mint path, both of which have ALREADY proven the holder
     * under the Attempt row lock; the conditional UPDATE still carries the
     * generation so a concurrent advance cannot be acknowledged as current.
     */
    async refreshLastActivityIfInProgressAtGeneration(
      ctx: TenantContext | RequestContext,
      attemptId: string,
      now: Date,
      generation: number,
    ): Promise<AttemptSelect | null> {
      return refreshLastActivityWhere(
        ctx,
        attemptId,
        now,
        eq(examAttempts.leaseGeneration, generation),
      );
    },
    /**
     * Finds the most recent active attempt (in_progress or disrupted) for a
     * given enrollment, scoped to the tenant.
     */
    async findActiveByEnrollment(
      ctx: TenantContext | RequestContext,
      enrollmentId: string,
    ): Promise<AttemptSelect | null> {
      const orgId = resolveOptionalOrganizationId(ctx);
      const rows = await db
        .select()
        .from(examAttempts)
        .for("update")
        .where(
          and(
            eq(examAttempts.organizationId, orgId),
            eq(examAttempts.enrollmentId, enrollmentId),
            inArray(examAttempts.status, ["in_progress", "disrupted"]),
          ),
        );
      return (rows[0] as AttemptSelect | undefined) ?? null;
    },
    /**
     * Finds an attempt by enrollment ID and attempt number, scoped to the tenant.
     */
    async findByEnrollmentAndAttemptNo(
      ctx: TenantContext | RequestContext,
      enrollmentId: string,
      attemptNo: number,
    ): Promise<AttemptSelect | null> {
      const orgId = resolveOptionalOrganizationId(ctx);
      const rows = await db
        .select()
        .from(examAttempts)
        .where(
          and(
            eq(examAttempts.organizationId, orgId),
            eq(examAttempts.enrollmentId, enrollmentId),
            eq(examAttempts.attemptNo, attemptNo),
          ),
        );
      return (rows[0] as AttemptSelect | undefined) ?? null;
    },
    /**
     * Finds all attempts for a given exam and candidate, scoped to the tenant.
     */
    async findByExamAndCandidate(
      ctx: TenantContext | RequestContext,
      examId: string,
      candidateId: string,
    ): Promise<AttemptSelect[]> {
      const orgId = resolveOptionalOrganizationId(ctx);
      return (await db
        .select()
        .from(examAttempts)
        .where(
          and(
            eq(examAttempts.organizationId, orgId),
            eq(examAttempts.examId, examId),
            eq(examAttempts.candidateId, candidateId),
          ),
        )) as AttemptSelect[];
    },
    /**
     * Finds a specific attempt by ID and candidate profile ID, scoped to the tenant.
     */
    async findByIdAndCandidate(
      ctx: TenantContext | RequestContext,
      attemptId: string,
      candidateId: string,
    ): Promise<AttemptSelect | null> {
      const orgId = resolveOptionalOrganizationId(ctx);
      const rows = await db
        .select()
        .from(examAttempts)
        .where(
          and(
            eq(examAttempts.organizationId, orgId),
            eq(examAttempts.id, attemptId),
            eq(examAttempts.candidateId, candidateId),
          ),
        );
      return (rows[0] as AttemptSelect | undefined) ?? null;
    },
    /**
     * Finds the most recent active attempt (in_progress or disrupted) for a
     * specific exam and candidate, scoped to the tenant.
     */
    async findActiveByExamAndCandidate(
      ctx: TenantContext | RequestContext,
      examId: string,
      candidateId: string,
    ): Promise<AttemptSelect | null> {
      const orgId = resolveOptionalOrganizationId(ctx);
      const rows = await db
        .select()
        .from(examAttempts)
        .where(
          and(
            eq(examAttempts.organizationId, orgId),
            eq(examAttempts.examId, examId),
            eq(examAttempts.candidateId, candidateId),
            inArray(examAttempts.status, ["in_progress", "disrupted"]),
          ),
        );
      return (rows[0] as AttemptSelect | undefined) ?? null;
    },
    /**
     * Lists all in-progress attempts across the tenant organization.
     * Used by heartbeat scanning and proctoring.
     */
    async listInProgress(
      ctx: TenantContext | RequestContext,
    ): Promise<AttemptSelect[]> {
      const orgId = resolveOptionalOrganizationId(ctx);
      return (await db
        .select()
        .from(examAttempts)
        .where(
          and(
            eq(examAttempts.organizationId, orgId),
            eq(examAttempts.status, "in_progress"),
          ),
        )) as AttemptSelect[];
    },
    /**
     * DEADLINE SCANNER CANDIDATE DISCOVERY (DERIVED, NOT AUTHORITY).
     *
     * Returns in_progress/disrupted attempts that are CANDIDATES for deadline
     * auto-submission. The predicate mirrors the canonical
     * `computeEffectiveDeadline` expiry decision EXACTLY over the full
     * scanner-eligible domain (reachable + defensive NULL):
     *
     *   exam.closeAt <= now
     *   OR
     *   (attempt.deadlineAt IS NOT NULL AND attempt.deadlineAt <= now)
     *
     * REACHABILITY BOUNDARY: the `exam.closeAt <= now` arm is the DEFENSIVE
     * recovery coverage for schema-admissible NULL `deadlineAt` rows — NOT
     * evidence of a timing mode in which active attempts normally carry a NULL
     * deadline. The reachable-domain invariant (ACTIVE-DEADLINE-001) is that
     * every protocol-reachable active attempt has a non-null `deadlineAt`;
     * ordinary production always writes one at attempt creation. Discovery
     * therefore agrees with the canonical `isAttemptDeadlineExpired` seam over
     * BOTH domains so that a legacy / corrupt / historical NULL row whose exam
     * window has closed cannot stay active forever — but that row is a
     * defensive-recovery state, not a valid protocol timing state.
     *
     * The OR-with-exam-closeAt arm also catches an attempt whose per-attempt
     * deadlineAt is still in the future but whose exam window has closed.
     *
     * This query is CANDIDATE DISCOVERY ONLY. The authoritative expiry
     * decision is `isAttemptDeadlineExpired` (exam-engine), re-evaluated by
     * the scanner under `Attempt FOR UPDATE` + authoritative `Exam FOR UPDATE`
     * read. A candidate returned here MUST NOT be auto-submitted without that
     * under-lock recheck (it may have been extended, reconciled, or be a stale
     * snapshot).
     */
    async listDeadlineCandidates(
      ctx: TenantContext | RequestContext,
      before: Date,
    ): Promise<AttemptSelect[]> {
      const orgId = resolveOptionalOrganizationId(ctx);
      const rows = await db
        .select({ attempt: examAttempts })
        .from(examAttempts)
        .innerJoin(exams, eq(examAttempts.examId, exams.id))
        .where(
          and(
            eq(examAttempts.organizationId, orgId),
            inArray(examAttempts.status, ["in_progress", "disrupted"]),
            or(
              lte(exams.closeAt, before),
              and(
                isNotNull(examAttempts.deadlineAt),
                lte(examAttempts.deadlineAt, before),
              ),
            ),
          ),
        );
      return rows.map((r) => r.attempt) as AttemptSelect[];
    },
    /**
     * Lists ALL attempts for a given exam, joined with candidate profiles and
     * users to include candidate name. Unlike listGradedByExam, this returns
     * attempts in ANY status (not just graded). Used by the proctor dashboard
     * status aggregation (P2C-J5).
     *
     * The User link is OPTIONAL: candidate_profiles.user_id is nullable
     * (ADR-030 D2), so an unbound profile projects with
     * `candidateUser: null` (callers render the established placeholder).
     * A BOUND profile whose same-org User does not resolve stays dropped —
     * that is the pre-existing cross-org/corruption contract, not absence.
     */
    async listByExam(ctx: TenantContext | RequestContext, examId: string) {
      const orgId = resolveOptionalOrganizationId(ctx);
      return (await db
        .select({
          attempt: examAttempts,
          candidateProfile: candidateProfiles,
          candidateUser: users,
        })
        .from(examAttempts)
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
        .where(
          and(
            eq(examAttempts.organizationId, orgId),
            eq(examAttempts.examId, examId),
            eq(candidateProfiles.organizationId, orgId),
            // Unbound (user_id NULL) is expected and included; a bound row
            // whose same-org User did not join remains excluded.
            or(isNull(candidateProfiles.userId), isNotNull(users.id)),
          ),
        )) as {
        attempt: AttemptSelect;
        candidateProfile: CandidateSelect;
        candidateUser: UserSelect | null;
      }[];
    },

    /**
     * Lists graded attempts for an exam with optional pass/fail filter,
     * sorting, and pagination. Joins with candidate profiles and users
     * to include candidate name.
     */
    async listGradedByExam(
      ctx: TenantContext | RequestContext,
      examId: string,
      options: {
        passFilter?: "all" | "passed" | "failed";
        sortBy?: "score" | "submittedAt" | "candidateName";
        sortOrder?: "asc" | "desc";
        limit?: number;
        offset?: number;
      } = {},
    ) {
      const orgId = resolveOptionalOrganizationId(ctx);
      let baseWhere = and(
        eq(examAttempts.organizationId, orgId),
        eq(examAttempts.examId, examId),
        eq(examAttempts.status, "graded"),
        isNotNull(examAttempts.score),
        // Same-org predicate on the joined profile (same shape as
        // listByExam): exam_attempts.candidate_id is a global FK, so a
        // caller-org attempt could otherwise project a foreign-org candidate
        // identity. The User predicate lives in the LEFT JOIN ON; the
        // null-tolerant arm keeps unbound profiles visible while still
        // dropping a bound row whose same-org User does not resolve.
        eq(candidateProfiles.organizationId, orgId),
        or(isNull(candidateProfiles.userId), isNotNull(users.id)),
      );

      if (options.passFilter === "passed") {
        baseWhere = and(baseWhere, eq(examAttempts.passed, true));
      } else if (options.passFilter === "failed") {
        baseWhere = and(baseWhere, eq(examAttempts.passed, false));
      }

      type GradedRow = {
        attempt: AttemptSelect;
        candidateProfile: CandidateSelect;
        candidateUser: UserSelect | null;
      };

      const allResults = (await db
        .select({
          attempt: examAttempts,
          candidateProfile: candidateProfiles,
          candidateUser: users,
        })
        .from(examAttempts)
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
        .where(baseWhere)) as GradedRow[];

      return sortAndPaginateGraded(allResults, options);
    },
    /**
     * Returns aggregate statistics (count, avg, max, min, pass rate) for
     * graded attempts on a given exam, scoped to the tenant.
     */
    async getGradedStats(ctx: TenantContext | RequestContext, examId: string) {
      const orgId = resolveOptionalOrganizationId(ctx);
      const baseWhere = and(
        eq(examAttempts.organizationId, orgId),
        eq(examAttempts.examId, examId),
        eq(examAttempts.status, "graded"),
        isNotNull(examAttempts.score),
      );

      type StatsRow = {
        count: number;
        avg: number | null;
        max: number | null;
        min: number | null;
        passed: number | null;
      };

      const rows = await db
        .select({
          count: sql<number>`count(*)`,
          avg: sql<number | null>`avg(${examAttempts.score})`,
          max: sql<number | null>`max(${examAttempts.score})`,
          min: sql<number | null>`min(${examAttempts.score})`,
          passed: sql<
            number | null
          >`sum(case when ${examAttempts.passed} = true then 1 else 0 end)`,
        })
        .from(examAttempts)
        .where(baseWhere);
      return buildStats(rows[0] as StatsRow);
    },
    /**
     * Counts graded attempts for an exam with optional pass/fail filter,
     * scoped to the tenant.
     */
    async countGradedByExam(
      ctx: TenantContext | RequestContext,
      examId: string,
      options: {
        passFilter?: "all" | "passed" | "failed";
      } = {},
    ) {
      const orgId = resolveOptionalOrganizationId(ctx);
      let baseWhere = and(
        eq(examAttempts.organizationId, orgId),
        eq(examAttempts.examId, examId),
        eq(examAttempts.status, "graded"),
        isNotNull(examAttempts.score),
      );

      if (options.passFilter === "passed") {
        baseWhere = and(baseWhere, eq(examAttempts.passed, true));
      } else if (options.passFilter === "failed") {
        baseWhere = and(baseWhere, eq(examAttempts.passed, false));
      }

      const rows = await db
        .select({ count: sql<number>`count(*)` })
        .from(examAttempts)
        .where(baseWhere);
      return pgNum((rows[0] as { count: number }).count);
    },

    /**
     * Counts unresolved (not-yet-finalized) attempts for an exam, scoped to
     * the tenant. Used by the admin close guard (ADR-005 Slice 1 §3.3) and
     * the scores/export guard (§Close & export policy): an exam may not close
     * and results may not be exported while unresolved attempts remain.
     *
     * Unresolved = not in a finalized state (`graded` / `voided`).
     */
    async countUnresolvedByExam(
      ctx: TenantContext | RequestContext,
      examId: string,
    ) {
      const orgId = resolveOptionalOrganizationId(ctx);
      const rows = await db
        .select({ count: sql<number>`count(*)` })
        .from(examAttempts)
        .where(
          and(
            eq(examAttempts.organizationId, orgId),
            eq(examAttempts.examId, examId),
            inArray(examAttempts.status, [...UNRESOLVED_ATTEMPT_STATUSES]),
          ),
        );
      return pgNum((rows[0] as { count: number }).count);
    },

    /**
     * Returns the two counts consumed by the shared admin results-access
     * policy (graded and unresolved attempts) in ONE tenant-scoped query.
     * The exam list needs both to expose `canViewScores` truthfully; issuing
     * a second per-exam count query would double the list's existing count
     * round trip. Predicates mirror countGradedByExam /
     * countUnresolvedByExam exactly.
     */
    async countResultsAvailabilityByExam(
      ctx: TenantContext | RequestContext,
      examId: string,
    ) {
      const orgId = resolveOptionalOrganizationId(ctx);
      const rows = await db
        .select({
          gradedCount: sql<number>`count(*) filter (where ${examAttempts.status} = 'graded' and ${examAttempts.score} is not null)`,
          unresolvedCount: sql<number>`count(*) filter (where ${inArray(
            examAttempts.status,
            [...UNRESOLVED_ATTEMPT_STATUSES],
          )})`,
        })
        .from(examAttempts)
        .where(
          and(
            eq(examAttempts.organizationId, orgId),
            eq(examAttempts.examId, examId),
            // Union of both predicates: keeps the (org, exam, status) index
            // selective and excludes rows that contribute to neither count
            // (`voided`, `not_started`).
            inArray(examAttempts.status, [
              "graded",
              ...UNRESOLVED_ATTEMPT_STATUSES,
            ]),
          ),
        );
      const row = rows[0] as {
        gradedCount: number;
        unresolvedCount: number;
      };
      return {
        gradedCount: pgNum(row.gradedCount),
        unresolvedCount: pgNum(row.unresolvedCount),
      };
    },
  };
}

/** Sorts and paginates joined graded-attempt results in memory. */
function sortAndPaginateGraded(
  allResults: Array<{
    attempt: AttemptSelect;
    candidateProfile: CandidateSelect;
    candidateUser: UserSelect | null;
  }>,
  options: {
    sortBy?: "score" | "submittedAt" | "candidateName";
    sortOrder?: "asc" | "desc";
    limit?: number;
    offset?: number;
  },
) {
  const sortBy = options.sortBy ?? "submittedAt";
  const sortDir = options.sortOrder === "asc" ? 1 : -1;
  allResults.sort((a, b) => {
    if (sortBy === "score") {
      return ((a.attempt.score ?? 0) - (b.attempt.score ?? 0)) * sortDir;
    }
    if (sortBy === "candidateName") {
      // Unbound profiles have no account name; the established placeholder
      // keeps the ordering deterministic and total.
      return (
        (a.candidateUser?.name ?? "-").localeCompare(
          b.candidateUser?.name ?? "-",
        ) * sortDir
      );
    }
    const aTime = a.attempt.submittedAt?.getTime() ?? 0;
    const bTime = b.attempt.submittedAt?.getTime() ?? 0;
    return (aTime - bTime) * sortDir;
  });

  const offset = options.offset ?? 0;
  const limit = options.limit;
  if (limit != null) {
    return allResults.slice(offset, offset + limit);
  }
  return allResults.slice(offset);
}

/** Builds a stats summary from raw aggregate query results. */
function buildStats(result: {
  count: number;
  avg: number | null;
  max: number | null;
  min: number | null;
  passed: number | null;
}) {
  const count = pgNum(result.count);
  const passed = pgNum(result.passed);
  const built = {
    totalGraded: count,
    averageScore: pgNum(result.avg),
    maxScore: pgNum(result.max),
    minScore: pgNum(result.min),
    passRate: count > 0 ? passed / count : 0,
  };
  return built;
}
