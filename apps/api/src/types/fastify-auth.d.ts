import "fastify";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Exam, RequestContext, Role } from "@exam/domain";
import type { PermissionKey, ResourceResolverKey } from "@exam/authz";
import type {
  RuntimeRequestContext,
  SessionPrincipals,
} from "./requestContext.js";
import type { CandidateActor } from "./candidateActor.js";

/**
 * Route-specific eligibility denial policy for exam-eligibility routes.
 *
 * - `resource_not_found`: missing profile/enrollment → 404 (anti-enumeration).
 * - `permission_denied`: missing profile/enrollment → 403.
 */
export type EligibilityDenialMode = "resource_not_found" | "permission_denied";

/**
 * Metadata attached to preHandler functions returned by the authz decorators.
 * Used by introspection tests to verify the correct kind of gate is wired at
 * runtime, extended for the 4 candidate-runtime archetypes below).
 *
 * Per directive §7, an ownership/eligibility/context gate gets an explicit
 * kind distinct from generic `scoped` (org-anchor-only). The candidate-runtime
 * kinds are:
 *   - candidate_context: archetype A (candidate-context list, preset-only).
 *   - exam_eligibility: archetype B (exam + server-derived candidate profile
 *     + enrollment; no attempt yet).
 *   - own_attempt: archetype C/D (own-attempt ownership: candidateProfiles.userId
 *     === actorId).
 */
export type AuthzMetadata =
  | { kind: "flat"; permission: PermissionKey }
  | {
      kind: "scoped";
      permission: PermissionKey;
      resolverKey: ResourceResolverKey;
      resourceIdKey: string;
      /**
       * J4-I1B (ADR-015 §8): present when the route enforces the
       * Proctor-to-Exam assignment for Proctor actors (`assignment_scoped`).
       * The route registry carries the full 5-valued `proctorAccess` policy;
       * this metadata proves the runtime wiring matches the registry.
       */
      proctorAccess?: "assignment_scoped";
      /**
       * Present when the route enforces the Teacher-to-Course
       * assignment for non-Admin actors (`course_assignment_scoped`).
       * Parallel to proctorAccess; proves the runtime wiring matches the
       * registry.
       */
      teacherAccess?: "course_assignment_scoped";
    }
  | { kind: "candidate_context"; permission: PermissionKey }
  | {
      kind: "exam_eligibility";
      permission: PermissionKey;
      resourceIdKey: string;
      eligibilityDenialMode: EligibilityDenialMode;
    }
  | {
      kind: "own_attempt";
      permission: PermissionKey;
      resourceIdKey: string;
    };

/**
 * PreHandler function with runtime-observable authz metadata.
 * The function is callable by Fastify; the `authz` property is for test
 * introspection (cross-org integration test + onRoute capture).
 */
export interface AuthzPreHandler {
  (request: FastifyRequest, reply: FastifyReply): Promise<void>;
  authz: AuthzMetadata;
}

declare module "fastify" {
  interface FastifyRequest {
    /**
     * The runtime request context. On authenticated requests this is a
     * {@link RuntimeRequestContext} (carrying `roles` + `capabilities`).
     * Typed as the base {@link RequestContext} for callers that only need
     * the base fields; capability gates cast to RuntimeRequestContext.
     */
    ctx?: RuntimeRequestContext;
    /**
     * The converged candidate-runtime principal (ADR-030 D9.2). Set ONLY by
     * `authenticateCandidateRuntime`; undefined on account-only and
     * session-lifecycle routes. Candidate runtime handlers read this, never
     * `ctx.kind`.
     */
    candidateActor?: CandidateActor;
    /**
     * Both presented session families, resolved by
     * `resolveSessionPrincipal` for `/auth/me` and `/auth/logout`. The
     * effective principal is `account ?? admission`.
     */
    sessionPrincipals?: SessionPrincipals;
    /**
     * Frozen exam execution policy loaded by the own-attempt authorization
     * chain (same query as the ownership resolution). Candidate-runtime
     * entries use it to construct the attempt execution gate WITHOUT a second
     * exams read (ADR-030 D8 zero-overhead short-circuit).
     */
    attemptExecutionPolicy?: {
      examId: string;
      controlFlags: Exam["controlFlags"];
      closeAt: Date | null;
    };
    /**
     * Score preHandler's authoritative own/all decision. Set
     * ONLY by `requireScoreCapability`'s preHandler after it arbitrates
     * ScoreAllView vs ScoreOwnView+ownership. Consumed by the score
     * publication handler to decide visibility — NEVER defaults; a missing
     * signal is a wiring bug and surfaces as 503 AUTHZ_UNAVAILABLE.
     */
    scoreView?: "own" | "all";
  }

  interface FastifyInstance {
    /**
     * Account-only authentication boundary (ADR-030 D9.3). Accepts only the
     * `auth-token` cookie and produces `AccountRequestContext`. An
     * `admission-session` cookie is never authenticated here; when presented
     * without an account token the 401 carries `ADMISSION_SESSION_ENDED`.
     */
    authenticateAccount: (
      request: FastifyRequest,
      reply: FastifyReply,
    ) => Promise<void>;
    /**
     * Candidate-runtime authentication boundary (ADR-030 D9.3). Accepts an
     * account with a candidate profile or a roster admission session and
     * produces the single `CandidateActor`. Mounted only on candidate
     * runtime routes.
     */
    authenticateCandidateRuntime: (
      request: FastifyRequest,
      reply: FastifyReply,
    ) => Promise<void>;
    /**
     * Session-lifecycle principal resolver for `/auth/me` and `/auth/logout`
     * (ADR-030 D9.3). `optional: true` makes absent/invalid credentials a
     * non-failure (logout still returns 204 and clears cookies).
     */
    resolveSessionPrincipal: (options?: {
      optional?: boolean;
    }) => (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
    requireRole: (
      roles: Role[],
    ) => (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
    requireCapability: (permission: PermissionKey) => AuthzPreHandler;
    /**
     * Resource-aware capability gate (ADR §3.4, §3.9). Strict superset
     * of requireCapability: same preset check, plus a DB-backed scope resolver
     * that verifies the resource's organization anchor + existence (ADR §3.4,
     * §3.9). Resolver denial mapping: resource_not_found -> 404;
     * org/ownership/broken-chain -> 403; resolver_error -> 503 AUTHZ_UNAVAILABLE.
     *
     * J4-I1B (ADR-015 §4.3): pass `{ proctorAccess: "assignment_scoped" }` to
     * additionally require an active Proctor-to-Exam assignment to the resolved
     * Exam for non-Admin actors (missing assignment -> 404 RESOURCE_NOT_FOUND).
     *
     * Pass `{ teacherAccess: "course_assignment_scoped" }` to
     * additionally require an active Teacher-to-Course assignment to the
     * resolved Course for non-Admin actors (missing assignment -> 404
     * RESOURCE_NOT_FOUND).
     *
     * Pass `{ graderAccess: "exam_assignment_scoped" }` to
     * additionally require an active Grader-to-Exam assignment to the
     * resolved Exam for non-Admin actors (missing assignment -> 404
     * RESOURCE_NOT_FOUND).
     */
    requireScopedCapability: (
      permission: PermissionKey,
      resolverKey: ResourceResolverKey,
      resourceIdKey: string,
      options?: {
        proctorAccess?: "assignment_scoped";
        teacherAccess?: "course_assignment_scoped";
        graderAccess?: "exam_assignment_scoped";
        /** Where the resource id is sourced from; defaults to "params". */
        resourceIdSource?: "params" | "body";
      },
    ) => AuthzPreHandler;
    /**
     * Score-route capability gate (RBAC-SCOPED-AUTHORIZATION-CORRECTIVE-1).
     * Capability + ownership arbitration for the attempt-result surfaces
     * (`GET /scores/attempts/:attemptId` and `GET /admin/attempts/:attemptId/result`).
     * Authorizes iff the principal's preset grants ScoreAllView (any same-org
     * attempt) OR ScoreOwnView + the attempt's owner is the actor. Own/all is
     * resolved from the preset + resolved ownership — never a role-name branch.
     * Publication visibility remains the handler's concern (ADR §262/691/697).
     */
    requireScoreCapability: () => (
      request: FastifyRequest,
      reply: FastifyReply,
    ) => Promise<void>;
    /**
     * Candidate-context capability gate. Preset-only
     * gate for `GET /candidate/exams` — the query is scoped to the candidate
     * profile in the handler (defense-in-depth). No DB resolver. Replies 401
     * if no ctx, 403 if the preset lacks the permission. Attaches runtime
     * metadata `{ kind: "candidate_context", permission }`.
     */
    requireCandidateContext: (permission: PermissionKey) => AuthzPreHandler;
    /**
     * Candidate exam-eligibility gate. Capability +
     * eligibility for exam detail / queue / start. The exam must resolve under
     * the org anchor (ADR §3.4) AND the actor must resolve to a candidate
     * profile with an enrollment for the exam — server-derived, no client
     * candidateId trust. Anti-enumeration: missing exam / no enrollment -> 404.
     * Attaches runtime metadata `{ kind: "exam_eligibility", permission,
     * resourceIdKey, eligibilityDenialMode }`.
     */
    requireExamEligibility: (
      permission: PermissionKey,
      resourceIdKey: string,
      eligibilityDenialMode: EligibilityDenialMode,
    ) => AuthzPreHandler;
    /**
     * Own-attempt capability gate. Capability +
     * ownership for attempt view / take / answer-save / submit / heartbeat /
     * restore. The attempt must resolve under the org anchor AND its owner
     * (`candidateProfiles.userId`) must equal the actor. Anti-enumeration:
     * cross-candidate probe -> 404 (not 403). Attaches runtime metadata
     * `{ kind: "own_attempt", permission, resourceIdKey }`.
     */
    requireOwnAttempt: (
      permission: PermissionKey,
      resourceIdKey: string,
    ) => AuthzPreHandler;
  }
}
