/**
 * System actor identity (SYSTEM-M1).
 *
 * System is non-login, non-assignable, and never a `users.role` row; it exists
 * only as an in-memory {@link RequestContext} for background work
 * (ADR §System Actor Policy).
 *
 * Note on `permissions`: {@link RequestContext.permissions} is typed as the
 * legacy `@exam/domain` `Permission[]` (SCREAMING_SNAKE). The System role's
 * real grants are the dotted `system.*` perms in the `System` ROLE_PRESET
 * (see presets.ts); scanner code paths never read `ctx.permissions` (no
 * production authz decision reads it — the slot is documented
 * non-authoritative in apps/api's auth plugin), so the field is kept as
 * `[]` to stay type-correct against the legacy context shape. Audit
 * attribution uses `role: "System"` + `actorId: "system:..."`.
 */
import type { AccountRequestContext } from "@exam/domain";
import { Role } from "@exam/domain";

/** Stable synthetic actor ids for the background scanners + incident detector. */
export const SYSTEM_ACTOR_IDS = {
  DeadlineScanner: "system:deadline-scanner",
  Heartbeat: "system:heartbeat",
  IncidentDetector: "system:incident-detector",
  ClientEventRetention: "system:client-event-retention",
  // ADR-031 D12 :1929-1933 (#645 PR-5): dead-lettering and failed-basis
  // disposition of external result deliveries have no human executor — the
  // audit actor is this synthetic identity, built through the same
  // closed-set factory below.
  ExternalResultDelivery: "system:external-result-delivery",
} as const;

/** Closed union of allowed system actor ids (compile-time enforcement). */
export type SystemActorId =
  (typeof SYSTEM_ACTOR_IDS)[keyof typeof SYSTEM_ACTOR_IDS];

const ALLOWED_SYSTEM_ACTOR_IDS: ReadonlySet<string> = new Set(
  Object.values(SYSTEM_ACTOR_IDS),
);

/**
 * Builds a synthetic `System`-role request context for a background scanner.
 *
 * `actorId` MUST be one of {@link SYSTEM_ACTOR_IDS} — enforced at both
 * compile time (typed param) and runtime (throws on an out-of-set id) so a
 * stray string can never produce an untracked audit actor. ADR §3.9 fail-loud.
 */
export function createSystemRequestContext(
  organizationId: string,
  actorId: SystemActorId,
): AccountRequestContext {
  if (!ALLOWED_SYSTEM_ACTOR_IDS.has(actorId)) {
    throw new Error(
      `Unknown system actor id: ${actorId}. Use SYSTEM_ACTOR_IDS.* from @exam/authz.`,
    );
  }
  return {
    actorId,
    organizationId,
    role: Role.System,
    // Legacy flat-perm slot, intentionally empty (see module doc). System's
    // real grants are dotted system.* perms in the preset, not this array.
    permissions: [],
    sessionId: actorId,
    targetOrganizationId: organizationId,
  };
}
