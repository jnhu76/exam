import { and, eq } from "drizzle-orm";
import type { RequestContext } from "@exam/domain";
import {
  externalIdentityBindings,
  externalIdentityRebindRequests,
} from "../schema/pg.js";
import type { Database, TenantContext } from "../types.js";
import { resolveOrganizationId } from "./baseRepo.js";
import { createCandidateRepo } from "./candidateRepo.js";

/**
 * Walks the wrapped pg error chain for exactly ONE constraint — the
 * (organization, issuer, external_subject) active partial unique — the JIT
 * first-entry convergence arbiter (D6 :1216). Every other 23505 must
 * surface raw.
 */
function isSubjectActiveUniqueConflict(err: unknown): boolean {
  let current: unknown = err;
  while (current && typeof current === "object") {
    const candidate = current as {
      code?: string;
      constraint?: string;
      constraint_name?: string;
      cause?: unknown;
    };
    const constraint = candidate.constraint ?? candidate.constraint_name;
    if (
      candidate.code === "23505" &&
      constraint ===
        "external_identity_bindings_org_issuer_subject_active_unique"
    ) {
      return true;
    }
    current = candidate.cause;
  }
  return false;
}

type BindingSelect = typeof externalIdentityBindings.$inferSelect;
type RebindSelect = typeof externalIdentityRebindRequests.$inferSelect;

/** Plain external-identity-binding row (framework-free). */
export interface ExternalIdentityBindingRow {
  id: string;
  organizationId: string;
  issuerId: string;
  externalSubject: string;
  candidateProfileId: string;
  status: "active" | "revoked";
  revokedAt: Date | null;
  revokedBy: string | null;
  origin: "staff" | "jit";
  createdBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** Plain privileged-rebind request row (framework-free). */
export interface ExternalIdentityRebindRequestRow {
  id: string;
  organizationId: string;
  identityBindingId: string;
  fromCandidateProfileId: string;
  toCandidateProfileId: string;
  requestedBy: string;
  requestedAt: Date;
  status: "pending" | "approved" | "cancelled" | "expired";
  approvedBy: string | null;
  approvedAt: Date | null;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

function toRow(row: BindingSelect): ExternalIdentityBindingRow {
  return {
    id: row.id,
    organizationId: row.organizationId,
    issuerId: row.issuerId,
    externalSubject: row.externalSubject,
    candidateProfileId: row.candidateProfileId,
    status: row.status,
    revokedAt: row.revokedAt,
    revokedBy: row.revokedBy,
    origin: row.origin,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toRebindRow(row: RebindSelect): ExternalIdentityRebindRequestRow {
  return {
    id: row.id,
    organizationId: row.organizationId,
    identityBindingId: row.identityBindingId,
    fromCandidateProfileId: row.fromCandidateProfileId,
    toCandidateProfileId: row.toCandidateProfileId,
    requestedBy: row.requestedBy,
    requestedAt: row.requestedAt,
    status: row.status,
    approvedBy: row.approvedBy,
    approvedAt: row.approvedAt,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * External identity bindings and their two-step privileged rebinds
 * (ADR-031 D5.1, #645).
 *
 * INVARIANT (two partial UNIQUE indexes, D5.1): while active, one external
 * identity maps to at most ONE candidate, and one candidate holds at most
 * one external identity PER ISSUER. The repository never translates these
 * conflicts — the named constraint surfaces raw so the route maps each
 * deterministic shape (subject already bound vs. candidate already bound);
 * only the launch-grant replay is a named translation (D7). Revoking a
 * binding frees both uniqueness sides immediately (WHERE status='active').
 */
export function createExternalIdentityBindingRepo(db: Database) {
  const orgId = (ctx: TenantContext | RequestContext) =>
    resolveOrganizationId(ctx);

  return {
    /**
     * Creates an active binding. `origin='staff'` records the operating
     * staff actor in `createdBy`; `origin='jit'` stays NULL — the JIT basis
     * lives in the same-transaction integration.jit.provision audit row.
     */
    async create(
      ctx: TenantContext | RequestContext,
      input: {
        issuerId: string;
        externalSubject: string;
        candidateProfileId: string;
        origin: "staff" | "jit";
        createdBy: string | null;
      },
    ): Promise<ExternalIdentityBindingRow> {
      const inserted = await db
        .insert(externalIdentityBindings)
        .values({
          id: crypto.randomUUID(),
          organizationId: orgId(ctx),
          issuerId: input.issuerId,
          externalSubject: input.externalSubject,
          candidateProfileId: input.candidateProfileId,
          status: "active",
          origin: input.origin,
          createdBy: input.createdBy,
        })
        .returning();
      return toRow(inserted[0]!);
    },

    /**
     * JIT provisioning composite (ADR-031 D6/D7 step 6): the speculative
     * federated profile + binding(origin='jit') pair inside ONE savepoint.
     * Returns `null` when the (organization, issuer, external_subject)
     * active partial unique conflicts — the JIT-race loser's convergence
     * signal. The savepoint rolls ONLY the speculative rows back, so the
     * loser (under READ COMMITTED) can re-read the winner's committed
     * binding and converge on the same candidate with no 23505 reaching
     * the route (D6 :1216). Every other error propagates.
     */
    async provisionForLaunch(
      ctx: TenantContext | RequestContext,
      input: { issuerId: string; externalSubject: string; now: Date },
    ): Promise<{ profileId: string; bindingId: string } | null> {
      try {
        return await db.transaction(async (tx) => {
          const candidateRepo = createCandidateRepo(tx);
          const profile = await candidateRepo.createUnboundProfile(ctx, {
            source: "federated",
            now: input.now,
          });
          const binding = await createExternalIdentityBindingRepo(tx).create(
            ctx,
            {
              issuerId: input.issuerId,
              externalSubject: input.externalSubject,
              candidateProfileId: profile.id,
              origin: "jit",
              createdBy: null,
            },
          );
          return { profileId: profile.id, bindingId: binding.id };
        });
      } catch (err) {
        if (isSubjectActiveUniqueConflict(err)) return null;
        throw err;
      }
    },

    /**
     * Launch identity resolution face (ADR-031 D7 step 5 / D6 conflict
     * table): reads ALL binding rows for (issuer, external_subject) and
     * splits them into the active row (at most one, by the partial unique)
     * and the mere existence of revoked rows. The distinction is the D6
     * :1218 rule's data face — a revoked-only identity is a hard reject
     * even under double JIT authorization, while a never-bound identity may
     * JIT-provision. status-agnostic on purpose; callers judge via
     * planFederatedAdmission.
     */
    async resolveForLaunch(
      ctx: TenantContext | RequestContext,
      issuerId: string,
      externalSubject: string,
    ): Promise<{
      active: ExternalIdentityBindingRow | null;
      revokedExists: boolean;
    }> {
      const rows = await db
        .select()
        .from(externalIdentityBindings)
        .where(
          and(
            eq(externalIdentityBindings.organizationId, orgId(ctx)),
            eq(externalIdentityBindings.issuerId, issuerId),
            eq(externalIdentityBindings.externalSubject, externalSubject),
          ),
        );
      let active: ExternalIdentityBindingRow | null = null;
      let revokedExists = false;
      for (const row of rows) {
        const mapped = toRow(row);
        if (mapped.status === "active") active = mapped;
        else revokedExists = true;
      }
      return { active, revokedExists };
    },

    /**
     * Launch identity resolution (D7 step 5): issuer-namespaced and
     * active-only — issuer A's subject must never hit issuer B's binding,
     * and a revoked binding no longer authorizes anyone.
     */
    async findActiveByIssuerAndSubject(
      ctx: TenantContext | RequestContext,
      issuerId: string,
      externalSubject: string,
    ): Promise<ExternalIdentityBindingRow | null> {
      const rows = await db
        .select()
        .from(externalIdentityBindings)
        .where(
          and(
            eq(externalIdentityBindings.organizationId, orgId(ctx)),
            eq(externalIdentityBindings.issuerId, issuerId),
            eq(externalIdentityBindings.externalSubject, externalSubject),
            eq(externalIdentityBindings.status, "active"),
          ),
        )
        .limit(1);
      return rows[0] ? toRow(rows[0]) : null;
    },

    /**
     * The mirror image of the subject lookup for the bind command's second
     * partial unique (D5.1 :1060): one candidate holds at most one external
     * identity PER ISSUER while active.
     */
    async findActiveByIssuerAndProfile(
      ctx: TenantContext | RequestContext,
      issuerId: string,
      candidateProfileId: string,
    ): Promise<ExternalIdentityBindingRow | null> {
      const rows = await db
        .select()
        .from(externalIdentityBindings)
        .where(
          and(
            eq(externalIdentityBindings.organizationId, orgId(ctx)),
            eq(externalIdentityBindings.issuerId, issuerId),
            eq(externalIdentityBindings.candidateProfileId, candidateProfileId),
            eq(externalIdentityBindings.status, "active"),
          ),
        )
        .limit(1);
      return rows[0] ? toRow(rows[0]) : null;
    },

    /**
     * Expiry CAS (D5.1 :1137-1138): a review of an expired request marks the
     * row `expired` on its way out — there is no background loop.
     */
    async expireRebindRequest(
      ctx: TenantContext | RequestContext,
      input: { requestId: string; now: Date },
    ): Promise<ExternalIdentityRebindRequestRow | null> {
      const updated = await db
        .update(externalIdentityRebindRequests)
        .set({ status: "expired", updatedAt: input.now })
        .where(
          and(
            eq(externalIdentityRebindRequests.organizationId, orgId(ctx)),
            eq(externalIdentityRebindRequests.id, input.requestId),
            eq(externalIdentityRebindRequests.status, "pending"),
          ),
        )
        .returning();
      return updated[0] ? toRebindRow(updated[0]) : null;
    },

    /**
     * Tenant-scoped row lock for the bind/unbind lock order (issuer →
     * binding → target profile). Foreign-org ids return null.
     */
    async findByIdForUpdate(
      ctx: TenantContext | RequestContext,
      identityBindingId: string,
    ): Promise<ExternalIdentityBindingRow | null> {
      const rows = await db
        .select()
        .from(externalIdentityBindings)
        .for("update")
        .where(
          and(
            eq(externalIdentityBindings.organizationId, orgId(ctx)),
            eq(externalIdentityBindings.id, identityBindingId),
          ),
        );
      return rows[0] ? toRow(rows[0]) : null;
    },

    /** Unbind (D5.1): one-way CAS on the active status. */
    async revokeById(
      ctx: TenantContext | RequestContext,
      input: { identityBindingId: string; revokedBy: string; now: Date },
    ): Promise<ExternalIdentityBindingRow | null> {
      const updated = await db
        .update(externalIdentityBindings)
        .set({
          status: "revoked",
          revokedAt: input.now,
          revokedBy: input.revokedBy,
          updatedAt: input.now,
        })
        .where(
          and(
            eq(externalIdentityBindings.organizationId, orgId(ctx)),
            eq(externalIdentityBindings.id, input.identityBindingId),
            eq(externalIdentityBindings.status, "active"),
          ),
        )
        .returning();
      return updated[0] ? toRow(updated[0]) : null;
    },

    /**
     * Opens the privileged rebind request (D5.1 two-step): from → to on one
     * binding. The pending partial UNIQUE keeps the review single-slot; a
     * second concurrent request surfaces as the raw named 23505.
     */
    async createRebindRequest(
      ctx: TenantContext | RequestContext,
      input: {
        identityBindingId: string;
        fromCandidateProfileId: string;
        toCandidateProfileId: string;
        requestedBy: string;
        requestedAt: Date;
      },
    ): Promise<ExternalIdentityRebindRequestRow> {
      const inserted = await db
        .insert(externalIdentityRebindRequests)
        .values({
          id: crypto.randomUUID(),
          organizationId: orgId(ctx),
          identityBindingId: input.identityBindingId,
          fromCandidateProfileId: input.fromCandidateProfileId,
          toCandidateProfileId: input.toCandidateProfileId,
          requestedBy: input.requestedBy,
          requestedAt: input.requestedAt,
          status: "pending",
        })
        .returning();
      return toRebindRow(inserted[0]!);
    },

    /** The single open review slot for one binding, if any. */
    async findPendingRebindRequestByBindingId(
      ctx: TenantContext | RequestContext,
      identityBindingId: string,
    ): Promise<ExternalIdentityRebindRequestRow | null> {
      const rows = await db
        .select()
        .from(externalIdentityRebindRequests)
        .where(
          and(
            eq(externalIdentityRebindRequests.organizationId, orgId(ctx)),
            eq(
              externalIdentityRebindRequests.identityBindingId,
              identityBindingId,
            ),
            eq(externalIdentityRebindRequests.status, "pending"),
          ),
        )
        .limit(1);
      return rows[0] ? toRebindRow(rows[0]) : null;
    },

    /** Unanchored by-request-id read for the rebind review route. */
    async findRebindRequestById(
      ctx: TenantContext | RequestContext,
      requestId: string,
    ): Promise<ExternalIdentityRebindRequestRow | null> {
      const rows = await db
        .select()
        .from(externalIdentityRebindRequests)
        .where(
          and(
            eq(externalIdentityRebindRequests.organizationId, orgId(ctx)),
            eq(externalIdentityRebindRequests.id, requestId),
          ),
        )
        .limit(1);
      return rows[0] ? toRebindRow(rows[0]) : null;
    },

    /**
     * Reviewer approval CAS (D5.1 step 2 — the reviewer ≠ requester rule is
     * the command boundary's job): only a pending request can be approved;
     * null maps to the route's conflict response.
     */
    async approveRebindRequest(
      ctx: TenantContext | RequestContext,
      input: { requestId: string; approvedBy: string; now: Date },
    ): Promise<ExternalIdentityRebindRequestRow | null> {
      const updated = await db
        .update(externalIdentityRebindRequests)
        .set({
          status: "approved",
          approvedBy: input.approvedBy,
          approvedAt: input.now,
          updatedAt: input.now,
        })
        .where(
          and(
            eq(externalIdentityRebindRequests.organizationId, orgId(ctx)),
            eq(externalIdentityRebindRequests.id, input.requestId),
            eq(externalIdentityRebindRequests.status, "pending"),
          ),
        )
        .returning();
      return updated[0] ? toRebindRow(updated[0]) : null;
    },

    /** Requester/timeout cancellation CAS on the pending state. */
    async cancelRebindRequest(
      ctx: TenantContext | RequestContext,
      input: { requestId: string; now: Date },
    ): Promise<ExternalIdentityRebindRequestRow | null> {
      const updated = await db
        .update(externalIdentityRebindRequests)
        .set({ status: "cancelled", updatedAt: input.now })
        .where(
          and(
            eq(externalIdentityRebindRequests.organizationId, orgId(ctx)),
            eq(externalIdentityRebindRequests.id, input.requestId),
            eq(externalIdentityRebindRequests.status, "pending"),
          ),
        )
        .returning();
      return updated[0] ? toRebindRow(updated[0]) : null;
    },
  };
}

export type ExternalIdentityBindingRepo = ReturnType<
  typeof createExternalIdentityBindingRepo
>;
