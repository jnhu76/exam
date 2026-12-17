import { describe, it, expect } from "vitest";
import { Permission, Scope, Role } from "./catalog.js";
import { AuditAction } from "./auditActions.js";
import { Role as DomainRole } from "@exam/domain";

describe("catalog — closed-union integrity", () => {
  it("every Permission value is a dotted lowercase string (>= 2 segments), unique", () => {
    const values = Object.values(Permission);
    // uniqueness
    expect(new Set(values).size).toBe(values.length);
    // shape: dotted, lowercase, >= 2 segments. ADR §4 deliberately mixes
    // 2-segment (`user.view`) and 3-segment (`attempt.force_submit`) keys,
    // so we only assert the dotted-lowercase convention, not a fixed depth.
    for (const v of values) {
      expect(v).toMatch(/^[a-z_]+(\.[a-z_]+)+$/);
      expect(v.split(".").length).toBeGreaterThanOrEqual(2);
    }
  });

  it("every Scope value is unique and lowercase", () => {
    const values = Object.values(Scope);
    expect(new Set(values).size).toBe(values.length);
    for (const v of values) expect(v).toMatch(/^[a-z_]+$/);
  });

  it("every Role value is unique", () => {
    const values = Object.values(Role);
    expect(new Set(values).size).toBe(values.length);
  });

  it("no permission value collides with a scope or role value", () => {
    const perms = new Set(Object.values(Permission));
    for (const s of Object.values(Scope))
      expect(perms.has(s as never)).toBe(false);
    for (const r of Object.values(Role))
      expect(perms.has(r as never)).toBe(false);
  });

  it("the #645 roster-admission & binding vocabulary stays declared (ADR-030 D3/D4)", () => {
    // Drift guard for the ADR-030 command vocabulary: the binding/admission
    // permissions and their audit actions are closed-set members by design
    // (first-round Admin-only; EXSEM-19 — vocabulary registration is not a
    // supported-capability claim). An accidental removal or rename of any of
    // these values fails here instead of silently unwiring a route gate or
    // audit emitter downstream.
    expect(Permission.ExamRosterManage).toBe("exam.roster.manage");
    expect(Permission.ExamAdmissionCredentialIssue).toBe(
      "exam.admission.credential.issue",
    );
    expect(Permission.ExamAdmissionCredentialRevoke).toBe(
      "exam.admission.credential.revoke",
    );
    expect(Permission.ExamAdmissionSessionRevoke).toBe(
      "exam.admission.session.revoke",
    );
    expect(Permission.CandidateBindingBind).toBe("candidate.binding.bind");
    expect(Permission.CandidateBindingUnbind).toBe("candidate.binding.unbind");
    expect(Permission.CandidateBindingRebind).toBe("candidate.binding.rebind");

    expect(AuditAction.AdmissionRosterRegister).toBe(
      "admission.roster.register",
    );
    expect(AuditAction.AdmissionRosterUpdate).toBe("admission.roster.update");
    expect(AuditAction.AdmissionRosterRevoke).toBe("admission.roster.revoke");
    expect(AuditAction.AdmissionCredentialIssue).toBe(
      "admission.credential.issue",
    );
    expect(AuditAction.AdmissionCredentialRevoke).toBe(
      "admission.credential.revoke",
    );
    expect(AuditAction.AdmissionSessionRevoke).toBe("admission.session.revoke");
    // Reserved until the W3 recovery-request/claim flow ships its emitter.
    expect(AuditAction.AdmissionSessionReissue).toBe(
      "admission.session.reissue",
    );
    expect(AuditAction.CandidateBindingBind).toBe("candidate.binding.bind");
    expect(AuditAction.CandidateBindingClaim).toBe("candidate.binding.claim");
    expect(AuditAction.CandidateBindingUnbind).toBe("candidate.binding.unbind");
    expect(AuditAction.CandidateBindingRebind).toBe("candidate.binding.rebind");

    // The audit actions that share a value with a Permission follow the
    // established convention (exam.publish & friends): the action records
    // the command the permission gates. They must stay in their own closed
    // set — a duplicate value inside ONE set would already fail above.
  });

  it("declares the read-only admission-session view without a per-mode permission", () => {
    // ADR-031 D2.7: the exam-scoped session list is gated by its own
    // read-only permission. Provisional admission reuses the existing
    // admission command permissions, so no provisional-specific permission
    // key may appear in the closed catalog.
    expect(Permission.ExamAdmissionSessionView).toBe(
      "exam.admission.session.view",
    );
    const values: readonly string[] = Object.values(Permission);
    expect(values.filter((value) => value.includes("provisional"))).toEqual([]);
  });

  it("the @exam/domain Role mirror agrees with this catalog (derived guard)", () => {
    // WHY: the role vocabulary has two literal declarations by necessity —
    // ADR-010 names this catalog the authorization authority, and the package
    // dependency direction (@exam/authz → @exam/domain, never the reverse)
    // forbids @exam/domain from re-exporting it. This derived agreement test
    // is the conformance owner for the mirror; if one side adds/removes a
    // role without the other, both this test and the RequestContext/audit
    // vocabulary drift fail here instead of silently diverging.
    const catalogRoles = new Set(Object.values(Role));
    const domainRoles = new Set(Object.values(DomainRole));
    expect(domainRoles).toEqual(catalogRoles);
  });

  it("declares the ADR-031 D3.2 Mode D integration permission vocabulary (#645 PR-4)", () => {
    // Drift guard for the ADR-031 D3.2 (:876-896) first-round vocabulary: the
    // ten federated-admission permission keys enter the closed catalog with
    // their ADR-pinned dotted values. EXSEM-19 discipline unchanged — catalog
    // registration is not a supported-capability claim; the runtime slice
    // (federation routes) consumes these keys, and first-round grants are
    // Admin-only (D3.2 :907-910, pinned in presets.test.ts).
    expect(Permission.IntegrationIssuerManage).toBe(
      "integration.issuer.manage",
    );
    expect(Permission.IntegrationIssuerKeyManage).toBe(
      "integration.issuer.key.manage",
    );
    expect(Permission.IntegrationJitGrantManage).toBe("integration.jit.manage");
    expect(Permission.IntegrationExamBindingManage).toBe(
      "integration.exam_binding.manage",
    );
    expect(Permission.IntegrationFederatedCandidateProvision).toBe(
      "integration.candidate.provision",
    );
    expect(Permission.IntegrationIdentityBindingBind).toBe(
      "integration.identity_binding.bind",
    );
    expect(Permission.IntegrationIdentityBindingUnbind).toBe(
      "integration.identity_binding.unbind",
    );
    expect(Permission.IntegrationIdentityBindingRebindRequest).toBe(
      "integration.identity_binding.rebind.request",
    );
    expect(Permission.IntegrationIdentityBindingRebindApprove).toBe(
      "integration.identity_binding.rebind.approve",
    );
    expect(Permission.ExamAdmissionSessionReissueApprove).toBe(
      "exam.admission.session.reissue.approve",
    );
  });

  it("declares the external-result admin permission vocabulary (#645 PR-5 C5.8, D3.2 :886/:895)", () => {
    // Drift guard for the C5.8 slice of the D3.2 table: pull-key generation /
    // rotation (threat-matrix row 12) and the delivery view / requeue pair
    // enter the closed catalog with their ADR-pinned dotted values. Same
    // EXSEM-19 discipline — catalog registration is not a supported-capability
    // claim (the deployment ceiling integration.external_result stays the
    // product-commitment gate), first-round grants stay Admin-only, and each
    // key's runtime consumer (the three integrationAdmin routes) registers in
    // the same commit.
    expect(Permission.IntegrationPullKeyManage).toBe(
      "integration.pull_key.manage",
    );
    expect(Permission.IntegrationResultDeliveryView).toBe(
      "integration.result_delivery.view",
    );
    expect(Permission.IntegrationResultDeliveryRequeue).toBe(
      "integration.result_delivery.requeue",
    );
  });
});
