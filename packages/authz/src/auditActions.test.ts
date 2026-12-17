import { describe, it, expect } from "vitest";
import {
  AuditAction,
  isAuditAction,
  assertAuditAction,
} from "./auditActions.js";

describe("AUDIT-M1 audit action catalog — shape", () => {
  it("exports a closed AuditAction union (unique values)", () => {
    const values = Object.values(AuditAction);
    expect(new Set(values).size).toBe(values.length);
    expect(values.length).toBeGreaterThan(0);
  });

  it("keeps the legacy camelCase action names (ADR: NO rename)", () => {
    // ADR "Naming collision guard": the jobcard proposed attempt.force_submitted
    // and grading.score_submitted, but the live names are camelCase. Keep them.
    expect(AuditAction.AttemptForceSubmit).toBe("attempt.forceSubmit");
    expect(AuditAction.GradingScoreEntered).toBe("grading.score_entered");
    expect(AuditAction.AttemptAutoSubmit).toBe("attempt.autoSubmit");
    expect(AuditAction.AttemptDisrupted).toBe("attempt.disrupted");
    expect(AuditAction.ExportScores).toBe("export_scores");
  });

  it("includes the ADR-mandated NEW actions", () => {
    expect(AuditAction.GradingDetailViewed).toBe("grading.detail_viewed");
    expect(AuditAction.UserRoleChanged).toBe("user.role_changed");
  });

  it("declares the ADR-031 D12 Mode D audit action vocabulary (#645 PR-4)", () => {
    // Drift guard for the ADR-031 D12 table (:1924-1937) — the PR-4 Mode D
    // rows. Every action here is a same-transaction actor (D3.2 :911, D3.3,
    // D6 :1233-1236, D7 :1305-1326, D7.1), so auditPolicy must register each
    // as atomic (pinned in apps/api auditPolicy.test.ts). The PR-5 rows
    // (integration.pull_key.rotate, integration.result_delivery.*,
    // integration.result.pull) stay OUT of the closed set until their own
    // slice (R3 ruling) — their absence is pinned by the generic guards and
    // the auditPolicy negative below.
    expect(AuditAction.IntegrationIssuerCreate).toBe(
      "integration.issuer.create",
    );
    expect(AuditAction.IntegrationIssuerUpdate).toBe(
      "integration.issuer.update",
    );
    expect(AuditAction.IntegrationIssuerEnable).toBe(
      "integration.issuer.enable",
    );
    expect(AuditAction.IntegrationIssuerDisable).toBe(
      "integration.issuer.disable",
    );
    expect(AuditAction.IntegrationIssuerKeyRotate).toBe(
      "integration.issuer.key_rotate",
    );
    expect(AuditAction.IntegrationCandidateProvision).toBe(
      "integration.candidate.provision",
    );
    expect(AuditAction.IntegrationExamBindingCreate).toBe(
      "integration.exam_binding.create",
    );
    expect(AuditAction.IntegrationExamBindingUpdate).toBe(
      "integration.exam_binding.update",
    );
    expect(AuditAction.IntegrationExamBindingRevoke).toBe(
      "integration.exam_binding.revoke",
    );
    expect(AuditAction.IntegrationIdentityBindingBind).toBe(
      "integration.identity_binding.bind",
    );
    expect(AuditAction.IntegrationIdentityBindingUnbind).toBe(
      "integration.identity_binding.unbind",
    );
    expect(AuditAction.IntegrationIdentityBindingRebindRequest).toBe(
      "integration.identity_binding.rebind.request",
    );
    expect(AuditAction.IntegrationIdentityBindingRebindCancel).toBe(
      "integration.identity_binding.rebind.cancel",
    );
    expect(AuditAction.IntegrationIdentityBindingRebindApprove).toBe(
      "integration.identity_binding.rebind.approve",
    );
    expect(AuditAction.IntegrationIdentityBindingRebind).toBe(
      "integration.identity_binding.rebind",
    );
    expect(AuditAction.IntegrationLaunchRedeem).toBe(
      "integration.launch.redeem",
    );
    expect(AuditAction.IntegrationJitProvision).toBe(
      "integration.jit.provision",
    );
    expect(AuditAction.AdmissionSessionRecoverPropose).toBe(
      "admission.session.recover.propose",
    );
    expect(AuditAction.AdmissionSessionRecoverApprove).toBe(
      "admission.session.recover.approve",
    );
  });

  it("declares the PR-5 delivery-disposition actions registered with their emitter (#645 PR-5, D12 first group)", () => {
    // D12 :1951-1953 (audit action table): dead and cancel are emitted by the
    // delivery loop with the system synthetic actor, so both register in the
    // same commit as their production emitter (externalResultLoop) — the
    // auditArchitecture ACTIVE_WITH_ZERO_CALLSITES=0 discipline. The
    // remaining PR-5 rows (integration.pull_key.rotate,
    // integration.result_delivery.requeue, integration.result.pull) stay OUT
    // of the closed set until their own slices (C5.8 / C5.9) register them
    // with their emitters.
    expect(AuditAction.IntegrationResultDeliveryDead).toBe(
      "integration.result_delivery.dead",
    );
    expect(AuditAction.IntegrationResultDeliveryCancel).toBe(
      "integration.result_delivery.cancel",
    );
    expect(isAuditAction("integration.result_delivery.dead")).toBe(true);
    expect(isAuditAction("integration.result_delivery.cancel")).toBe(true);
    // The not-yet-shipped PR-5 rows stay unregistered — registration happens
    // with each action's emitter commit, never ahead of it.
    expect(isAuditAction("integration.pull_key.rotate")).toBe(false);
    expect(isAuditAction("integration.result_delivery.requeue")).toBe(false);
    expect(isAuditAction("integration.result.pull")).toBe(false);
  });
});

describe("AUDIT-M1 audit action catalog — guards", () => {
  it("isAuditAction narrows correctly", () => {
    expect(isAuditAction("exam.publish")).toBe(true);
    expect(isAuditAction("not.a.real.action")).toBe(false);
    expect(isAuditAction("")).toBe(false);
  });

  it("assertAuditAction throws on an unknown action", () => {
    expect(() => assertAuditAction("bogus.action")).toThrow();
  });

  it("assertAuditAction passes a known action (returns void)", () => {
    expect(() => assertAuditAction("exam.publish")).not.toThrow();
    expect(assertAuditAction("grading.score_entered")).toBeUndefined();
  });
});
