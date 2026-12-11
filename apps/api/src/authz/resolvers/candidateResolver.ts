import type { FastifyBaseLogger } from "fastify";
import type { Database, TenantContext } from "@exam/db/types";
import { createCandidateRepo } from "@exam/db/repository/candidateRepo";
import {
  Scope,
  type ResolverContext,
  type ResolvedScope,
  type DeniedScope,
  type ScopeResolver,
} from "@exam/authz";
import { resolveAuthorizationChain } from "./attemptResolver.js";

function repoCtx(ctx: ResolverContext): TenantContext {
  return {
    actorId: ctx.actorId,
    organizationId: ctx.organizationId,
    role: "Admin" as TenantContext["role"],
    permissions: [],
  };
}

/**
 * Scope.Candidate resolver (ADR-030 D3 / D7 step 4, #645): resolves a
 * candidate profile id to its Candidate scope under the org anchor, with
 * the same deny semantics as the other resolvers — 404 resource_not_found
 * for a missing id (anti-enumeration), 403 for a cross-organization id,
 * 503 resolver_error on a DB failure. The chain is the profile itself: the
 * candidate profile is the scope resource (its user binding, if any, is a
 * projection the own-scope capabilities read separately).
 *
 * Before this resolver the `candidate` ResolverKey was declared
 * (packages/authz resolver.ts) but never registered, so Scope.Candidate
 * routes were not executable — ADR-030 D3 marks registering it as an
 * explicit implementation obligation of the binding-command slice.
 */
export function createCandidateResolver(
  db: Database,
  logger?: FastifyBaseLogger,
): ScopeResolver {
  return {
    key: "candidate",
    async resolve(ctx, ref): Promise<ResolvedScope | DeniedScope> {
      return resolveAuthorizationChain({
        logger,
        ctx,
        resourceId: ref.id,
        resolver: "candidate",
        scope: Scope.Candidate,
        load: async () => {
          const row = await createCandidateRepo(db).findById(
            repoCtx(ctx),
            ref.id,
          );
          return row
            ? {
                resourceId: row.id,
                resourceOrganizationId: row.organizationId,
                organizationIds: [row.organizationId],
                chain: [{ type: "candidate" as const, id: row.id }],
              }
            : null;
        },
      });
    },
  };
}
