import type { Database } from "../types.js";
import {
  candidateProfiles,
  courses,
  examEnrollments,
  examProctorAssignments,
  exams,
  organizations,
} from "../schema/pg.js";
import {
  createAsyncTenantCrudRepo,
  resolveOrganizationId,
  type TenantCrudUpdateInput,
} from "./baseRepo.js";
import type { TenantContext } from "../types.js";
import type { ExamStatus, RequestContext } from "@exam/domain";
import { and, asc, count, eq, exists, inArray, sql } from "drizzle-orm";

type ExamSelect = typeof exams.$inferSelect;

/**
 * Non-lifecycle update input for the `exams` row (EXSEM-014). `status` is
 * the exam lifecycle state: it is written only by the engine command funnel
 * through {@link createExamRepo}'s `updateIncludingLifecycleState` seam
 * (ADR-005 lock-reconcile-assert-mutate), never through `update`.
 */
export type ExamUpdateInput = Omit<
  TenantCrudUpdateInput<typeof exams>,
  "status" | "gradingStatus"
>;

/** Filter options for listing exams with DB-level filtering. */
export interface ExamListFilters {
  /**
   * Status OR-filter applied in SQL BEFORE limit/offset and the total count.
   * Absent → no status filter (legacy listing semantics).
   */
  statuses?: ExamStatus[];
  /**
   * Restrict the listing to these course ids (LIST scope filter).
   * Applied in SQL BEFORE limit/offset and the total count. An EMPTY array
   * yields `{ items: [], total: 0 }` by contract (never unfiltered).
   */
  courseIds?: string[];
}

/**
 * Creates the tenant-scoped repository for the `exams` table. Extends the
 * generic CRUD repo with a row-locked lookup used by admin operations.
 */
export function createExamRepo(db: Database) {
  const repo = createAsyncTenantCrudRepo(db, exams);

  return {
    ...repo,
    /**
     * EXSEM-014: input excludes the lifecycle column `status`. Lifecycle
     * transitions run through the engine command funnel
     * (`updateIncludingLifecycleState`), which owns the ADR-005
     * lock-reconcile-assert-mutate protocol. This narrowed override delegates
     * to the base `update` for non-lifecycle fields only.
     */
    update(
      ctx: TenantContext | RequestContext,
      examId: string,
      input: ExamUpdateInput,
    ) {
      return repo.update(ctx, examId, input);
    },
    /**
     * Proctor-discoverable exams (J4-I1B, ADR-015 §8). Admin callers list all
     * in-org exams; when `assignedProctorUserId` is provided the query filters
     * to exams with an ACTIVE Proctor-to-Exam assignment for that user — the
     * enforcement lives in the backend query (never UI-only filtering).
     */
    async listProctorDiscoverable(
      ctx: TenantContext | RequestContext,
      options: { assignedProctorUserId?: string } = {},
    ) {
      const orgId = resolveOrganizationId(ctx);
      const conditions = [
        eq(exams.organizationId, orgId),
        inArray(exams.status, ["published", "open", "closed"]),
      ];
      if (options.assignedProctorUserId) {
        conditions.push(
          exists(
            db
              .select({ id: examProctorAssignments.id })
              .from(examProctorAssignments)
              .where(
                and(
                  eq(examProctorAssignments.organizationId, orgId),
                  eq(examProctorAssignments.examId, exams.id),
                  eq(
                    examProctorAssignments.proctorUserId,
                    options.assignedProctorUserId,
                  ),
                  eq(examProctorAssignments.status, "active"),
                ),
              ),
          ),
        );
      }
      return db
        .select({
          examId: exams.id,
          title: exams.title,
          status: exams.status,
          openAt: exams.openAt,
          closeAt: exams.closeAt,
        })
        .from(exams)
        .where(and(...conditions))
        .orderBy(asc(exams.openAt), asc(exams.id));
    },
    /**
     * Exams under the given filters with pagination. Filtering (status set,
     * LIST course scope) happens in SQL BEFORE limit/offset and BEFORE the
     * total count — never post-pagination; `items` and `total` share one
     * WHERE. An EMPTY course-id set yields `{ items: [], total: 0 }` by
     * contract (never unfiltered). Ordering matches the generic listPaginated
     * (createdAt, id) so the two list paths interleave identically for Admin.
     */
    async listFiltered(
      ctx: TenantContext | RequestContext,
      filters: ExamListFilters,
      pagination: { page: number; pageSize: number },
    ): Promise<{ items: ExamSelect[]; total: number }> {
      if (filters.courseIds && filters.courseIds.length === 0) {
        return { items: [], total: 0 };
      }
      const orgId = resolveOrganizationId(ctx);
      const conditions = [eq(exams.organizationId, orgId)];
      if (filters.statuses && filters.statuses.length > 0) {
        conditions.push(inArray(exams.status, filters.statuses));
      }
      if (filters.courseIds) {
        conditions.push(inArray(exams.courseId, filters.courseIds));
      }
      const where = and(...conditions)!;
      const offset = (pagination.page - 1) * pagination.pageSize;
      const [items, totalRows] = await Promise.all([
        db
          .select()
          .from(exams)
          .where(where)
          .orderBy(exams.createdAt, exams.id)
          .limit(pagination.pageSize)
          .offset(offset),
        db.select({ value: count() }).from(exams).where(where),
      ]);
      return {
        items: items as ExamSelect[],
        total: Number(totalRows[0]?.value ?? 0),
      };
    },
    async findAuthorizationChain(
      ctx: TenantContext | RequestContext,
      examId: string,
    ) {
      const orgId = resolveOrganizationId(ctx);
      const rows = await db
        .select({
          examId: exams.id,
          examOrganizationId: exams.organizationId,
          linkedCourseId: exams.courseId,
          courseId: courses.id,
          courseOrganizationId: courses.organizationId,
          organizationId: organizations.id,
        })
        .from(exams)
        .leftJoin(courses, eq(exams.courseId, courses.id))
        .leftJoin(organizations, eq(courses.organizationId, organizations.id))
        .where(and(eq(exams.organizationId, orgId), eq(exams.id, examId)))
        .limit(1);
      return rows[0] ?? null;
    },
    /**
     * Candidate exam-eligibility chain (archetype B).
     *
     * Single query that loads the exam→course→organization authorization chain
     * AND the candidate profile (by `userId === ctx.actorId`) AND that
     * candidate's enrollment for this exam. The eligibility capability
     * preHandler uses it to authorize candidate exam detail / queue / start
     * without role-name branching: the actor must (a) resolve a candidate
     * profile under the org anchor, (b) have an enrollment for this exam.
     *
     * Cross-candidate probing (exam exists under the org anchor but the actor
     * has no profile / no enrollment) is mapped by the resolver to
     * `resource_not_found` (404), preserving the anti-enumeration invariant
     * proven by `candidateOwnership.test.ts`. Org/chain inconsistency stays 403.
     *
     * The candidate profile is LEFT JOINed so a non-candidate actor (no
     * profile) still resolves the exam chain for an org-anchor verdict; the
     * enrollment is LEFT JOINed onto (candidateProfile.id, examId) so a missing
     * enrollment surfaces as `enrollmentId: null` rather than dropping the row.
     */
    async findCandidateEligibilityChain(
      ctx: TenantContext | RequestContext,
      examId: string,
      userId: string,
    ) {
      const orgId = resolveOrganizationId(ctx);
      const rows = await db
        .select({
          examId: exams.id,
          examOrganizationId: exams.organizationId,
          linkedCourseId: exams.courseId,
          courseId: courses.id,
          courseOrganizationId: courses.organizationId,
          organizationId: organizations.id,
          candidateProfileId: candidateProfiles.id,
          candidateProfileOrganizationId: candidateProfiles.organizationId,
          ownerUserId: candidateProfiles.userId,
          enrollmentId: examEnrollments.id,
          enrollmentOrganizationId: examEnrollments.organizationId,
        })
        .from(exams)
        .leftJoin(courses, eq(exams.courseId, courses.id))
        .leftJoin(organizations, eq(courses.organizationId, organizations.id))
        .leftJoin(
          candidateProfiles,
          and(
            eq(candidateProfiles.organizationId, orgId),
            eq(candidateProfiles.userId, userId),
          ),
        )
        .leftJoin(
          examEnrollments,
          and(
            eq(examEnrollments.organizationId, orgId),
            eq(examEnrollments.examId, exams.id),
            eq(examEnrollments.candidateId, candidateProfiles.id),
          ),
        )
        .where(and(eq(exams.organizationId, orgId), eq(exams.id, examId)))
        .limit(1);
      return rows[0] ?? null;
    },
    /**
     * Candidate-session eligibility chain (ADR-030 D3, #645): the roster
     * candidate path. Identical shape to findCandidateEligibilityChain, but
     * the profile is anchored by its OWN id (the admission session's
     * candidateProfileId) instead of by a users.id — the credential subject
     * has no account, so `ownerUserId` returns the profile's live binding
     * (null while unbound) and ownership is judged by the caller against
     * the session's candidateId, never against actorId.
     */
    async findCandidateEligibilityChainByProfileId(
      ctx: TenantContext | RequestContext,
      examId: string,
      candidateProfileId: string,
    ) {
      const orgId = resolveOrganizationId(ctx);
      const rows = await db
        .select({
          examId: exams.id,
          examOrganizationId: exams.organizationId,
          linkedCourseId: exams.courseId,
          courseId: courses.id,
          courseOrganizationId: courses.organizationId,
          organizationId: organizations.id,
          candidateProfileId: candidateProfiles.id,
          candidateProfileOrganizationId: candidateProfiles.organizationId,
          ownerUserId: candidateProfiles.userId,
          enrollmentId: examEnrollments.id,
          enrollmentOrganizationId: examEnrollments.organizationId,
        })
        .from(exams)
        .leftJoin(courses, eq(exams.courseId, courses.id))
        .leftJoin(organizations, eq(courses.organizationId, organizations.id))
        .leftJoin(
          candidateProfiles,
          and(
            eq(candidateProfiles.organizationId, orgId),
            eq(candidateProfiles.id, candidateProfileId),
          ),
        )
        .leftJoin(
          examEnrollments,
          and(
            eq(examEnrollments.organizationId, orgId),
            eq(examEnrollments.examId, exams.id),
            eq(examEnrollments.candidateId, candidateProfileId),
          ),
        )
        .where(and(eq(exams.organizationId, orgId), eq(exams.id, examId)))
        .limit(1);
      return rows[0] ?? null;
    },

    /**
     * Unanchored exam lookup by id. Reserved for UNAUTHENTICATED selector
     * anchoring (e.g. admission-session recovery-request): the exam id is the
     * public locator, and the caller MUST use the returned row's
     * `organizationId` as the tenant anchor for every subsequent repository
     * call. Never use this for authorized resource access — those go through
     * the ctx-scoped `findById`.
     */
    async findByIdUnanchored(examId: string): Promise<ExamSelect | null> {
      const rows = await db
        .select()
        .from(exams)
        .where(eq(exams.id, examId))
        .limit(1);
      return rows[0] ?? null;
    },

    /**
     * Finds an exam by `id` with `FOR UPDATE` row lock, scoped to the tenant.
     *
     * ADR-005 construction hard rule: every admin operation (close, extend,
     * unpublish, archive, ...) must lock the exam row before reconciling and
     * mutating, so no concurrent admin op or scanner races the decision.
     */
    async findByIdForUpdate(
      ctx: TenantContext | RequestContext,
      examId: string,
    ): Promise<ExamSelect | null> {
      const orgId = resolveOrganizationId(ctx);
      const rows = await db
        .select()
        .from(exams)
        .for("update")
        .where(and(eq(exams.organizationId, orgId), eq(exams.id, examId)));
      return (rows[0] as ExamSelect | undefined) ?? null;
    },
    /**
     * Finds an exam by `id` with a `FOR SHARE` row lock, scoped to the tenant.
     *
     * The Candidate Deadline Reader lock (#668): deadline-decision reads that
     * never mutate the exam row take this shared lock. Same-exam reader
     * transactions coexist (FOR SHARE / FOR SHARE compatible — no reader
     * convoy), while Exam-authority writers keep full mutual exclusion (FOR
     * SHARE conflicts with FOR UPDATE, so a writer-first stale snapshot still
     * raises 40001 under REPEATABLE READ and a candidate-first decision still
     * blocks conflicting writers until commit).
     *
     * INVARIANT: a transaction that takes this shared read must never later
     * acquire an Exam write lock in the same transaction — two concurrent
     * shared holders upgrading would deadlock (40P01). Exam mutation paths
     * (lifecycle transitions, extend, publish, scanner recheck, operator
     * grants) must use `findByIdForUpdate`.
     */
    async findByIdForShare(
      ctx: TenantContext | RequestContext,
      examId: string,
    ): Promise<ExamSelect | null> {
      const orgId = resolveOrganizationId(ctx);
      const rows = await db
        .select()
        .from(exams)
        .for("share")
        .where(and(eq(exams.organizationId, orgId), eq(exams.id, examId)));
      return (rows[0] as ExamSelect | undefined) ?? null;
    },
    /**
     * Batch-loads candidate eligibility chains for multiple exam ids.
     * Returns a Map<examId, { examId, candidateProfileId, ownerUserId, enrollmentId }>
     * for exams where the actor has a valid enrollment. Missing or ineligible
     * exams are absent from the map (fail closed — same semantics as
     * findCandidateEligibilityChain returning null).
     *
     * O(1) DB round trips regardless of batch size.
     */
    async findCandidateEligibilityChains(
      ctx: TenantContext | RequestContext,
      examIds: string[],
      userId: string,
    ): Promise<
      Map<
        string,
        {
          examId: string | null;
          candidateProfileId: string | null;
          ownerUserId: string | null;
          enrollmentId: string | null;
        }
      >
    > {
      if (examIds.length === 0) return new Map();
      const orgId = resolveOrganizationId(ctx);
      const rows = await db
        .select({
          examId: exams.id,
          candidateProfileId: candidateProfiles.id,
          ownerUserId: candidateProfiles.userId,
          enrollmentId: examEnrollments.id,
        })
        .from(exams)
        .leftJoin(
          candidateProfiles,
          and(
            eq(candidateProfiles.organizationId, orgId),
            eq(candidateProfiles.userId, userId),
          ),
        )
        .leftJoin(
          examEnrollments,
          and(
            eq(examEnrollments.organizationId, orgId),
            eq(examEnrollments.examId, exams.id),
            eq(examEnrollments.candidateId, candidateProfiles.id),
          ),
        )
        .where(
          and(eq(exams.organizationId, orgId), inArray(exams.id, examIds)),
        );
      const result = new Map<
        string,
        {
          examId: string | null;
          candidateProfileId: string | null;
          ownerUserId: string | null;
          enrollmentId: string | null;
        }
      >();
      for (const row of rows) {
        result.set(row.examId, {
          examId: row.examId,
          candidateProfileId: row.candidateProfileId ?? null,
          ownerUserId: row.ownerUserId ?? null,
          enrollmentId: row.enrollmentId ?? null,
        });
      }
      return result;
    },
    /**
     * Batch-loads exams by id for the frozen question snapshot.
     * Returns a Map<examId, questionSnapshot> for each found exam.
     * O(1) DB round trips regardless of batch size.
     */
    async findByIdsForSnapshot(
      ctx: TenantContext | RequestContext,
      examIds: string[],
    ): Promise<Map<string, ExamSelect["questionSnapshot"]>> {
      if (examIds.length === 0) return new Map();
      const orgId = resolveOrganizationId(ctx);
      const rows = await db
        .select({
          id: exams.id,
          questionSnapshot: exams.questionSnapshot,
        })
        .from(exams)
        .where(
          and(eq(exams.organizationId, orgId), inArray(exams.id, examIds)),
        );
      const result = new Map<string, ExamSelect["questionSnapshot"]>();
      for (const row of rows) {
        result.set(row.id, row.questionSnapshot);
      }
      return result;
    },
  };
}
