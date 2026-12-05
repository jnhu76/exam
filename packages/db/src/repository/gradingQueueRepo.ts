import type { Database } from "../types.js";
import { exams, candidateProfiles, users } from "../schema/pg.js";
import { resolveOrganizationId } from "./baseRepo.js";
import type { TenantContext } from "../types.js";
import type { RequestContext } from "@exam/domain";
import { and, eq } from "drizzle-orm";

type ExamSelect = typeof exams.$inferSelect;
type CandidateSelect = typeof candidateProfiles.$inferSelect;
type UserSelect = typeof users.$inferSelect;

/**
 * Creates a repository for grading-queue specific queries that join
 * attempts with exams, candidates, and manual-grading entries.
 *
 * Keeps the route layer free of schema imports.
 */
export function createGradingQueueRepo(db: Database) {
  return {
    /**
     * Finds an exam by ID, scoped to the tenant.
     */
    async findExamById(
      ctx: TenantContext | RequestContext,
      examId: string,
    ): Promise<ExamSelect | null> {
      const orgId = resolveOrganizationId(ctx);
      const rows = await db
        .select()
        .from(exams)
        .where(and(eq(exams.organizationId, orgId), eq(exams.id, examId)));
      return (rows[0] as ExamSelect | undefined) ?? null;
    },

    /**
     * Finds a candidate profile with joined user data, scoped to the tenant.
     *
     * The User link is optional (candidate_profiles.user_id nullable,
     * ADR-030 D2): an unbound profile returns `{ profile, user: null }` and
     * callers render the established placeholder. A BOUND profile whose
     * same-org User does not resolve remains `null` (anti-enumeration /
     * cross-org contract), never a fabricated empty identity.
     */
    async findCandidateWithUser(
      ctx: TenantContext | RequestContext,
      candidateId: string,
    ): Promise<{ profile: CandidateSelect; user: UserSelect | null } | null> {
      const orgId = resolveOrganizationId(ctx);
      const rows = await db
        .select({
          profile: candidateProfiles,
          user: users,
        })
        .from(candidateProfiles)
        .leftJoin(
          users,
          and(
            eq(candidateProfiles.userId, users.id),
            // Same-org predicate on the User join: candidate_profiles.user_id
            // is a global FK, so a caller-org profile can reference another
            // org's User. Without it the join projects the foreign user's
            // name and password hash into the caller's process.
            eq(users.organizationId, orgId),
          ),
        )
        .where(
          and(
            eq(candidateProfiles.organizationId, orgId),
            eq(candidateProfiles.id, candidateId),
          ),
        );
      const row = rows[0] as
        | { profile: CandidateSelect; user: UserSelect | null }
        | undefined;
      if (!row) return null;
      if (row.profile.userId !== null && row.user === null) return null;
      return row;
    },
  };
}
