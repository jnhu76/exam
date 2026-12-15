import { and, eq, isNull } from "drizzle-orm";
import { ConflictError, NotFoundError } from "@exam/domain";
import type { RequestContext } from "@exam/domain";
import { admissionSessions, launchGrants } from "../schema/pg.js";
import type { Database, TenantContext } from "../types.js";
import { resolveOrganizationId } from "./baseRepo.js";

type GrantSelect = typeof launchGrants.$inferSelect;

/** Plain launch-grant row (framework-free). */
export interface LaunchGrantRow {
  id: string;
  organizationId: string;
  issuerId: string;
  jti: string;
  externalSubject: string;
  externalExamKey: string;
  examId: string;
  candidateProfileId: string | null;
  iat: Date;
  expiresAt: Date;
  consumedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Named non-retryable replay conflict (D7): UNIQUE (issuer_id, jti) already
 * holds, so this LaunchGrant was consumed before. The route maps it to the
 * same-shape 401 LAUNCH_GRANT_INVALID; the thrown type keeps the conflict
 * deterministic instead of a raw unique_violation or a generic 409, and
 * `executeInTransaction` never retries it (23505 is not retryable).
 */
export class LaunchGrantReplayConflict extends Error {
  constructor(cause?: unknown) {
    super(
      "LaunchGrant replay: the (issuer_id, jti) pair was already consumed",
      {
        cause,
      },
    );
    this.name = "LaunchGrantReplayConflict";
  }
}

const ISSUER_JTI_UNIQUE = "launch_grants_issuer_jti_unique";

/**
 * Walks the wrapped pg error chain for THE ONE replay constraint. Every
 * other 23505 must surface raw — Mode D never translates unique violations
 * (D7 arbitrates replay only through this named index). postgres-js
 * surfaces the constraint as `constraint_name` on the cause; read both
 * spellings the same way the command orchestrators do.
 */
function isIssuerJtiReplay(err: unknown): boolean {
  let current: unknown = err;
  while (current && typeof current === "object") {
    const candidate = current as {
      code?: string;
      constraint?: string;
      constraint_name?: string;
      cause?: unknown;
    };
    const constraint = candidate.constraint ?? candidate.constraint_name;
    if (candidate.code === "23505" && constraint === ISSUER_JTI_UNIQUE) {
      return true;
    }
    current = candidate.cause;
  }
  return false;
}

function toRow(row: GrantSelect): LaunchGrantRow {
  return {
    id: row.id,
    organizationId: row.organizationId,
    issuerId: row.issuerId,
    jti: row.jti,
    externalSubject: row.externalSubject,
    externalExamKey: row.externalExamKey,
    examId: row.examId,
    candidateProfileId: row.candidateProfileId,
    iat: row.iat,
    expiresAt: row.expiresAt,
    consumedAt: row.consumedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * LaunchGrant evidence rows (ADR-031 D7, #645): the replay-control
 * authority. Rows are insert-only — never updated, never deleted — except
 * `pinCandidateProfile`, the single in-transaction update that pins the
 * candidate the grant was redeemed for (the JIT exception: the profile may
 * be created after the grant insert inside the launch transaction).
 *
 * TIME COLUMNS (P5 ruling): `iat`/`expiresAt` mirror the token's own
 * iat/exp claims verbatim; `consumedAt` is the server receive time the
 * caller observed. Expiry and freshness are judged at verification time
 * (D4.1), never from a stored derived value such as consumed_at + a TTL.
 */
export function createLaunchGrantRepo(db: Database) {
  const orgId = (ctx: TenantContext | RequestContext) =>
    resolveOrganizationId(ctx);

  return {
    /**
     * Inserts the evidence row inside the launch transaction. The
     * (issuer_id, jti) unique index arbitrates replay atomically: a replay
     * — sequential or concurrent — throws the named non-retryable
     * `LaunchGrantReplayConflict`, the caller's whole transaction rolls
     * back, and no session side effect survives.
     */
    async insert(
      ctx: TenantContext | RequestContext,
      input: {
        issuerId: string;
        jti: string;
        externalSubject: string;
        externalExamKey: string;
        examId: string;
        iat: Date;
        expiresAt: Date;
        consumedAt: Date;
      },
    ): Promise<LaunchGrantRow> {
      try {
        const inserted = await db
          .insert(launchGrants)
          .values({
            id: crypto.randomUUID(),
            organizationId: orgId(ctx),
            issuerId: input.issuerId,
            jti: input.jti,
            externalSubject: input.externalSubject,
            externalExamKey: input.externalExamKey,
            examId: input.examId,
            candidateProfileId: null,
            iat: input.iat,
            expiresAt: input.expiresAt,
            consumedAt: input.consumedAt,
            createdAt: input.consumedAt,
            updatedAt: input.consumedAt,
          })
          .returning();
        return toRow(inserted[0]!);
      } catch (err) {
        if (isIssuerJtiReplay(err)) throw new LaunchGrantReplayConflict(err);
        throw err;
      }
    },

    /**
     * Pins the redeemed candidate inside the SAME transaction (D7 step 7 —
     * the row's only update). First-binding CAS on `candidateProfile_id IS
     * NULL`: a second pin either converges on the same candidate or throws,
     * so the evidence row can never be re-attributed.
     */
    async pinCandidateProfile(
      ctx: TenantContext | RequestContext,
      input: { grantId: string; candidateProfileId: string; now: Date },
    ): Promise<void> {
      const updated = await db
        .update(launchGrants)
        .set({
          candidateProfileId: input.candidateProfileId,
          updatedAt: input.now,
        })
        .where(
          and(
            eq(launchGrants.organizationId, orgId(ctx)),
            eq(launchGrants.id, input.grantId),
            isNull(launchGrants.candidateProfileId),
          ),
        )
        .returning({ id: launchGrants.id });
      if (updated.length > 0) return;

      const rows = await db
        .select({ candidateProfileId: launchGrants.candidateProfileId })
        .from(launchGrants)
        .where(
          and(
            eq(launchGrants.organizationId, orgId(ctx)),
            eq(launchGrants.id, input.grantId),
          ),
        )
        .limit(1);
      const current = rows[0];
      if (!current) throw new NotFoundError("LaunchGrant not found");
      if (current.candidateProfileId === input.candidateProfileId) return;
      throw new ConflictError(
        "LaunchGrant is already pinned to another candidate",
      );
    },

    /**
     * Live federated sessions granted by one issuer — the revoke targets of
     * the disable command (D3.3): issuer → its grants → their unrevoked
     * sessions, in the same transaction, under READ COMMITTED so a
     * concurrently committed launch is visible before the batch revoke.
     */
    async listActiveSessionIdsByIssuerId(
      ctx: TenantContext | RequestContext,
      issuerId: string,
    ): Promise<string[]> {
      const rows = await db
        .select({ id: admissionSessions.id })
        .from(launchGrants)
        .innerJoin(
          admissionSessions,
          and(
            eq(admissionSessions.organizationId, launchGrants.organizationId),
            eq(admissionSessions.launchGrantId, launchGrants.id),
          ),
        )
        .where(
          and(
            eq(launchGrants.organizationId, orgId(ctx)),
            eq(launchGrants.issuerId, issuerId),
            isNull(admissionSessions.revokedAt),
          ),
        );
      return rows.map((row) => row.id);
    },
  };
}

export type LaunchGrantRepo = ReturnType<typeof createLaunchGrantRepo>;
