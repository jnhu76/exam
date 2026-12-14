import { describe, expect, it } from "vitest";
import { planFederatedAdmission } from "./federatedAdmission.js";

/**
 * ADR-031 D6 (:1185-1243) — E0 pre-provisioning vs E1 explicit
 * dual-authorization JIT, expressed as ONE pure domain function (the
 * planCandidateBindingTransition precedent, D6 :1238-1243): the API layer
 * fetches, executes and audits inside the D7 transaction, but the conflict
 * semantics live here.
 *
 * Inputs are ONLY the existence facts plus the two server-side authorization
 * switches (D6 :1239: issuer.allow_jit ∧ exam binding.allow_jit_enrollment).
 * JIT authorization may NEVER come from a token claim, issuer self-description
 * or a default (D6 :1197-1200). Enrollment STATUS is deliberately not an
 * input (D6 :1219): an existing enrollment in blocked/completed/started or
 * any other state is never touched by this planner — whether it may start is
 * candidate-runtime's existing rule.
 */
describe("planFederatedAdmission — ADR-031 D6 conflict table (:1209-1219)", () => {
  it("row 1 — no binding, JIT not dual-authorized: reject (identity ≠ qualification)", () => {
    expect(
      planFederatedAdmission({
        activeIdentityBindingExists: false,
        revokedIdentityBindingExists: false,
        enrollmentExists: false,
        jitDualAuthorized: false,
      }),
    ).toMatchObject({ verdict: "reject" });
  });

  it("row 2 — no binding, JIT dual-authorized: create profile + binding + enrollment", () => {
    expect(
      planFederatedAdmission({
        activeIdentityBindingExists: false,
        revokedIdentityBindingExists: false,
        enrollmentExists: false,
        jitDualAuthorized: true,
      }),
    ).toMatchObject({ verdict: "provisionFederatedCandidate" });
  });

  it("row 3 — active binding, no enrollment, JIT not dual-authorized: reject (E0 requires pre-provisioned enrollment)", () => {
    expect(
      planFederatedAdmission({
        activeIdentityBindingExists: true,
        revokedIdentityBindingExists: false,
        enrollmentExists: false,
        jitDualAuthorized: false,
      }),
    ).toMatchObject({ verdict: "reject" });
  });

  it("row 4 — active binding, no enrollment, JIT dual-authorized: only ensure enrollment (never rebind identity)", () => {
    expect(
      planFederatedAdmission({
        activeIdentityBindingExists: true,
        revokedIdentityBindingExists: false,
        enrollmentExists: false,
        jitDualAuthorized: true,
      }),
    ).toMatchObject({ verdict: "ensureEnrollmentOnly" });
  });

  it("row 5 — active binding, enrollment exists: use as-is, JIT or not (JIT never overwrites an existing enrollment)", () => {
    expect(
      planFederatedAdmission({
        activeIdentityBindingExists: true,
        revokedIdentityBindingExists: false,
        enrollmentExists: true,
        jitDualAuthorized: true,
      }),
    ).toMatchObject({ verdict: "useExistingEnrollment" });
    expect(
      planFederatedAdmission({
        activeIdentityBindingExists: true,
        revokedIdentityBindingExists: false,
        enrollmentExists: true,
        jitDualAuthorized: false,
      }),
    ).toMatchObject({ verdict: "useExistingEnrollment" });
  });

  it("row 6 — only a revoked binding: ALWAYS reject, even with full dual authorization", () => {
    // A revoked identity cannot be revived by JIT — only staff may re-bind
    // explicitly (D6 :1218, Acceptance 6).
    expect(
      planFederatedAdmission({
        activeIdentityBindingExists: false,
        revokedIdentityBindingExists: true,
        enrollmentExists: false,
        jitDualAuthorized: true,
      }),
    ).toMatchObject({ verdict: "reject" });
    expect(
      planFederatedAdmission({
        activeIdentityBindingExists: false,
        revokedIdentityBindingExists: true,
        enrollmentExists: false,
        jitDualAuthorized: false,
      }),
    ).toMatchObject({ verdict: "reject" });
    expect(
      planFederatedAdmission({
        activeIdentityBindingExists: false,
        revokedIdentityBindingExists: true,
        enrollmentExists: true,
        jitDualAuthorized: true,
      }),
    ).toMatchObject({ verdict: "reject" });
  });

  it("double-authorization truth table (Acceptance 6) sweeps every combination", () => {
    // The complete (activeBinding, enrollment, jit) space with no binding
    // history. Dual authorization only ever widens the outcome from reject to
    // a creation verdict when enrollment does not already exist; an existing
    // enrollment makes the JIT switches irrelevant.
    const cases: ReadonlyArray<
      [
        active: boolean,
        enrollment: boolean,
        jit: boolean,
        verdict:
          | "reject"
          | "provisionFederatedCandidate"
          | "ensureEnrollmentOnly"
          | "useExistingEnrollment",
      ]
    > = [
      [false, false, false, "reject"],
      [false, false, true, "provisionFederatedCandidate"],
      [false, true, false, "reject"],
      [false, true, true, "reject"],
      [true, false, false, "reject"],
      [true, false, true, "ensureEnrollmentOnly"],
      [true, true, false, "useExistingEnrollment"],
      [true, true, true, "useExistingEnrollment"],
    ];
    for (const [active, enrollment, jit, verdict] of cases) {
      expect(
        planFederatedAdmission({
          activeIdentityBindingExists: active,
          revokedIdentityBindingExists: false,
          enrollmentExists: enrollment,
          jitDualAuthorized: jit,
        }),
        `active=${active} enrollment=${enrollment} jit=${jit}`,
      ).toMatchObject({ verdict });
    }
  });

  it("never rejects on enrollment state it cannot see and never takes authorization from elsewhere", () => {
    // Enrollment status is not an input (D6 :1219): any existing enrollment
    // — blocked, completed or started — resolves to the same use-as-is
    // verdict, and whether it may start is candidate-runtime's rule.
    // Likewise the planner owns NO default authorization: with both switches
    // off the only outcomes are reject or use-as-is.
    for (const jit of [false, true]) {
      expect(
        planFederatedAdmission({
          activeIdentityBindingExists: true,
          revokedIdentityBindingExists: false,
          enrollmentExists: true,
          jitDualAuthorized: jit,
        }),
      ).toMatchObject({ verdict: "useExistingEnrollment" });
    }
    expect(
      planFederatedAdmission({
        activeIdentityBindingExists: false,
        revokedIdentityBindingExists: false,
        enrollmentExists: true,
        jitDualAuthorized: false,
      }),
    ).toMatchObject({ verdict: "reject" });
  });
});
