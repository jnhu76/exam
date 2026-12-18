import { describe, it, expect } from "vitest";
import { ROLE_PRESETS, permissionsForRole } from "./presets.js";
import { Permission, Role, Scope } from "./catalog.js";

const asSet = (perms: readonly string[]) => new Set(perms);

describe("role presets — shape", () => {
  it("defines all 7 ADR presets", () => {
    expect(Object.keys(ROLE_PRESETS).sort()).toEqual(
      [
        "Admin",
        "Candidate",
        "Grader",
        "Maintainer",
        "Proctor",
        "System",
        "Teacher",
      ].sort(),
    );
  });

  it("each preset carries label/purpose/scope/login/assignable flags", () => {
    for (const preset of Object.values(ROLE_PRESETS)) {
      expect(typeof preset.label).toBe("string");
      expect(typeof preset.purpose).toBe("string");
      expect(typeof preset.loginAllowed).toBe("boolean");
      expect(typeof preset.assignable).toBe("boolean");
      expect(typeof preset.isSystem).toBe("boolean");
      expect(Array.isArray(preset.permissions)).toBe(true);
    }
  });
});

describe("boundary #7 — Candidate is always own-scope only", () => {
  const perms = asSet(permissionsForRole(Role.Candidate));

  it("Candidate holds only own_attempt / own_score runtime perms", () => {
    expect(perms.has(Permission.ExamTake)).toBe(true);
    expect(perms.has(Permission.AttemptStart)).toBe(true);
    expect(perms.has(Permission.AttemptAnswerSave)).toBe(true);
    expect(perms.has(Permission.AttemptSubmit)).toBe(true);
    expect(perms.has(Permission.AttemptRestore)).toBe(true);
    expect(perms.has(Permission.AttemptHeartbeatSend)).toBe(true);
    expect(perms.has(Permission.ScoreOwnView)).toBe(true);
  });

  it("Candidate has NO admin/proctor/grading/system capabilities", () => {
    expect(perms.has(Permission.UserCreate)).toBe(false);
    expect(perms.has(Permission.ExamPublish)).toBe(false);
    expect(perms.has(Permission.AttemptForceSubmit)).toBe(false);
    expect(perms.has(Permission.GradingScoreWrite)).toBe(false);
    expect(perms.has(Permission.SystemAutoSubmit)).toBe(false);
    expect(perms.has(Permission.ScoreAllView)).toBe(false);
  });

  it("Candidate default scope is own_attempt/own_score", () => {
    expect(ROLE_PRESETS[Role.Candidate].defaultScope).toBe(Scope.OwnAttempt);
  });
});

describe("ADR-014 — Incident permission matrix", () => {
  it("Admin holds all four incident permissions + recovery view", () => {
    const adminPerms = asSet(permissionsForRole(Role.Admin));
    expect(adminPerms.has(Permission.IncidentView)).toBe(true);
    expect(adminPerms.has(Permission.IncidentCreate)).toBe(true);
    expect(adminPerms.has(Permission.IncidentInvestigate)).toBe(true);
    expect(adminPerms.has(Permission.IncidentResolve)).toBe(true);
    expect(adminPerms.has(Permission.IncidentRecoveryView)).toBe(true);
  });

  it("incident.resolve is flagged sensitive for Admin", () => {
    const sensitive = asSet(ROLE_PRESETS[Role.Admin].sensitivePermissions);
    expect(sensitive.has(Permission.IncidentResolve)).toBe(true);
  });

  it("Proctor holds the J4-I1D low-risk incident set but NOT resolve/recovery (ADR-015 §13)", () => {
    const proctorPerms = asSet(permissionsForRole(Role.Proctor));
    expect(proctorPerms.has(Permission.IncidentView)).toBe(true);
    expect(proctorPerms.has(Permission.IncidentCreate)).toBe(true);
    expect(proctorPerms.has(Permission.IncidentInvestigate)).toBe(true);
    // Terminal judgment stays Admin-only.
    expect(proctorPerms.has(Permission.IncidentResolve)).toBe(false);
    // Recovery Center read is Admin-only.
    expect(proctorPerms.has(Permission.IncidentRecoveryView)).toBe(false);
  });

  it("Teacher holds ZERO incident permissions", () => {
    const teacherPerms = asSet(permissionsForRole(Role.Teacher));
    expect(teacherPerms.has(Permission.IncidentView)).toBe(false);
    expect(teacherPerms.has(Permission.IncidentCreate)).toBe(false);
    expect(teacherPerms.has(Permission.IncidentInvestigate)).toBe(false);
    expect(teacherPerms.has(Permission.IncidentResolve)).toBe(false);
  });

  it("Grader holds ZERO incident permissions", () => {
    const graderPerms = asSet(permissionsForRole(Role.Grader));
    expect(graderPerms.has(Permission.IncidentView)).toBe(false);
    expect(graderPerms.has(Permission.IncidentCreate)).toBe(false);
    expect(graderPerms.has(Permission.IncidentInvestigate)).toBe(false);
    expect(graderPerms.has(Permission.IncidentResolve)).toBe(false);
  });

  it("Candidate holds ZERO incident permissions", () => {
    const candidatePerms = asSet(permissionsForRole(Role.Candidate));
    expect(candidatePerms.has(Permission.IncidentView)).toBe(false);
    expect(candidatePerms.has(Permission.IncidentCreate)).toBe(false);
    expect(candidatePerms.has(Permission.IncidentInvestigate)).toBe(false);
    expect(candidatePerms.has(Permission.IncidentResolve)).toBe(false);
  });
});

describe("ADR-031 D2.7 — admission session list is a separate read grant", () => {
  it("grants the read-only session view to Admin only", () => {
    const adminPerms = asSet(permissionsForRole(Role.Admin));
    expect(adminPerms.has(Permission.ExamAdmissionSessionView)).toBe(true);
    // The grant is additive: Admin keeps the revoke and reissue commands, so
    // the list gate is genuinely separated from them rather than replacing
    // them.
    expect(adminPerms.has(Permission.ExamAdmissionSessionRevoke)).toBe(true);
    expect(adminPerms.has(Permission.ExamAdmissionSessionReissue)).toBe(true);

    for (const role of [
      Role.Teacher,
      Role.Proctor,
      Role.Grader,
      Role.Candidate,
      Role.Maintainer,
      Role.System,
    ]) {
      expect(
        permissionsForRole(role),
        `${role} must not hold the session-list read grant`,
      ).not.toContain(Permission.ExamAdmissionSessionView);
    }
  });
});

describe("ADR-031 D3.2 — Mode D integration commands are first-round Admin-only", () => {
  // The ten federated-admission permission keys of ADR-031 D3.2 (:876-896)
  // plus the three external-result admin keys of the C5.8 slice (:886 pull
  // keys, :895 delivery view/requeue). First round is Admin-only and the
  // grants MUST reach the preset (:907-910: a catalog entry without a preset
  // grant is "Admin-only but usable by no one"). Scope split per the D3.2
  // table — organization-surface commands are Organization-scoped,
  // identity-binding commands Candidate-scoped, and the recovery reissue
  // approval Exam-scoped; scope enforcement lives in the route layer, this
  // matrix pins who holds the keys at all.
  const MODE_D_PERMISSIONS = [
    Permission.IntegrationIssuerManage,
    Permission.IntegrationIssuerKeyManage,
    Permission.IntegrationJitGrantManage,
    Permission.IntegrationExamBindingManage,
    Permission.IntegrationFederatedCandidateProvision,
    Permission.IntegrationIdentityBindingBind,
    Permission.IntegrationIdentityBindingUnbind,
    Permission.IntegrationIdentityBindingRebindRequest,
    Permission.IntegrationIdentityBindingRebindApprove,
    Permission.ExamAdmissionSessionReissueApprove,
    Permission.IntegrationPullKeyManage,
    Permission.IntegrationResultDeliveryView,
    Permission.IntegrationResultDeliveryRequeue,
  ];

  it("grants every Mode D integration permission to Admin", () => {
    const adminPerms = asSet(permissionsForRole(Role.Admin));
    for (const permission of MODE_D_PERMISSIONS) {
      expect(
        adminPerms.has(permission),
        `${permission} must be an Admin preset grant (D3.2 :907-910)`,
      ).toBe(true);
    }
  });

  it("grants no Mode D integration permission to any other role", () => {
    for (const role of [
      Role.Teacher,
      Role.Proctor,
      Role.Grader,
      Role.Candidate,
      Role.Maintainer,
      Role.System,
    ]) {
      const granted = permissionsForRole(role) as readonly string[];
      for (const permission of MODE_D_PERMISSIONS) {
        expect(granted, `${role} must not hold ${permission}`).not.toContain(
          permission,
        );
      }
    }
  });
});

describe("retired backup-evidence capability keys are ungrantable", () => {
  // The backup-evidence subsystem was removed with its four capability keys
  // (system.backup.view / system.restore_readiness.view /
  // system.ops.policy.view / system.ops.policy.manage). Runtime grants are
  // derived exclusively from the role presets, so the grant-source pin lives
  // here: NO preset may carry a retired key. Catalog absence and route-gate
  // absence are pinned by the API whole-app conformance lock; a reintroduced
  // catalog key without a preset grant, or with one, fails one of the two.
  const RETIRED = [
    "system.backup.view",
    "system.restore_readiness.view",
    "system.ops.policy.view",
    "system.ops.policy.manage",
  ];

  it("no role preset grants any retired backup-evidence key", () => {
    for (const role of Object.values(Role)) {
      const granted = permissionsForRole(role) as readonly string[];
      for (const key of RETIRED) {
        expect(granted, `${role} must not grant retired ${key}`).not.toContain(
          key,
        );
      }
    }
  });

  it("the retired keys no longer exist in the catalog at all", () => {
    const catalogValues = Object.values(Permission) as readonly string[];
    for (const key of RETIRED) {
      expect(
        catalogValues,
        `catalog must not contain retired ${key}`,
      ).not.toContain(key);
    }
  });
});
