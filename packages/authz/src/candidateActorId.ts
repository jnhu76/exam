/**
 * Candidate audit-actor identity (ADR-030 D4 / Q3-a).
 *
 * A candidate without an account is a first-class audit subject. The audit
 * log's `actor_id` column is a non-empty `text` with no FK, so the subject is
 * represented in the `candidate:<candidateId>` namespace — the same shape as
 * `system:<scanner>`, but with a machine-checked candidate id.
 *
 * This module is the ONLY place that builds or parses that namespace. A plain
 * string convention is not enough: out-of-namespace values must fail loud
 * (ADR §3.9), never produce an untracked actor or a cross-organization audit
 * reference.
 *
 * `candidate_profiles.organization_id` is the org anchor. The parser takes
 * the candidate row's organization and the audit row's organization and
 * asserts equality; it never queries the database (the caller already holds
 * the candidate row).
 */

/** Namespace prefix for account-less candidate audit actors. */
export const CANDIDATE_ACTOR_PREFIX = "candidate:";

// PostgreSQL `uuid` accepts the canonical 8-4-4-4-12 hex shape (any version).
const UUID_SHAPE_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

declare const candidateActorIdBrand: unique symbol;

/**
 * Branded audit actor id in the `candidate:<candidateId>` namespace.
 * Only {@link createCandidateActorId} may mint one.
 */
export type CandidateActorId = `${typeof CANDIDATE_ACTOR_PREFIX}${string}` & {
  readonly [candidateActorIdBrand]: true;
};

/** Parsed candidate actor reference with the org anchor already checked. */
export interface ParsedCandidateActorId {
  /** The raw candidate profile id (a UUID). */
  candidateId: string;
  /** The branded audit actor id (`candidate:<candidateId>`). */
  actorId: CandidateActorId;
}

/**
 * Builds the audit actor id for a candidate profile.
 *
 * Throws on anything that is not a UUID-shaped candidate id — a malformed id
 * would create an audit actor that can never be resolved back to a profile.
 */
export function createCandidateActorId(candidateId: string): CandidateActorId {
  if (!UUID_SHAPE_RE.test(candidateId)) {
    throw new Error(
      `Invalid candidate id for audit actor (expected a UUID): ${candidateId}`,
    );
  }
  return `${CANDIDATE_ACTOR_PREFIX}${candidateId}` as CandidateActorId;
}

/**
 * Parses an audit actor id in the candidate namespace and checks its
 * organization anchor.
 *
 * @param actorId - The stored `audit_logs.actor_id` value.
 * @param scope.candidateOrganizationId - The candidate profile's organization.
 * @param scope.organizationId - The audit row's organization.
 *
 * Throws when the prefix is wrong, the suffix is not a UUID, or the two
 * organizations differ (a cross-organization candidate actor is out of
 * bounds, exactly like a cross-organization user actor).
 */
export function parseCandidateActorId(
  actorId: string,
  scope: { candidateOrganizationId: string; organizationId: string },
): ParsedCandidateActorId {
  if (!actorId.startsWith(CANDIDATE_ACTOR_PREFIX)) {
    throw new Error(
      `Audit actor id is not in the ${CANDIDATE_ACTOR_PREFIX} namespace: ${actorId}`,
    );
  }
  const candidateId = actorId.slice(CANDIDATE_ACTOR_PREFIX.length);
  if (!UUID_SHAPE_RE.test(candidateId)) {
    throw new Error(
      `Candidate audit actor has a malformed candidate id: ${actorId}`,
    );
  }
  if (!scope.candidateOrganizationId || !scope.organizationId) {
    throw new Error(
      "Candidate audit actor organization anchor requires both organizations",
    );
  }
  if (scope.candidateOrganizationId !== scope.organizationId) {
    throw new Error(
      `Candidate audit actor organization mismatch: candidate=${scope.candidateOrganizationId} audit=${scope.organizationId}`,
    );
  }
  return { candidateId, actorId: actorId as CandidateActorId };
}

/** Type guard for a branded candidate audit actor id (prefix + UUID shape). */
export function isCandidateActorId(value: string): value is CandidateActorId {
  return (
    value.startsWith(CANDIDATE_ACTOR_PREFIX) &&
    UUID_SHAPE_RE.test(value.slice(CANDIDATE_ACTOR_PREFIX.length))
  );
}
