import type { Database } from "../types.js";
import type { TenantContext } from "../types.js";
import type { RequestContext } from "@exam/domain";
import { and, asc, eq, inArray, isNull, ne } from "drizzle-orm";
import { candidateProfiles, examRosterEntries } from "../schema/pg.js";
import { resolveOrganizationId } from "./baseRepo.js";

type RosterSelect = typeof examRosterEntries.$inferSelect;

/** Plain roster-entry row (framework-free). */
export interface RosterEntryRow {
  id: string;
  organizationId: string;
  examId: string;
  registrationKey: string;
  snapshot: Record<string, unknown>;
  candidateProfileId: string | null;
  status: "registered" | "claimed" | "revoked";
  revokedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

function toRow(row: RosterSelect): RosterEntryRow {
  return {
    id: row.id,
    organizationId: row.organizationId,
    examId: row.examId,
    registrationKey: row.registrationKey,
    snapshot: row.snapshot,
    candidateProfileId: row.candidateProfileId,
    status: row.status,
    revokedAt: row.revokedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * Roster-entry persistence (ADR-030 D3 / #645).
 *
 * INVARIANT (write-once snapshot, Q10-a): the only write paths are
 * `registerEntry` (inserts the frozen snapshot) and
 * `updateRegistrationKey` / `revokeEntry` — neither touches `snapshot`, so a
 * registration-time value can never be rewritten. Unbound-profile dedup is
 * owned by the DB's `(organization_id, exam_id, registration_key)` unique
 * index (D2): a duplicate registration fails with 23505 and the caller maps
 * it to the identity-conflict 409.
 *
 * Materialization is the SINGLE roster-profile write path (checkpoint C:
 * exactly one materializer, `source` passed as the explicit constant): the
 * registration or redemption transaction idempotently creates the unbound
 * profile (user_id NULL, source='roster') and CAS-backfills
 * `candidate_profile_id` + status='claimed' on the roster row. A second
 * materialization attempt (status already claimed, profile set) converges
 * on the existing profile row — the roster registration key's uniqueness
 * already prevents duplicate rows for the same key.
 */
export function createExamRosterRepo(db: Database) {
  const orgId = (ctx: TenantContext | RequestContext) =>
    resolveOrganizationId(ctx);

  return {
    /**
     * Inserts one roster entry with its write-once frozen snapshot. The
     * registration key must already be normalized by the caller
     * (`normalizeRosterRegistrationKey`, @exam/domain). Throws the driver's
     * 23505 on a duplicate key — the caller owns the conflict mapping.
     */
    async registerEntry(
      ctx: TenantContext | RequestContext,
      input: {
        examId: string;
        registrationKey: string;
        snapshot: Record<string, unknown>;
        now: Date;
      },
    ): Promise<RosterEntryRow> {
      const inserted = await db
        .insert(examRosterEntries)
        .values({
          id: crypto.randomUUID(),
          organizationId: orgId(ctx),
          examId: input.examId,
          registrationKey: input.registrationKey,
          snapshot: input.snapshot,
          status: "registered",
          createdAt: input.now,
          updatedAt: input.now,
        })
        .returning();
      return toRow(inserted[0]!);
    },

    async findById(
      ctx: TenantContext | RequestContext,
      entryId: string,
    ): Promise<RosterEntryRow | null> {
      const rows = await db
        .select()
        .from(examRosterEntries)
        .where(
          and(
            eq(examRosterEntries.organizationId, orgId(ctx)),
            eq(examRosterEntries.id, entryId),
          ),
        )
        .limit(1);
      return rows[0] ? toRow(rows[0]) : null;
    },

    /**
     * Row-locking lookup (`FOR UPDATE`), org-scoped. For callers that must
     * decide on the entry's lifecycle status INSIDE their own transaction
     * (credential redemption): the lock serializes the decision against
     * `revokeEntry`, so a revocation either precedes the read (terminal
     * status observed) or waits for the caller's transaction to commit.
     */
    async findByIdForUpdate(
      ctx: TenantContext | RequestContext,
      entryId: string,
    ): Promise<RosterEntryRow | null> {
      const rows = await db
        .select()
        .from(examRosterEntries)
        .for("update")
        .where(
          and(
            eq(examRosterEntries.organizationId, orgId(ctx)),
            eq(examRosterEntries.id, entryId),
          ),
        );
      return rows[0] ? toRow(rows[0]) : null;
    },

    /**
     * Locator lookup by the normalized registration key (a selector, never a
     * secret). Org- and exam-scoped.
     */
    async findByRegistrationKey(
      ctx: TenantContext | RequestContext,
      examId: string,
      registrationKey: string,
    ): Promise<RosterEntryRow | null> {
      const rows = await db
        .select()
        .from(examRosterEntries)
        .where(
          and(
            eq(examRosterEntries.organizationId, orgId(ctx)),
            eq(examRosterEntries.examId, examId),
            eq(examRosterEntries.registrationKey, registrationKey),
          ),
        )
        .limit(1);
      return rows[0] ? toRow(rows[0]) : null;
    },

    async listByExam(
      ctx: TenantContext | RequestContext,
      examId: string,
    ): Promise<RosterEntryRow[]> {
      const rows = await db
        .select()
        .from(examRosterEntries)
        .where(
          and(
            eq(examRosterEntries.organizationId, orgId(ctx)),
            eq(examRosterEntries.examId, examId),
          ),
        )
        .orderBy(
          asc(examRosterEntries.registrationKey),
          asc(examRosterEntries.id),
        );
      return rows.map(toRow);
    },

    /**
     * Batch lookup by candidate profile id (audit log display projection,
     * ADR-030 D6). Org-scoped; one roster row per materialized profile.
     */
    async listByCandidateProfileIds(
      ctx: TenantContext | RequestContext,
      candidateProfileIds: string[],
    ): Promise<RosterEntryRow[]> {
      if (candidateProfileIds.length === 0) return [];
      const rows = await db
        .select()
        .from(examRosterEntries)
        .where(
          and(
            eq(examRosterEntries.organizationId, orgId(ctx)),
            inArray(examRosterEntries.candidateProfileId, candidateProfileIds),
          ),
        );
      return rows.map(toRow);
    },

    /**
     * Corrects the registration key (a locator, not identity evidence). The
     * snapshot is not part of the update surface, so the write-once frozen
     * enrollment snapshot cannot be rewritten through this repo. Guarded to
     * non-revoked rows (CAS on status); a revoked entry is terminal. A key
     * that collides with another entry fails with the driver's 23505.
     */
    async updateRegistrationKey(
      ctx: TenantContext | RequestContext,
      entryId: string,
      registrationKey: string,
      now: Date,
    ): Promise<RosterEntryRow | null> {
      const updated = await db
        .update(examRosterEntries)
        .set({ registrationKey, updatedAt: now })
        .where(
          and(
            eq(examRosterEntries.organizationId, orgId(ctx)),
            eq(examRosterEntries.id, entryId),
            ne(examRosterEntries.status, "revoked"),
          ),
        )
        .returning();
      return updated[0] ? toRow(updated[0]) : null;
    },

    /**
     * Resolves the roster entry materialized INTO a candidate profile (the
     * credential-session /auth/me display-name projection). Exam-scoped: a
     * credential session is pinned to ONE exam, so the projection always
     * reads that exam's frozen snapshot — never another exam's row for the
     * same profile. Returns the row regardless of lifecycle status; the
     * caller owns what it needs.
     */
    async findByCandidateProfileId(
      ctx: TenantContext | RequestContext,
      examId: string,
      candidateProfileId: string,
    ): Promise<RosterEntryRow | null> {
      const rows = await db
        .select()
        .from(examRosterEntries)
        .where(
          and(
            eq(examRosterEntries.organizationId, orgId(ctx)),
            eq(examRosterEntries.examId, examId),
            eq(examRosterEntries.candidateProfileId, candidateProfileId),
          ),
        )
        .limit(1);
      return rows[0] ? toRow(rows[0]) : null;
    },

    /**
     * THE single roster-profile materialization entry (#645 N-01 / D3):
     * idempotently creates the account-less candidate profile for a roster
     * row and backfills the roster row, in the CALLER'S transaction.
     *
     * - `source` is passed as the explicit constant `'roster'` (never the
     *   column default) so the write is auditable at the call site and the
     *   grep-able single writer survives review (checkpoint C strategy);
     * - the profile insert is idempotent-by-roster-row: the roster row's CAS
     *   backfill (`status='registered' AND candidate_profile_id IS NULL`)
     *   admits exactly one winner; a loser re-reads the row and returns the
     *   existing profile id — never a second profile row;
     * - claim of an already-claimed row returns the existing profile id
     *   (idempotent redemption / registration replay).
     */
    async materializeProfile(
      ctx: TenantContext | RequestContext,
      input: {
        rosterEntryId: string;
        now: Date;
      },
    ): Promise<{ candidateProfileId: string }> {
      const orgId = resolveOrganizationId(ctx);
      const entry = await db
        .select()
        .from(examRosterEntries)
        .where(
          and(
            eq(examRosterEntries.organizationId, orgId),
            eq(examRosterEntries.id, input.rosterEntryId),
          ),
        )
        .limit(1);
      const row = entry[0];
      if (!row) {
        throw new Error("exam_roster_entries: materialize target not found");
      }
      if (row.status === "revoked") {
        throw new Error(
          "exam_roster_entries: cannot materialize a revoked roster entry",
        );
      }
      if (row.candidateProfileId !== null) {
        // Already materialized: idempotent return, no second profile row.
        return { candidateProfileId: row.candidateProfileId };
      }
      const profileId = crypto.randomUUID();
      // THE one roster-profile insert: explicit source constant (N-01).
      await db.insert(candidateProfiles).values({
        id: profileId,
        organizationId: orgId,
        userId: null,
        fields: {},
        source: "roster",
        createdAt: input.now,
        updatedAt: input.now,
      });
      const claimed = await db
        .update(examRosterEntries)
        .set({
          candidateProfileId: profileId,
          status: "claimed",
          updatedAt: input.now,
        })
        .where(
          and(
            eq(examRosterEntries.organizationId, orgId),
            eq(examRosterEntries.id, input.rosterEntryId),
            eq(examRosterEntries.status, "registered"),
            isNull(examRosterEntries.candidateProfileId),
          ),
        )
        .returning();
      if (!claimed[0]) {
        // A concurrent materialization won the CAS: return the winner's
        // profile id (converge — never a second row). The just-inserted
        // profile row of THIS loser is orphaned-by-race; delete it to keep
        // the one-profile-per-roster-row invariant absolute.
        await db
          .delete(candidateProfiles)
          .where(
            and(
              eq(candidateProfiles.organizationId, orgId),
              eq(candidateProfiles.id, profileId),
              isNull(candidateProfiles.userId),
            ),
          );
        const winner = await db
          .select()
          .from(examRosterEntries)
          .where(
            and(
              eq(examRosterEntries.organizationId, orgId),
              eq(examRosterEntries.id, input.rosterEntryId),
            ),
          )
          .limit(1);
        const winnerProfileId = winner[0]?.candidateProfileId;
        if (!winnerProfileId) {
          throw new Error(
            "exam_roster_entries: materialization CAS lost but no winner profile found",
          );
        }
        return { candidateProfileId: winnerProfileId };
      }
      return { candidateProfileId: profileId };
    },

    /**
     * Revokes a roster entry (terminal). Single-statement CAS on the status
     * predicate: concurrent revokes converge on one winner, and a revoked
     * row is never rewritten. Revocation is not a new product commitment,
     * so it stays available even when the deployment ceiling has roster
     * admission disabled (R2 rollback keeps the shutdown path open).
     */
    async revokeEntry(
      ctx: TenantContext | RequestContext,
      entryId: string,
      now: Date,
    ): Promise<RosterEntryRow | null> {
      const updated = await db
        .update(examRosterEntries)
        .set({ status: "revoked", revokedAt: now, updatedAt: now })
        .where(
          and(
            eq(examRosterEntries.organizationId, orgId(ctx)),
            eq(examRosterEntries.id, entryId),
            ne(examRosterEntries.status, "revoked"),
          ),
        )
        .returning();
      return updated[0] ? toRow(updated[0]) : null;
    },
  };
}

export type ExamRosterRepo = ReturnType<typeof createExamRosterRepo>;
