/**
 * Runtime request context augmentation.
 *
 * The authoritative runtime authority for a human actor is derived from
 * their ACTIVE `user_role_assignments` rows, not from `users.role`. This
 * interface extends the base domain {@link RequestContext} (in
 * `@exam/domain`, which is a leaf package and CANNOT depend on `@exam/authz`)
 * with the two fields every authenticated HTTP request now carries:
 *
 *   - `roles`        every active assigned role (deduped, stable-ordered);
 *   - `capabilities` the authoritative permission union across all active
 *                    role presets — what every capability gate reads.
 *
 * Only authenticated HTTP requests hold a {@link RuntimeRequestContext};
 * synthetic / CLI / resolver / system-actor contexts stay as plain
 * {@link RequestContext} and never participate in capability gating (they do
 * not need `roles` / `capabilities`). This keeps the domain leaf-package
 * invariant intact: no `@exam/domain → @exam/authz` dependency.
 *
 * `permissions` (the legacy `Permission[]` slot on RequestContext) is kept as
 * a documented NON-authoritative compatibility field. It is `[]` on every
 * runtime context; zero production authorization decisions read it. The field
 * itself is retained as a compatibility surface because it is part of the base
 * `RequestContext` in the `@exam/domain` leaf package, and every resolver /
 * system-actor / auth context still initializes it to `[]`.
 */
import type { RequestContext } from "@exam/domain";
import type { AdmissionSessionRow } from "@exam/db/repository/admissionSessionRepo";
import type { PermissionKey, RoleKey } from "@exam/authz";

/**
 * Request context for authenticated ACCOUNT requests (ADR-030 D9.3). Roster
 * credential sessions never produce this type; their runtime principal is
 * `CandidateActor`. The capability fields are the account's authoritative
 * runtime authority.
 */
export type RuntimeRequestContext = RequestContext & {
  /** Every active assigned role for the actor (compatibility + multi-role). */
  roles: readonly RoleKey[];
  /** Authoritative capability union — what every capability gate reads. */
  capabilities: readonly PermissionKey[];
};

/**
 * Session-lifecycle principal resolution result (`/auth/me` and
 * `/auth/logout` only, ADR-030 D9.3).
 *
 * This deliberately does NOT construct a `CandidateActor`: admins, teachers
 * and proctors have no candidate profile but still need `/auth/me`. Each
 * branch carries exactly the facts its endpoint needs — `/auth/me` projects
 * identity, `/auth/logout` revokes by `authEpoch` / `session.id`.
 */
export interface AccountSessionPrincipal {
  readonly kind: "account";
  readonly ctx: RuntimeRequestContext;
  readonly token: string;
  readonly authEpoch: number;
}

export interface AdmissionSessionPrincipal {
  readonly kind: "admission_session";
  readonly session: AdmissionSessionRow;
}

export interface SessionPrincipals {
  readonly account: AccountSessionPrincipal | null;
  readonly admission: AdmissionSessionPrincipal | null;
  readonly presentedAccountToken: boolean;
  readonly presentedAdmissionSession: boolean;
}
