import { hashToken } from "@exam/auth/tokens";
import { createIssuerActorId } from "@exam/authz";
import type { TenantContext } from "@exam/db/types";
import type { createExternalResultQueryRepo } from "@exam/db/repository/externalResultQueryRepo";

/**
 * The Pull API's issuer resolution (ADR-031 D8.6 :1706-1725, #645 C5.9):
 * `Authorization: Bearer <api key>` → SHA-256 digest → external_issuers
 * digest lookup → the authenticated issuer and its repository TenantContext.
 *
 * FAIL-CLOSED (D8.6 :1709-1711, :1754-1756): unknown key, disabled issuer,
 * key mismatch and digest multi-hit all resolve to the SAME failure — the
 * caller answers one opaque 401 INTEGRATION_UNAUTHORIZED and no distinction
 * ever reaches the wire. A multi-row digest hit (structurally impossible
 * under the deployment-wide partial unique index, but reachable if that
 * invariant is ever broken) fails closed instead of picking a row. An empty
 * digest never matches (the column is nullable; a NULL digest issuer has no
 * credential to present).
 *
 * The boundary projects the repository tenant anchor here, once
 * (ADR-030 D9.3 amendment): `{ organizationId, auditActorId:
 * "issuer:<issuerId>" }` — without this projection the Pull read has no
 * compliant `auditActorId` for its same-transaction audit row
 * (auditWriter.resolveAuditActor, D12).
 *
 * OWNERSHIP: pure resolution — the module takes the query repo (or the DB
 * handle behind it) explicitly, reads no env, holds no Cookie logic and
 * never writes a reply; the Fastify boundary in plugins/auth.ts applies the
 * result.
 */

/** What one successful resolution hands to the route (D8.6 :1715-1725). */
export interface IntegrationIssuerPrincipal {
  issuerId: string;
  issuerKey: string;
  /** The issuer row's organization — the read's only tenant scope. */
  organizationId: string;
  /**
   * The repository tenant context the read and its audit run under: the issuer
   * brand actor (`issuer:<issuerId>`), not any user account.
   */
  tenant: TenantContext;
}

export type IntegrationIssuerResolution =
  | { ok: true; principal: IntegrationIssuerPrincipal }
  | { ok: false };

type ResultQueryRepo = ReturnType<typeof createExternalResultQueryRepo>;

/**
 * Resolves the presented Bearer credential to an enabled issuer. Every
 * failure — absent/malformed header, wrong scheme, zero digest rows,
 * multiple digest rows, disabled issuer — collapses into `{ ok: false }`.
 */
export async function resolveIntegrationIssuer(input: {
  /** The raw `authorization` header value, if the request presented one. */
  authorization: string | undefined;
  queryRepo: ResultQueryRepo;
}): Promise<IntegrationIssuerResolution> {
  const presented = parseBearerKey(input.authorization);
  if (presented === null) {
    return { ok: false };
  }
  const matches = await input.queryRepo.findByIssuerResultKeyDigest(
    hashToken(presented),
  );
  if (matches.length !== 1) {
    return { ok: false };
  }
  const issuer = matches[0]!;
  if (issuer.status !== "enabled") {
    return { ok: false };
  }
  return {
    ok: true,
    principal: {
      issuerId: issuer.id,
      issuerKey: issuer.issuerKey,
      organizationId: issuer.organizationId,
      tenant: {
        organizationId: issuer.organizationId,
        auditActorId: createIssuerActorId(issuer.id),
      },
    },
  };
}

/** Extracts the Bearer credential, or null for absent/malformed headers. */
function parseBearerKey(authorization: string | undefined): string | null {
  if (authorization === undefined) {
    return null;
  }
  const match = /^Bearer (.+)$/u.exec(authorization);
  if (match === null) {
    return null;
  }
  return match[1] ?? null;
}
