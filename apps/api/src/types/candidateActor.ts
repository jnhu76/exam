import type { TransactionDatabase, TenantContext } from "@exam/db/types";
import type { PermissionKey } from "@exam/authz";
import type { FastifyRequest } from "fastify";

/**
 * Runtime convergence interface for the candidate exam surface (ADR-030
 * D9.2).
 *
 * Both identity entrances — account authentication and roster credential
 * admission — resolve to this single request-time principal before entering
 * `candidate-runtime`. Downstream routes, authorization gates and engine
 * orchestration MUST NOT branch on which entrance produced it; the entrance
 * differences that remain observable are exactly the fixed fields below.
 *
 * This type lives in the API runtime layer, not `@exam/domain`, because the
 * `onAttemptCreated` hook consumes `@exam/db`'s `TransactionDatabase`. It is
 * per-request only: never serialized, logged, stored, or used as a token
 * claim.
 */
export interface CandidateActor {
  readonly organizationId: string;
  readonly candidateId: string;
  /**
   * Resource scope of this principal. Account candidates see all of their
   * enrollments; a roster credential session is pinned to one exam.
   */
  readonly examScope:
    | { readonly kind: "all" }
    | { readonly kind: "single"; readonly examId: string };
  /**
   * How eligibility is proven: `enrollment` reads `exam_enrollments`;
   * `session_scoped` proves the exam through the admission session and only
   * converges an enrollment when joining the queue.
   */
  readonly eligibilityMode: "enrollment" | "session_scoped";
  /** Owning session, used for lease holder identity and audit correlation. */
  readonly sessionRef:
    | { readonly kind: "account_session"; readonly id: string }
    | { readonly kind: "admission_session"; readonly id: string };
  /** `users.id` for account sessions; `candidate:<candidateId>` for roster. */
  readonly auditActorId: string;
  /** Effective capability set for this request. */
  readonly capabilities: readonly PermissionKey[];
  /**
   * Optional transaction-scoped hook supplied by the roster admission
   * adapter. Account adapter: absent. Roster adapter: mandatory; performs the
   * first-binding CAS of `admission_sessions.bound_attempt_id` inside the
   * start transaction. It is never serialized or logged.
   */
  readonly onAttemptCreated?: (
    tx: TransactionDatabase,
    attemptId: string,
  ) => Promise<void>;
}

/** The one scope predicate every candidate-runtime ownership check uses. */
export function examScopeAllows(
  scope: CandidateActor["examScope"],
  examId: string,
): boolean {
  return scope.kind === "all" || scope.examId === examId;
}

/** Projects a `CandidateActor` onto the minimal repository/audit context. */
export function candidateActorToTenantContext(
  actor: CandidateActor,
): TenantContext {
  return {
    organizationId: actor.organizationId,
    auditActorId: actor.auditActorId,
  };
}

/**
 * Reads the converged candidate-runtime principal. The authentication boundary
 * (`authenticateCandidateRuntime`) is the ONLY producer; a missing actor is a
 * wiring bug, not a client condition.
 */
export function getCandidateActor(request: FastifyRequest): CandidateActor {
  const actor = request.candidateActor;
  if (!actor) {
    throw new Error(
      "Candidate actor not available — authenticateCandidateRuntime missing?",
    );
  }
  return actor;
}
