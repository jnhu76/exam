import type { Database, TenantContext } from "@exam/db/types";
import type { RequestContext } from "@exam/domain";
import { createExternalIssuerRepo } from "@exam/db/repository/externalIssuerRepo";
import { ISSUER_ACTOR_PREFIX } from "@exam/authz";

/**
 * Issuer display projection loader (ADR-031 D12 :1907-1910, #645).
 *
 * The audit read surface's `issuer:<issuerId>` actors project to the
 * issuer's `display_name` through this ONE loader — the same discipline as
 * `candidateDisplay.ts` for `candidate:` actors. An issuer id that resolves
 * to nothing still renders with an EXPLICIT placeholder: the row is never
 * dropped because its actor name is unresolved, and the raw internal UUID
 * is never exposed as a display name.
 */

/** i18n-copy-allow: audit display placeholder — issuer row no longer resolvable. */
export const ISSUER_DISPLAY_PLACEHOLDER = "已删除签发方";

export async function resolveIssuerActorNames(
  db: Database,
  ctx: TenantContext | RequestContext,
  actorIds: readonly string[],
): Promise<Map<string, string>> {
  const issuerIds = [
    ...new Set(
      actorIds
        .filter((id) => id.startsWith(ISSUER_ACTOR_PREFIX))
        .map((id) => id.slice(ISSUER_ACTOR_PREFIX.length)),
    ),
  ];
  const resolved = new Map<string, string>();
  if (issuerIds.length === 0) return resolved;
  const names = await createExternalIssuerRepo(db).listDisplayNamesByIds(
    ctx,
    issuerIds,
  );
  for (const issuerId of issuerIds) {
    resolved.set(
      `${ISSUER_ACTOR_PREFIX}${issuerId}`,
      names.get(issuerId) ?? ISSUER_DISPLAY_PLACEHOLDER,
    );
  }
  return resolved;
}
