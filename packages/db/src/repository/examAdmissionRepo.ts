import type { Database } from "../types.js";
import { examAdmissionTerminations, examAdmissions } from "../schema/pg.js";
import { resolveOptionalOrganizationId } from "./baseRepo.js";
import type { TenantContext } from "../types.js";
import type { RequestContext } from "@exam/domain";
import { and, asc, eq, isNull, lt, or, sql } from "drizzle-orm";

type AdmissionSelect = typeof examAdmissions.$inferSelect;

/** Plain durable membership row (framework-free; the API layer adapts it to
 * the engine's ExamAdmissionRepository interface). */
export interface AdmissionRow {
  id: string;
  organizationId: string;
  examId: string;
  candidateId: string;
  joinedAt: Date;
  admittedAt: Date | null;
  consumedAt: Date | null;
  consumedAttemptId: string | null;
  canceledAt: Date | null;
}

function toRecord(row: AdmissionSelect): AdmissionRow {
  return {
    id: row.id,
    organizationId: row.organizationId,
    examId: row.examId,
    candidateId: row.candidateId,
    joinedAt: row.joinedAt,
    admittedAt: row.admittedAt,
    consumedAt: row.consumedAt,
    consumedAttemptId: row.consumedAttemptId,
    canceledAt: null,
  };
}

function toTerminatedRecord(
  row: typeof examAdmissionTerminations.$inferSelect,
): AdmissionRow {
  return {
    id: row.id,
    organizationId: row.organizationId,
    examId: row.examId,
    candidateId: row.candidateId,
    joinedAt: row.joinedAt,
    admittedAt: row.admittedAt,
    consumedAt: null,
    consumedAttemptId: null,
    canceledAt: row.canceledAt,
  };
}

/** Raw shape of the single-statement operator listing (UTC ISO text instants). */
interface ListedAdmissionRow {
  id: string;
  organizationId: string;
  examId: string;
  candidateId: string;
  joinedAt: string;
  admittedAt: string | null;
  consumedAt: string | null;
  consumedAttemptId: string | null;
  canceledAt: string | null;
}

function toListedRecord(row: ListedAdmissionRow): AdmissionRow {
  return {
    id: row.id,
    organizationId: row.organizationId,
    examId: row.examId,
    candidateId: row.candidateId,
    joinedAt: new Date(row.joinedAt),
    admittedAt: row.admittedAt === null ? null : new Date(row.admittedAt),
    consumedAt: row.consumedAt === null ? null : new Date(row.consumedAt),
    consumedAttemptId: row.consumedAttemptId,
    canceledAt: row.canceledAt === null ? null : new Date(row.canceledAt),
  };
}

/**
 * PostgreSQL implementation of the engine's ExamAdmissionRepository.
 *
 * Correctness is carried by DB mechanics, not application `if`s: the partial
 * unique index owns "one ACTIVE membership per (org, exam, candidate)" —
 * ACTIVE means not consumed AND not canceled (ADR-030 D3 S2: a canceled row
 * is terminal history and never blocks a re-join) — the CAS updates own
 * write-once admission, single consumption, and write-once cancel, and
 * callers run the consume inside the attempt-start transaction.
 */
export function createExamAdmissionRepo(db: Database) {
  return {
    /**
     * Idempotent join: returns the existing ACTIVE row when present;
     * otherwise inserts a fresh membership. Concurrent duplicate joins
     * converge on ONE durable membership: the partial-unique arbiter absorbs
     * the conflict, and the two documented retryable interleavings are
     * handled in place — 23505 (loser re-reads the winner's row) and 40001
     * ("could not serialize access due to concurrent update", the
     * speculative-insertion race PostgreSQL documents as retryable).
     */
    async joinActive(
      ctx: TenantContext | RequestContext,
      input: {
        organizationId: string;
        examId: string;
        candidateId: string;
        joinedAt: Date;
      },
    ): Promise<AdmissionRow> {
      void resolveOptionalOrganizationId(ctx);
      const readActive = async (): Promise<AdmissionRow | null> => {
        const existing = await db
          .select()
          .from(examAdmissions)
          .where(
            and(
              eq(examAdmissions.organizationId, input.organizationId),
              eq(examAdmissions.examId, input.examId),
              eq(examAdmissions.candidateId, input.candidateId),
              isNull(examAdmissions.consumedAt),
            ),
          )
          .limit(1);
        return existing[0] ? toRecord(existing[0]) : null;
      };

      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          const inserted = await db
            .insert(examAdmissions)
            .values({
              id: crypto.randomUUID(),
              organizationId: input.organizationId,
              examId: input.examId,
              candidateId: input.candidateId,
              joinedAt: input.joinedAt,
            })
            .onConflictDoNothing({
              target: [
                examAdmissions.organizationId,
                examAdmissions.examId,
                examAdmissions.candidateId,
              ],
              // Exact v0.0.17 arbiter predicate. The index predicate must not
              // be stronger than this (`canceled_at` is archived, not a live
              // column): a stronger predicate breaks the old image's
              // ON CONFLICT inference during the R1 window (42P10).
              where: sql`consumed_at IS NULL`,
            })
            .returning();
          if (inserted[0]) {
            return toRecord(inserted[0]);
          }
          const existing = await readActive();
          if (existing) {
            return existing;
          }
          // Arbiter matched a row that was consumed between conflict and
          // read: loop and insert a fresh membership.
        } catch (err) {
          // Drizzle wraps driver errors — walk the cause chain for the
          // driver's SQLSTATE (same traversal the API error boundary uses).
          let current: unknown = err;
          let code: string | undefined;
          while (current && typeof current === "object") {
            code = (current as { code?: string }).code;
            if (code) break;
            current = (current as { cause?: unknown }).cause;
          }
          if (code !== "40001" && code !== "23505") {
            throw err;
          }
          const existing = await readActive();
          if (existing) {
            return existing;
          }
        }
      }
      throw new Error("exam_admissions: joinActive did not converge");
    },

    async findActive(
      ctx: TenantContext | RequestContext,
      organizationId: string,
      examId: string,
      candidateId: string,
    ): Promise<AdmissionRow | null> {
      void resolveOptionalOrganizationId(ctx);
      const rows = await db
        .select()
        .from(examAdmissions)
        .where(
          and(
            eq(examAdmissions.organizationId, organizationId),
            eq(examAdmissions.examId, examId),
            eq(examAdmissions.candidateId, candidateId),
            isNull(examAdmissions.consumedAt),
          ),
        )
        .limit(1);
      return rows[0] ? toRecord(rows[0]) : null;
    },

    async earliestJoinedAt(
      ctx: TenantContext | RequestContext,
      organizationId: string,
      examId: string,
    ): Promise<Date | null> {
      void resolveOptionalOrganizationId(ctx);
      const rows = await db
        .select({ joinedAt: examAdmissions.joinedAt })
        .from(examAdmissions)
        .where(
          and(
            eq(examAdmissions.organizationId, organizationId),
            eq(examAdmissions.examId, examId),
          ),
        )
        .orderBy(asc(examAdmissions.joinedAt), asc(examAdmissions.id))
        .limit(1);
      return rows[0]?.joinedAt ?? null;
    },

    async countAllAhead(
      ctx: TenantContext | RequestContext,
      organizationId: string,
      examId: string,
      joinedAt: Date,
      id: string,
    ): Promise<number> {
      void resolveOptionalOrganizationId(ctx);
      const rows = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(examAdmissions)
        .where(
          and(
            eq(examAdmissions.organizationId, organizationId),
            eq(examAdmissions.examId, examId),
            // Stable schedule ordinal: all live memberships (active +
            // consumed). Terminated rows were archived and hold no batch
            // slot anymore (ADR-030 D3 S2), so they are not ahead of anyone.
            or(
              lt(examAdmissions.joinedAt, joinedAt),
              and(
                eq(examAdmissions.joinedAt, joinedAt),
                lt(examAdmissions.id, id),
              ),
            ),
          ),
        );
      return rows[0]?.count ?? 0;
    },

    async countActiveAhead(
      ctx: TenantContext | RequestContext,
      organizationId: string,
      examId: string,
      joinedAt: Date,
      id: string,
    ): Promise<number> {
      void resolveOptionalOrganizationId(ctx);
      const rows = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(examAdmissions)
        .where(
          and(
            eq(examAdmissions.organizationId, organizationId),
            eq(examAdmissions.examId, examId),
            isNull(examAdmissions.consumedAt),
            // UI position ordering key: (joined_at, id) over active rows.
            or(
              lt(examAdmissions.joinedAt, joinedAt),
              and(
                eq(examAdmissions.joinedAt, joinedAt),
                lt(examAdmissions.id, id),
              ),
            ),
          ),
        );
      return rows[0]?.count ?? 0;
    },

    async admitOnce(
      ctx: TenantContext | RequestContext,
      id: string,
      admittedAt: Date,
    ): Promise<AdmissionRow | null> {
      void resolveOptionalOrganizationId(ctx);
      const rows = await db
        .update(examAdmissions)
        .set({ admittedAt, updatedAt: admittedAt })
        .where(
          and(eq(examAdmissions.id, id), isNull(examAdmissions.admittedAt)),
        )
        .returning();
      return rows[0] ? toRecord(rows[0]) : null;
    },

    async consumeActive(
      ctx: TenantContext | RequestContext,
      organizationId: string,
      examId: string,
      candidateId: string,
      consumedAt: Date,
      attemptId: string,
    ): Promise<AdmissionRow | null> {
      void resolveOptionalOrganizationId(ctx);
      const rows = await db
        .update(examAdmissions)
        .set({
          consumedAt,
          consumedAttemptId: attemptId,
          updatedAt: consumedAt,
        })
        .where(
          and(
            eq(examAdmissions.organizationId, organizationId),
            eq(examAdmissions.examId, examId),
            eq(examAdmissions.candidateId, candidateId),
            isNull(examAdmissions.consumedAt),
          ),
        )
        .returning();
      return rows[0] ? toRecord(rows[0]) : null;
    },

    /**
     * Write-once cancel/terminate (ADR-030 D3 "主动撤销" S2): inside the
     * session.revoke transaction, moves the candidate's unconsumed
     * membership into `exam_admission_terminations` (same id). Returns the
     * terminated row, or null when there is nothing to terminate (S1: no
     * membership row; S3: already consumed; repeat calls: already moved).
     * The row is never deleted — it stays the durable history the revoke
     * audit's terminatedAdmissionId points at.
     *
     * WHY one statement: the DELETE + archive INSERT must be atomic even when
     * a caller does not wrap the command, and the DELETE is the write-once
     * CAS (the row can only leave the live table once).
     */
    async cancelActiveForCandidateExam(
      ctx: TenantContext | RequestContext,
      organizationId: string,
      examId: string,
      candidateId: string,
      canceledAt: Date,
    ): Promise<AdmissionRow | null> {
      void resolveOptionalOrganizationId(ctx);
      const movedRows = (await db.execute<{ id: string }>(sql`
        WITH moved AS (
          DELETE FROM "exam_admissions"
          WHERE "organization_id" = ${organizationId}
            AND "exam_id" = ${examId}
            AND "candidate_id" = ${candidateId}
            AND "consumed_at" IS NULL
          RETURNING "id", "organization_id", "exam_id", "candidate_id",
                    "joined_at", "admitted_at"
        )
        INSERT INTO "exam_admission_terminations"
          ("id", "organization_id", "exam_id", "candidate_id",
           "joined_at", "admitted_at", "canceled_at")
        SELECT "id", "organization_id", "exam_id", "candidate_id",
               "joined_at", "admitted_at", ${canceledAt.toISOString()}::timestamptz
        FROM moved
        RETURNING "id"
      `)) as unknown as Array<{ id: string }>;
      const movedId = movedRows[0]?.id;
      if (!movedId) return null;
      const archived = await db
        .select()
        .from(examAdmissionTerminations)
        .where(eq(examAdmissionTerminations.id, movedId))
        .limit(1);
      return archived[0] ? toTerminatedRecord(archived[0]) : null;
    },

    /**
     * Operator listing over the durable queue: live memberships plus
     * terminated history (archived by cancelActiveForCandidateExam), ordered
     * by (joined_at, id) so the derivation's position math sees one stream.
     *
     * WHY one statement (UNION ALL): a cancel moves the row between the two
     * tables inside one transaction. Two independent reads can land on
     * opposite sides of that commit — under READ COMMITTED every statement
     * takes its own snapshot — so the same admission id would be listed twice
     * (live + archived) or briefly disappear. One statement is one snapshot:
     * every id is returned exactly once, in either its live or canceled state.
     *
     * Timestamps are projected as UTC ISO text because the raw driver returns
     * timestamptz as text; `AT TIME ZONE 'UTC'` pins the rendering regardless
     * of session TimeZone and `.US` keeps the stored microseconds (same
     * convention as clientEventRepo/recoveryRepo). `joined_at` is emitted a
     * second time as the raw timestamp because a set operation's ORDER BY can
     * only name output columns.
     */
    async listByExam(
      ctx: TenantContext | RequestContext,
      organizationId: string,
      examId: string,
    ): Promise<AdmissionRow[]> {
      void resolveOptionalOrganizationId(ctx);
      const joinedAtText = sql`to_char("joined_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
      const admittedAtText = sql`to_char("admitted_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
      const rows = (await db.execute(sql`
        SELECT
          "id",
          "organization_id" AS "organizationId",
          "exam_id" AS "examId",
          "candidate_id" AS "candidateId",
          ${joinedAtText} AS "joinedAt",
          "joined_at" AS "joinedAtSort",
          ${admittedAtText} AS "admittedAt",
          to_char("consumed_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "consumedAt",
          "consumed_attempt_id" AS "consumedAttemptId",
          NULL::text AS "canceledAt"
        FROM "exam_admissions"
        WHERE "organization_id" = ${organizationId}
          AND "exam_id" = ${examId}
        UNION ALL
        SELECT
          "id",
          "organization_id" AS "organizationId",
          "exam_id" AS "examId",
          "candidate_id" AS "candidateId",
          ${joinedAtText} AS "joinedAt",
          "joined_at" AS "joinedAtSort",
          ${admittedAtText} AS "admittedAt",
          NULL::text AS "consumedAt",
          NULL::text AS "consumedAttemptId",
          to_char("canceled_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "canceledAt"
        FROM "exam_admission_terminations"
        WHERE "organization_id" = ${organizationId}
          AND "exam_id" = ${examId}
        ORDER BY "joinedAtSort", "id"
      `)) as unknown as ListedAdmissionRow[];
      return rows.map(toListedRecord);
    },
  };
}

export type ExamAdmissionRepo = ReturnType<typeof createExamAdmissionRepo>;
