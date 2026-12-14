import type { Database } from "../types.js";
import {
  candidateProfiles,
  examEnrollments,
  exams,
  examRosterEntries,
  users,
} from "../schema/pg.js";
import {
  createAsyncTenantCrudRepo,
  resolveOptionalOrganizationId,
} from "./baseRepo.js";
import type { TenantContext } from "../types.js";
import type { RequestContext } from "@exam/domain";
import { and, count, eq, exists, inArray, isNull, sql } from "drizzle-orm";

/** Filter options for listing candidates with DB-level filtering. */
export interface CandidateListFilters {
  /**
   * Case-insensitive substring search over the candidate user's `name` and
   * `username` (EXISTS, SQL-side, applied BEFORE limit/offset and the total
   * count). The stored term is trimmed; an empty term after trim filters
   * nothing (legacy listing semantics).
   */
  search?: string;
  /**
   * Restrict the listing to candidates with an ENROLLMENT whose exam's course
   * is one of `courseIds` (LIST scope filter). Applied in SQL BEFORE
   * limit/offset and the total count. An EMPTY array yields
   * `{ items: [], total: 0 }` by contract (never unfiltered).
   */
  courseIds?: string[];
}

/**
 * ADR-031 D2.5 ambiguity rule for a candidate's frozen roster snapshots: an
 * unbound candidate is rendered with its roster snapshot name only when its
 * roster rows agree on ONE non-empty name. Zero names or multiple DIFFERENT
 * names resolve to `null` so the caller falls back to the explicit
 * placeholder — never one arbitrary row.
 */
export function selectUnambiguousSnapshotName(
  snapshotNames: readonly string[],
): string | null {
  const distinct = new Set<string>();
  let first: string | null = null;
  for (const name of snapshotNames) {
    const trimmed = name.trim();
    if (trimmed === "") continue;
    first ??= name;
    distinct.add(trimmed);
    if (distinct.size > 1) return null;
  }
  return distinct.size === 1 ? first : null;
}

/** One candidate profile joined to its same-org account and roster rows. */
export interface CandidateDisplayIdentityRow {
  candidateProfileId: string;
  userId: string | null;
  /** Provenance of the profile (D2.5: the caller maps the placeholder). */
  source: (typeof candidateProfiles.$inferSelect)["source"];
  /** Same-org `users.name`; null for an unbound profile. */
  accountName: string | null;
  /** `exam_roster_entries.exam_id`; null when the profile has no roster row. */
  examId: string | null;
  /** Frozen `exam_roster_entries.snapshot.name`; null when absent/blank. */
  rosterSnapshotName: string | null;
}

/** One profile's display identity with the D2.5 ambiguity rule applied. */
export interface CandidateDisplayIdentity {
  candidateProfileId: string;
  userId: string | null;
  source: (typeof candidateProfiles.$inferSelect)["source"];
  accountName: string | null;
  rosterSnapshotName: string | null;
}

/** Creates a tenant-scoped CRUD repository for `candidateProfiles` with user lookup. */
export function createCandidateRepo(db: Database) {
  const repo = createAsyncTenantCrudRepo(db, candidateProfiles);

  /**
   * Batch-loads candidate profiles by id, scoped to the tenant. Empty input
   * returns []. Used by the result_published recipient composition to
   * resolve candidateProfile -> userId without an N+1.
   */
  async function findByIds(
    ctx: TenantContext | RequestContext,
    candidateIds: string[],
  ) {
    if (candidateIds.length === 0) return [];
    const orgId = resolveOptionalOrganizationId(ctx);
    const rows = await db
      .select()
      .from(candidateProfiles)
      .where(
        and(
          eq(candidateProfiles.organizationId, orgId),
          inArray(candidateProfiles.id, candidateIds),
        ),
      );
    return rows as (typeof candidateProfiles.$inferSelect)[];
  }

  /**
   * Batch-loads the display identity of candidate profiles: the same-org
   * account name plus every frozen roster snapshot row. One row per
   * (profile, roster entry); a profile without a roster row appears once
   * with null exam/snapshot fields. Callers apply the D2.5 ambiguity rule
   * ({@link selectUnambiguousSnapshotName}) with their own scope: the audit
   * surface over the whole profile, {@link findDisplayIdentityById} over the
   * exam it filters for.
   */
  async function listDisplayIdentities(
    ctx: TenantContext | RequestContext,
    candidateIds: string[],
  ): Promise<CandidateDisplayIdentityRow[]> {
    if (candidateIds.length === 0) return [];
    const orgId = resolveOptionalOrganizationId(ctx);
    const rows = await db
      .select({
        candidateProfileId: candidateProfiles.id,
        userId: candidateProfiles.userId,
        source: candidateProfiles.source,
        accountName: users.name,
        examId: examRosterEntries.examId,
        snapshot: examRosterEntries.snapshot,
      })
      .from(candidateProfiles)
      .leftJoin(
        users,
        and(
          eq(users.id, candidateProfiles.userId),
          eq(users.organizationId, orgId),
        ),
      )
      .leftJoin(
        examRosterEntries,
        and(
          eq(examRosterEntries.candidateProfileId, candidateProfiles.id),
          eq(examRosterEntries.organizationId, orgId),
        ),
      )
      .where(
        and(
          eq(candidateProfiles.organizationId, orgId),
          inArray(candidateProfiles.id, candidateIds),
        ),
      );
    return rows.map((row) => {
      const name = row.snapshot?.name;
      return {
        candidateProfileId: row.candidateProfileId,
        userId: row.userId,
        source: row.source,
        accountName: row.accountName,
        examId: row.examId,
        rosterSnapshotName:
          typeof name === "string" && name.trim() !== "" ? name : null,
      };
    });
  }

  /**
   * Single-profile display identity for the D2.5 read surfaces. Applies the
   * ambiguity rule: the frozen roster snapshot is returned only when the
   * profile's rows (scoped to `examId` when given) agree on ONE name;
   * otherwise null so the caller renders the source-specific placeholder.
   */
  async function findDisplayIdentityById(
    ctx: TenantContext | RequestContext,
    candidateProfileId: string,
    examId?: string,
  ): Promise<CandidateDisplayIdentity | null> {
    const rows = await listDisplayIdentities(ctx, [candidateProfileId]);
    const first = rows[0];
    if (!first) return null;
    const snapshotNames = rows
      .filter((row) => examId === undefined || row.examId === examId)
      .map((row) => row.rosterSnapshotName)
      .filter((name): name is string => name !== null);
    return {
      candidateProfileId: first.candidateProfileId,
      userId: first.userId,
      source: first.source,
      accountName: first.accountName,
      rosterSnapshotName: selectUnambiguousSnapshotName(snapshotNames),
    };
  }

  /**
   * Positive unbound-profile insert (D2.1 / ADR-031 D6): the provisional
   * redemption path and the federated JIT provisioning create a REAL
   * candidate profile with `user_id = NULL`, an explicit provenance value
   * and empty fields — never a NULL candidateId and never a second identity
   * table. Both sources walk this same repository write path.
   */
  async function createUnboundProfile(
    ctx: TenantContext | RequestContext,
    input: {
      source: "provisional" | "federated";
      now: Date;
    },
  ): Promise<typeof candidateProfiles.$inferSelect> {
    const orgId = resolveOptionalOrganizationId(ctx);
    const inserted = await db
      .insert(candidateProfiles)
      .values({
        id: crypto.randomUUID(),
        organizationId: orgId,
        userId: null,
        fields: {},
        source: input.source,
        createdAt: input.now,
        updatedAt: input.now,
      })
      .returning();
    return inserted[0]!;
  }

  /**
   * Tenant-scoped `FOR UPDATE` profile lock for the D2.7 lock order
   * (exam row → profile → session) and the D2.6 bind verification.
   */
  async function findByIdForUpdate(
    ctx: TenantContext | RequestContext,
    candidateProfileId: string,
  ): Promise<typeof candidateProfiles.$inferSelect | null> {
    const orgId = resolveOptionalOrganizationId(ctx);
    const rows = await db
      .select()
      .from(candidateProfiles)
      .for("update")
      .where(
        and(
          eq(candidateProfiles.organizationId, orgId),
          eq(candidateProfiles.id, candidateProfileId),
        ),
      );
    return (
      (rows[0] as typeof candidateProfiles.$inferSelect | undefined) ?? null
    );
  }

  /**
   * Binding CAS primitives (ADR-030 D2, #645). The state rules live in
   * @exam/domain `planCandidateBindingTransition`; these methods only carry
   * the DB-side single-writer enforcement. A lost CAS race returns null —
   * the caller re-reads and maps the concrete state to its error.
   *
   * The `(organization_id, user_id)` unique index owns D2's rejection rule:
   * binding a profile to an account that already has a profile in this org
   * fails with 23505, which the caller maps to CANDIDATE_IDENTITY_CONFLICT
   * (no auto-unbind, no merge).
   */
  async function bindUser(
    ctx: TenantContext | RequestContext,
    profileId: string,
    userId: string,
    at: Date,
  ) {
    const orgId = resolveOptionalOrganizationId(ctx);
    const updated = await db
      .update(candidateProfiles)
      .set({ userId, updatedAt: at })
      .where(
        and(
          eq(candidateProfiles.organizationId, orgId),
          eq(candidateProfiles.id, profileId),
          isNull(candidateProfiles.userId),
        ),
      )
      .returning();
    return updated[0] ?? null;
  }

  /**
   * Unbind CAS on the KNOWN previous account: the WHERE carries the exact
   * before-pointer, so a concurrent binding change between read and write
   * loses here (null) instead of silently unbinding the wrong account.
   */
  async function unbindUser(
    ctx: TenantContext | RequestContext,
    profileId: string,
    previousUserId: string,
    at: Date,
  ) {
    const orgId = resolveOptionalOrganizationId(ctx);
    const updated = await db
      .update(candidateProfiles)
      .set({ userId: null, updatedAt: at })
      .where(
        and(
          eq(candidateProfiles.organizationId, orgId),
          eq(candidateProfiles.id, profileId),
          eq(candidateProfiles.userId, previousUserId),
        ),
      )
      .returning();
    return updated[0] ?? null;
  }

  /**
   * Rebind CAS (privileged correction BOUND(A) → BOUND(B)) on the KNOWN
   * previous account — same single-writer discipline as unbind.
   */
  async function rebindUser(
    ctx: TenantContext | RequestContext,
    profileId: string,
    previousUserId: string,
    nextUserId: string,
    at: Date,
  ) {
    const orgId = resolveOptionalOrganizationId(ctx);
    const updated = await db
      .update(candidateProfiles)
      .set({ userId: nextUserId, updatedAt: at })
      .where(
        and(
          eq(candidateProfiles.organizationId, orgId),
          eq(candidateProfiles.id, profileId),
          eq(candidateProfiles.userId, previousUserId),
        ),
      )
      .returning();
    return updated[0] ?? null;
  }

  return {
    ...repo,
    findByIds,
    listDisplayIdentities,
    findDisplayIdentityById,
    createUnboundProfile,
    findByIdForUpdate,
    bindUser,
    unbindUser,
    rebindUser,
    /**
     * Finds a candidate profile by the associated user ID, scoped to the tenant.
     */
    async findByUserId(ctx: TenantContext | RequestContext, userId: string) {
      const orgId = resolveOptionalOrganizationId(ctx);
      const rows = await db
        .select()
        .from(candidateProfiles)
        .where(
          and(
            eq(candidateProfiles.organizationId, orgId),
            eq(candidateProfiles.userId, userId),
          ),
        );
      return (
        (rows[0] as typeof candidateProfiles.$inferSelect | undefined) ?? null
      );
    },
    /**
     * Targeted identity lookup: the first candidate profile in this
     * organization whose `fields -> fieldName` equals the given JSON scalar
     * (jsonb VALUE equality — never a `->>` text projection).
     *
     * INVARIANT: jsonb value equality mirrors the JS strict-equality
     * semantics of the former in-memory identity scan for JSON scalars:
     * `"42"` (string) never equals `42`, while numeric canonical forms are
     * equal (`42` = `42.0`). A missing field yields SQL NULL and never
     * matches.
     *
     * PROTOCOL: the value is bound as a pre-encoded JSON text parameter cast
     * `::jsonb`. The drizzle postgres-js driver installs identity
     * serializers for json/jsonb parameters, so `JSON.stringify` here is the
     * single encode the server-side cast parses.
     *
     * OWNERSHIP: the CALLER owns the empty-value early exits of the identity
     * protocol — `undefined`/`null`/`""` must never be probed (a bound JSON
     * `null` would match a stored JSON `null`, and `""` is a no-match value
     * by route contract, not an empty-string lookup). Non-scalar values are
     * rejected by the type: across a serialization boundary JS strict
     * equality can never match them, so they are unprobeable by contract.
     */
    async findByIdentityValue(
      ctx: TenantContext | RequestContext,
      fieldName: string,
      value: string | number | boolean,
    ) {
      const orgId = resolveOptionalOrganizationId(ctx);
      const rows = await db
        .select()
        .from(candidateProfiles)
        .where(
          and(
            eq(candidateProfiles.organizationId, orgId),
            sql`${candidateProfiles.fields} -> ${fieldName} = ${JSON.stringify(value)}::jsonb`,
          ),
        )
        .limit(1);
      return (
        (rows[0] as typeof candidateProfiles.$inferSelect | undefined) ?? null
      );
    },
    /**
     * Candidates under the given filters with pagination. Filtering (source
     * provenance, user name/username search, course-scope enrollment EXISTS)
     * happens in SQL BEFORE limit/offset and BEFORE the total count — never
     * post-pagination; `items` and `total` share one WHERE. EXISTS predicates
     * cannot multiply rows, so multi-enrollment candidates stay single
     * entries. An EMPTY course-id set yields `{ items: [], total: 0 }` by
     * contract. Ordering matches the generic listPaginated (createdAt, id).
     *
     * The DEFAULT institution candidate list is account-source only (ADR-030
     * D1): roster-source profiles belong to a specific exam's roster view,
     * not the institution's account directory. This also keeps the default
     * search (which EXISTS-filters on users.name/username) coherent: an
     * unbound profile has no searchable account fields and is not listed.
     */
    async listFiltered(
      ctx: TenantContext | RequestContext,
      filters: CandidateListFilters,
      pagination: { page: number; pageSize: number },
    ): Promise<{
      items: (typeof candidateProfiles.$inferSelect)[];
      total: number;
    }> {
      if (filters.courseIds && filters.courseIds.length === 0) {
        return { items: [], total: 0 };
      }
      const orgId = resolveOptionalOrganizationId(ctx);
      const conditions = [
        eq(candidateProfiles.organizationId, orgId),
        eq(candidateProfiles.source, "account"),
      ];
      if (filters.search && filters.search.trim()) {
        const term = filters.search.trim();
        conditions.push(
          exists(
            db
              .select({ id: users.id })
              .from(users)
              .where(
                and(
                  eq(users.organizationId, orgId),
                  eq(users.id, candidateProfiles.userId),
                  sql`(position(lower(${term}) in lower(${users.name})) > 0 or position(lower(${term}) in lower(${users.username})) > 0)`,
                ),
              ),
          ),
        );
      }
      if (filters.courseIds) {
        conditions.push(
          exists(
            db
              .select({ id: examEnrollments.id })
              .from(examEnrollments)
              .innerJoin(exams, eq(examEnrollments.examId, exams.id))
              .where(
                and(
                  eq(examEnrollments.organizationId, orgId),
                  eq(exams.organizationId, orgId),
                  eq(examEnrollments.candidateId, candidateProfiles.id),
                  inArray(exams.courseId, filters.courseIds),
                ),
              ),
          ),
        );
      }
      const where = and(...conditions)!;
      const offset = (pagination.page - 1) * pagination.pageSize;
      const [items, totalRows] = await Promise.all([
        db
          .select()
          .from(candidateProfiles)
          .where(where)
          .orderBy(candidateProfiles.createdAt, candidateProfiles.id)
          .limit(pagination.pageSize)
          .offset(offset),
        db.select({ value: count() }).from(candidateProfiles).where(where),
      ]);
      return {
        items: items as (typeof candidateProfiles.$inferSelect)[],
        total: Number(totalRows[0]?.value ?? 0),
      };
    },
  };
}
