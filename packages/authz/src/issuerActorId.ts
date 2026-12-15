/**
 * External issuer audit-actor identity (ADR-031 D12 :1902-1906, #645 PR-4).
 *
 * The external issuer is the second non-`users` audit subject. The audit
 * log's `actor_id` column is a non-empty `text` with no FK, so the subject
 * is represented in the `issuer:<issuerId>` namespace — isomorphic to
 * `candidate:<candidateId>` and `system:<scanner>`, but with a
 * machine-checked issuer id. It is the only legitimate actor for
 * `integration.jit.provision` (D6 :1233-1236) and, in the PR-5 slice, for
 * `integration.result.pull`; a candidate-self-asserted or staff identity
 * must never stand in for it.
 *
 * This module is the ONLY place that builds or parses that namespace. A
 * plain string convention is not enough: out-of-namespace values must fail
 * loud (ADR-031 §D12), never produce an untracked actor or a
 * cross-organization audit reference.
 *
 * `external_issuers.organization_id` is the org anchor. The parser takes
 * the issuer row's organization and the audit row's organization and asserts
 * equality; it never queries the database (the caller already holds the
 * issuer row).
 */

/** Namespace prefix for external-issuer audit actors. */
export const ISSUER_ACTOR_PREFIX = "issuer:";

// PostgreSQL `uuid` accepts the canonical 8-4-4-4-12 hex shape (any version).
const UUID_SHAPE_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

declare const issuerActorIdBrand: unique symbol;

/**
 * Branded audit actor id in the `issuer:<issuerId>` namespace.
 * Only {@link createIssuerActorId} may mint one.
 */
export type IssuerActorId = `${typeof ISSUER_ACTOR_PREFIX}${string}` & {
  readonly [issuerActorIdBrand]: true;
};

/** Parsed issuer actor reference with the org anchor already checked. */
export interface ParsedIssuerActorId {
  /** The raw issuer id (a UUID). */
  issuerId: string;
  /** The branded audit actor id (`issuer:<issuerId>`). */
  actorId: IssuerActorId;
}

/**
 * Builds the audit actor id for an external issuer row.
 *
 * Throws on anything that is not a UUID-shaped issuer id — a malformed id
 * would create an audit actor that can never be resolved back to an issuer.
 */
export function createIssuerActorId(issuerId: string): IssuerActorId {
  if (!UUID_SHAPE_RE.test(issuerId)) {
    throw new Error(
      `Invalid issuer id for audit actor (expected a UUID): ${issuerId}`,
    );
  }
  return `${ISSUER_ACTOR_PREFIX}${issuerId}` as IssuerActorId;
}

/**
 * Parses an audit actor id in the issuer namespace and checks its
 * organization anchor.
 *
 * @param actorId - The stored `audit_logs.actor_id` value.
 * @param scope.issuerOrganizationId - The issuer row's organization.
 * @param scope.organizationId - The audit row's organization.
 *
 * Throws when the prefix is wrong, the suffix is not a UUID, or the two
 * organizations differ (a cross-organization issuer actor is out of bounds,
 * exactly like a cross-organization candidate actor).
 */
export function parseIssuerActorId(
  actorId: string,
  scope: { issuerOrganizationId: string; organizationId: string },
): ParsedIssuerActorId {
  if (!actorId.startsWith(ISSUER_ACTOR_PREFIX)) {
    throw new Error(
      `Audit actor id is not in the ${ISSUER_ACTOR_PREFIX} namespace: ${actorId}`,
    );
  }
  const issuerId = actorId.slice(ISSUER_ACTOR_PREFIX.length);
  if (!UUID_SHAPE_RE.test(issuerId)) {
    throw new Error(`Issuer audit actor has a malformed issuer id: ${actorId}`);
  }
  if (!scope.issuerOrganizationId || !scope.organizationId) {
    throw new Error(
      "Issuer audit actor organization anchor requires both organizations",
    );
  }
  if (scope.issuerOrganizationId !== scope.organizationId) {
    throw new Error(
      `Issuer audit actor organization mismatch: issuer=${scope.issuerOrganizationId} audit=${scope.organizationId}`,
    );
  }
  return { issuerId, actorId: actorId as IssuerActorId };
}

/** Type guard for a branded issuer audit actor id (prefix + UUID shape). */
export function isIssuerActorId(value: string): value is IssuerActorId {
  return (
    value.startsWith(ISSUER_ACTOR_PREFIX) &&
    UUID_SHAPE_RE.test(value.slice(ISSUER_ACTOR_PREFIX.length))
  );
}
