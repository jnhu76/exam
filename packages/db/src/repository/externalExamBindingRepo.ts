import { and, eq } from "drizzle-orm";
import type { RequestContext } from "@exam/domain";
import { externalExamBindings } from "../schema/pg.js";
import type { Database, TenantContext } from "../types.js";
import { resolveOrganizationId } from "./baseRepo.js";

type BindingSelect = typeof externalExamBindings.$inferSelect;

/** Plain external-exam-binding row (framework-free). */
export interface ExternalExamBindingRow {
  id: string;
  organizationId: string;
  issuerId: string;
  externalExamKey: string;
  examId: string;
  allowJitEnrollment: boolean;
  status: "active" | "revoked";
  createdBy: string | null;
  revokedAt: Date | null;
  revokedBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}

function toRow(row: BindingSelect): ExternalExamBindingRow {
  return {
    id: row.id,
    organizationId: row.organizationId,
    issuerId: row.issuerId,
    externalExamKey: row.externalExamKey,
    examId: row.examId,
    allowJitEnrollment: row.allowJitEnrollment,
    status: row.status,
    createdBy: row.createdBy,
    revokedAt: row.revokedAt,
    revokedBy: row.revokedBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * External exam bindings (ADR-031 D5.2, #645).
 *
 * PROTOCOL: the binding only SELECTS the exam; it never redefines the
 * exam's lifecycle, policy, snapshot, timing or grading, and no federated
 * command may write the exams row. `allowJitEnrollment` is E1's second
 * authorization gate — JIT runs only when the issuer's `allowJit` AND this
 * flag are both on (D6). The two active partial UNIQUE constraints surface
 * raw with their constraint names; no translation (only the launch-grant
 * replay is a named translation, D7).
 */
export function createExternalExamBindingRepo(db: Database) {
  const orgId = (ctx: TenantContext | RequestContext) =>
    resolveOrganizationId(ctx);

  return {
    /** Creates an active binding (D5.2 create command's write face). */
    async create(
      ctx: TenantContext | RequestContext,
      input: {
        issuerId: string;
        externalExamKey: string;
        examId: string;
        allowJitEnrollment: boolean;
        createdBy: string | null;
      },
    ): Promise<ExternalExamBindingRow> {
      const inserted = await db
        .insert(externalExamBindings)
        .values({
          id: crypto.randomUUID(),
          organizationId: orgId(ctx),
          issuerId: input.issuerId,
          externalExamKey: input.externalExamKey,
          examId: input.examId,
          allowJitEnrollment: input.allowJitEnrollment,
          status: "active",
          createdBy: input.createdBy,
        })
        .returning();
      return toRow(inserted[0]!);
    },

    /**
     * Launch-time resolution (D4.2 step 9): issuer-namespaced,
     * active-only — a revoked binding no longer admits anyone through the
     * public endpoint (D3.3-adjacent kill switch).
     */
    async findActiveByIssuerAndExamKey(
      ctx: TenantContext | RequestContext,
      issuerId: string,
      externalExamKey: string,
    ): Promise<ExternalExamBindingRow | null> {
      const rows = await db
        .select()
        .from(externalExamBindings)
        .where(
          and(
            eq(externalExamBindings.organizationId, orgId(ctx)),
            eq(externalExamBindings.issuerId, issuerId),
            eq(externalExamBindings.externalExamKey, externalExamKey),
            eq(externalExamBindings.status, "active"),
          ),
        )
        .limit(1);
      return rows[0] ? toRow(rows[0]) : null;
    },

    /**
     * Tenant-scoped row lock for the D7 launch transaction's step-3
     * re-check (ADR-031 :1313): the binding is re-read FOR UPDATE after the
     * exam and issuer locks so a concurrent revocation (D5.2) that
     * committed first is observed here. Foreign-org ids return null.
     */
    async findByIdForUpdate(
      ctx: TenantContext | RequestContext,
      examBindingId: string,
    ): Promise<ExternalExamBindingRow | null> {
      const rows = await db
        .select()
        .from(externalExamBindings)
        .for("update")
        .where(
          and(
            eq(externalExamBindings.organizationId, orgId(ctx)),
            eq(externalExamBindings.id, examBindingId),
          ),
        );
      return rows[0] ? toRow(rows[0]) : null;
    },

    /**
     * Exam-namespaced active bindings — the data face of the
     * roster-enable clearance predicate "no active federated exam binding"
     * (D2.5): every issuer's live binding on ONE exam, revoked rows
     * excluded.
     */
    async listActiveByExamId(
      ctx: TenantContext | RequestContext,
      examId: string,
    ): Promise<ExternalExamBindingRow[]> {
      const rows = await db
        .select()
        .from(externalExamBindings)
        .where(
          and(
            eq(externalExamBindings.organizationId, orgId(ctx)),
            eq(externalExamBindings.examId, examId),
            eq(externalExamBindings.status, "active"),
          ),
        );
      return rows.map(toRow);
    },
  };
}

export type ExternalExamBindingRepo = ReturnType<
  typeof createExternalExamBindingRepo
>;
