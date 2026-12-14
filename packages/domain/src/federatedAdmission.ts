/**
 * Federated admission entry rules (ADR-031 D6, #645 PR-4) — pure, DB-free
 * E0/E1 conflict semantics shared by the launch command layer. Storage
 * semantics (unique constraints, CAS, transaction steps) live in @exam/db
 * repos and the D7 transaction; this function owns the conflict-table
 * authority so the route never re-derives it (the planCandidateBindingTransition
 * division of labor, ADR-031 D6 :1238-1243).
 */

/**
 * The four verdicts of the D6 conflict table (:1209-1219), mapped to what
 * the D7 launch transaction must do:
 * - `reject`: deny the launch (D4.2 same-shape failure; the caller maps
 *   every reject to 401 LAUNCH_GRANT_INVALID).
 * - `provisionFederatedCandidate`: create the persistent account-less
 *   profile (source='federated', userId NULL), the identity binding
 *   (origin='jit') and the enrollment — the E1 JIT arm.
 * - `ensureEnrollmentOnly`: an active binding exists but no enrollment;
 *   only enroll (the same `ensureAssigned` write path), never re-bind.
 * - `useExistingEnrollment`: active binding and enrollment both exist —
 *   use as-is; JIT never overwrites an existing enrollment.
 */
export type FederatedAdmissionVerdict =
  | "reject"
  | "provisionFederatedCandidate"
  | "ensureEnrollmentOnly"
  | "useExistingEnrollment";

/**
 * Inputs are ONLY the existence facts plus the two server-side authorization
 * switches (D6 :1239). `jitDualAuthorized` is the conjunction
 * `external_issuers.allow_jit ∧ external_exam_bindings.allow_jit_enrollment`
 * — both configured by staff with independent permissions; JIT authorization
 * may never come from a token claim, issuer self-description or a default
 * (D6 :1197-1200). `revokedIdentityBindingExists` matters only when no
 * active binding exists (the "only a revoked binding" row). Enrollment
 * STATUS is deliberately not an input (D6 :1219): any existing enrollment —
 * blocked/completed/started or otherwise — is never touched here; whether
 * it may start is candidate-runtime's existing rule.
 */
export interface FederatedAdmissionInput {
  readonly activeIdentityBindingExists: boolean;
  readonly revokedIdentityBindingExists: boolean;
  readonly enrollmentExists: boolean;
  readonly jitDualAuthorized: boolean;
}

/** The pure planner's output; the API layer executes and audits it. */
export interface FederatedAdmissionPlan {
  readonly verdict: FederatedAdmissionVerdict;
}

/**
 * Pure conflict planner for the federated launch (ADR-031 D6
 * :1209-1219, Acceptance 6). Total over all input combinations; rejects
 * fail closed:
 * - an existing enrollment makes the JIT switches irrelevant (use as-is);
 * - dual authorization only widens a missing-enrollment state into a
 *   creation verdict (profile + binding + enrollment, or enrollment only
 *   when an active binding already exists);
 * - a revoked identity binding is ALWAYS a reject, even with full dual
 *   authorization — a revoked identity cannot be revived by JIT; only staff
 *   may re-bind explicitly (D6 :1218).
 */
export function planFederatedAdmission(
  input: FederatedAdmissionInput,
): FederatedAdmissionPlan {
  const {
    activeIdentityBindingExists,
    revokedIdentityBindingExists,
    enrollmentExists,
    jitDualAuthorized,
  } = input;

  if (activeIdentityBindingExists) {
    if (enrollmentExists) {
      return { verdict: "useExistingEnrollment" };
    }
    return {
      verdict: jitDualAuthorized ? "ensureEnrollmentOnly" : "reject",
    };
  }

  // No active binding: a revoked identity can never re-enter through JIT,
  // and neither can an identity that was never bound (identity ≠
  // qualification). Fail closed regardless of the enrollment fact — an
  // enrollment without a resolved identity is an incoherent state the
  // launch must not build on.
  if (revokedIdentityBindingExists || enrollmentExists) {
    return { verdict: "reject" };
  }

  return {
    verdict: jitDualAuthorized ? "provisionFederatedCandidate" : "reject",
  };
}
