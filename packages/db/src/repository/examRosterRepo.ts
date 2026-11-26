import type { Database } from "../types.js";
import type { TenantContext } from "../types.js";
import type { RequestContext } from "@exam/domain";
import { and, asc, eq, ne } from "drizzle-orm";
import { examRosterEntries } from "../schema/pg.js";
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
 * Materialization (backfilling `candidateProfileId`, flipping status to
 * `claimed`) is the S4-c slice's single roster-materialization entry; this
 * repo intentionally offers no such writer yet.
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
