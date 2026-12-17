import { describe, expect, it } from "vitest";
import { AuditAction, type AuditActionKey } from "@exam/authz";
import {
  AUDIT_ACTION_DEFINITIONS,
  validateAuditPayload,
} from "./auditPolicy.js";

const INCIDENT_ID = "incident-1";
const EXAM_ID = "exam-1";
const ATTEMPT_ID = "attempt-1";

describe("auditPolicy — Incident payloads use canonical domain values", () => {
  it("IncidentCreated accepts a canonical type and version 1", () => {
    const out = validateAuditPayload(AuditAction.IncidentCreated, {
      incidentId: INCIDENT_ID,
      examId: EXAM_ID,
      type: "network_interruption",
      version: 1,
    });
    expect(out.type).toBe("network_interruption");
    expect(out.version).toBe(1);
  });

  it("IncidentCreated rejects an arbitrary type string", () => {
    expect(() =>
      validateAuditPayload(AuditAction.IncidentCreated, {
        incidentId: INCIDENT_ID,
        examId: EXAM_ID,
        type: "not_a_real_type",
        version: 1,
      }),
    ).toThrow();
  });

  it("IncidentCreated rejects version 0", () => {
    expect(() =>
      validateAuditPayload(AuditAction.IncidentCreated, {
        incidentId: INCIDENT_ID,
        examId: EXAM_ID,
        type: "other",
        version: 0,
      }),
    ).toThrow();
  });

  it("IncidentCreated rejects a negative version", () => {
    expect(() =>
      validateAuditPayload(AuditAction.IncidentCreated, {
        incidentId: INCIDENT_ID,
        examId: EXAM_ID,
        type: "other",
        version: -1,
      }),
    ).toThrow();
  });

  it("IncidentCreated rejects a non-integer version", () => {
    expect(() =>
      validateAuditPayload(AuditAction.IncidentCreated, {
        incidentId: INCIDENT_ID,
        examId: EXAM_ID,
        type: "other",
        version: 1.5,
      }),
    ).toThrow();
  });

  it("IncidentCreated rejects extra keys (strict object)", () => {
    expect(() =>
      validateAuditPayload(AuditAction.IncidentCreated, {
        incidentId: INCIDENT_ID,
        examId: EXAM_ID,
        type: "other",
        version: 1,
        description: "free text must not leak into audit",
      }),
    ).toThrow();
  });

  it("IncidentSeverityChanged accepts canonical before/after severities", () => {
    const out = validateAuditPayload(AuditAction.IncidentSeverityChanged, {
      incidentId: INCIDENT_ID,
      beforeSeverity: "info",
      afterSeverity: "critical",
      version: 2,
      reasonCode: null,
    });
    expect(out.beforeSeverity).toBe("info");
    expect(out.afterSeverity).toBe("critical");
  });

  it("IncidentSeverityChanged rejects an arbitrary severity", () => {
    expect(() =>
      validateAuditPayload(AuditAction.IncidentSeverityChanged, {
        incidentId: INCIDENT_ID,
        beforeSeverity: "info",
        afterSeverity: "catastrophic",
        version: 2,
        reasonCode: null,
      }),
    ).toThrow();
  });

  it("IncidentActionLinked accepts a canonical action type", () => {
    const out = validateAuditPayload(AuditAction.IncidentActionLinked, {
      incidentId: INCIDENT_ID,
      actionType: "time_grant",
      actionId: "adj-1",
      attemptId: ATTEMPT_ID,
      version: 1,
    });
    expect(out.actionType).toBe("time_grant");
  });

  it("IncidentActionLinked rejects an arbitrary action type", () => {
    expect(() =>
      validateAuditPayload(AuditAction.IncidentActionLinked, {
        incidentId: INCIDENT_ID,
        actionType: "misconduct_mark",
        actionId: "adj-1",
        attemptId: ATTEMPT_ID,
        version: 1,
      }),
    ).toThrow();
  });

  it("IncidentAttemptLinked accepts a canonical relationship type", () => {
    const out = validateAuditPayload(AuditAction.IncidentAttemptLinked, {
      incidentId: INCIDENT_ID,
      attemptId: ATTEMPT_ID,
      relationshipType: "affected",
      version: 1,
    });
    expect(out.relationshipType).toBe("affected");
  });

  it("IncidentAttemptLinked rejects an arbitrary relationship type", () => {
    expect(() =>
      validateAuditPayload(AuditAction.IncidentAttemptLinked, {
        incidentId: INCIDENT_ID,
        attemptId: ATTEMPT_ID,
        relationshipType: "frenemy",
        version: 1,
      }),
    ).toThrow();
  });

  it("every Incident version field is a positive integer (version 0 and negative rejected)", () => {
    // Each incident audit action carries `version`; assert the strict
    // positive-integer rule across all of them with a representative valid
    // payload per action.
    const versions: Array<{
      action: AuditActionKey;
      payload: Record<string, unknown>;
    }> = [
      {
        action: AuditAction.IncidentCreated,
        payload: {
          incidentId: INCIDENT_ID,
          examId: EXAM_ID,
          type: "other",
          version: 1,
        },
      },
      {
        action: AuditAction.IncidentInvestigated,
        payload: { incidentId: INCIDENT_ID, version: 1, reasonCode: null },
      },
      {
        action: AuditAction.IncidentNoteAdded,
        payload: {
          incidentId: INCIDENT_ID,
          noteId: "note-1",
          version: 1,
        },
      },
      {
        action: AuditAction.IncidentSeverityChanged,
        payload: {
          incidentId: INCIDENT_ID,
          beforeSeverity: "info",
          afterSeverity: "major",
          version: 1,
          reasonCode: null,
        },
      },
      {
        action: AuditAction.IncidentResolved,
        payload: { incidentId: INCIDENT_ID, version: 1, reasonCode: null },
      },
      {
        action: AuditAction.IncidentDismissed,
        payload: { incidentId: INCIDENT_ID, version: 1, reasonCode: null },
      },
      {
        action: AuditAction.IncidentActionLinked,
        payload: {
          incidentId: INCIDENT_ID,
          actionType: "force_submit",
          actionId: ATTEMPT_ID,
          attemptId: ATTEMPT_ID,
          version: 1,
        },
      },
      {
        action: AuditAction.IncidentAttemptLinked,
        payload: {
          incidentId: INCIDENT_ID,
          attemptId: ATTEMPT_ID,
          relationshipType: "referenced",
          version: 1,
        },
      },
      {
        action: AuditAction.IncidentInterruptionLinked,
        payload: {
          incidentId: INCIDENT_ID,
          interruptionId: "interruption-1",
          attemptId: ATTEMPT_ID,
          version: 1,
        },
      },
    ];

    for (const { action, payload } of versions) {
      expect(validateAuditPayload(action, payload).version).toBe(1);
      expect(() =>
        validateAuditPayload(action, { ...payload, version: 0 }),
      ).toThrow();
      expect(() =>
        validateAuditPayload(action, { ...payload, version: -1 }),
      ).toThrow();
    }
  });
});

describe("auditPolicy — Proctor-to-Exam assignment payloads (ADR-015 §14)", () => {
  const ASSIGNMENT_ID = "assignment-1";
  const PROCTOR_USER_ID = "proctor-1";
  const ACTOR_ID = "actor-1";
  const OPERATION_ID = "11111111-1111-4111-8111-111111111111";
  const AT = "2026-02-01T00:00:00.000Z";

  it("ExamProctorAssigned accepts the frozen bounded metadata", () => {
    const out = validateAuditPayload(AuditAction.ExamProctorAssigned, {
      organizationId: "org-1",
      examId: EXAM_ID,
      proctorUserId: PROCTOR_USER_ID,
      assignmentId: ASSIGNMENT_ID,
      actorId: ACTOR_ID,
      operationId: OPERATION_ID,
      assignedAt: AT,
      reasonCode: "pre-exam planning",
    });
    expect(out.assignmentId).toBe(ASSIGNMENT_ID);
    expect(out.reasonCode).toBe("pre-exam planning");
  });

  it("ExamProctorAssigned rejects extra keys (strict object) and a non-datetime assignedAt", () => {
    expect(() =>
      validateAuditPayload(AuditAction.ExamProctorAssigned, {
        organizationId: "org-1",
        examId: EXAM_ID,
        proctorUserId: PROCTOR_USER_ID,
        assignmentId: ASSIGNMENT_ID,
        actorId: ACTOR_ID,
        operationId: OPERATION_ID,
        assignedAt: "not-a-datetime",
      }),
    ).toThrow();
    expect(() =>
      validateAuditPayload(AuditAction.ExamProctorAssigned, {
        organizationId: "org-1",
        examId: EXAM_ID,
        proctorUserId: PROCTOR_USER_ID,
        assignmentId: ASSIGNMENT_ID,
        actorId: ACTOR_ID,
        operationId: OPERATION_ID,
        assignedAt: AT,
        candidatePii: "must not appear",
      }),
    ).toThrow();
  });

  it("ExamProctorRevoked accepts the frozen bounded metadata", () => {
    const out = validateAuditPayload(AuditAction.ExamProctorRevoked, {
      organizationId: "org-1",
      examId: EXAM_ID,
      proctorUserId: PROCTOR_USER_ID,
      assignmentId: ASSIGNMENT_ID,
      actorId: ACTOR_ID,
      operationId: OPERATION_ID,
      revokedAt: AT,
      reasonCode: null,
    });
    expect(out.revokedAt).toBe(AT);
    expect(out.reasonCode).toBeNull();
  });

  it("ExamProctorRevoked rejects a missing revokedAt and an over-long reasonCode", () => {
    expect(() =>
      validateAuditPayload(AuditAction.ExamProctorRevoked, {
        organizationId: "org-1",
        examId: EXAM_ID,
        proctorUserId: PROCTOR_USER_ID,
        assignmentId: ASSIGNMENT_ID,
        actorId: ACTOR_ID,
        operationId: OPERATION_ID,
        reasonCode: null,
      }),
    ).toThrow();
    expect(() =>
      validateAuditPayload(AuditAction.ExamProctorRevoked, {
        organizationId: "org-1",
        examId: EXAM_ID,
        proctorUserId: PROCTOR_USER_ID,
        assignmentId: ASSIGNMENT_ID,
        actorId: ACTOR_ID,
        operationId: OPERATION_ID,
        revokedAt: AT,
        reasonCode: "x".repeat(101),
      }),
    ).toThrow();
  });
});

describe("auditPolicy — roster admission & candidate binding payloads (ADR-030 D3/D4, #645)", () => {
  const EXAM = "exam-s4b";
  const ENTRY = "roster-entry-1";
  const PROFILE = "profile-1";
  const USER_A = "user-a";
  const USER_B = "user-b";

  it("roster lifecycle payloads carry the exam/entry anchors; update pins before/after keys", () => {
    expect(
      validateAuditPayload(AuditAction.AdmissionRosterRegister, {
        examId: EXAM,
        rosterEntryId: ENTRY,
        registrationKey: "s-001",
      }),
    ).toMatchObject({ registrationKey: "s-001" });

    expect(
      validateAuditPayload(AuditAction.AdmissionRosterUpdate, {
        examId: EXAM,
        rosterEntryId: ENTRY,
        previousRegistrationKey: "s-001",
        registrationKey: "s-002",
      }),
    ).toMatchObject({ previousRegistrationKey: "s-001" });

    expect(() =>
      validateAuditPayload(AuditAction.AdmissionRosterUpdate, {
        examId: EXAM,
        rosterEntryId: ENTRY,
        registrationKey: "s-002",
      }),
    ).toThrow(); // missing before-pointer — strict object
  });

  it("credential issue NEVER accepts a token or digest field", () => {
    expect(() =>
      validateAuditPayload(AuditAction.AdmissionCredentialIssue, {
        examId: EXAM,
        rosterEntryId: ENTRY,
        credentialId: "cred-1",
        operationId: "op-1",
        newlyIssued: true,
        credentialKind: "roster",
        token: "secret",
      }),
    ).toThrow(); // strict object: no token can ever enter the audit row
    expect(() =>
      validateAuditPayload(AuditAction.AdmissionCredentialIssue, {
        examId: EXAM,
        rosterEntryId: ENTRY,
        credentialId: "cred-1",
        operationId: "op-1",
        newlyIssued: true,
        credentialKind: "roster",
        tokenDigest: "0".repeat(64),
      }),
    ).toThrow();
    expect(
      validateAuditPayload(AuditAction.AdmissionCredentialIssue, {
        examId: EXAM,
        rosterEntryId: ENTRY,
        credentialId: "cred-1",
        operationId: "op-1",
        newlyIssued: false,
        credentialKind: "roster",
      }),
    ).toMatchObject({ newlyIssued: false });
  });

  it("binding events require the basis; rebind requires the reviewer; unbind pins the removed account", () => {
    // `source` is valid here so the rejection isolates the missing basis.
    const base = {
      candidateProfileId: PROFILE,
      userId: USER_B,
      source: "roster",
    };
    expect(() =>
      validateAuditPayload(AuditAction.CandidateBindingBind, base),
    ).toThrow(); // basis is required (operator's 依据)
    expect(
      validateAuditPayload(AuditAction.CandidateBindingBind, {
        ...base,
        basis: "现场核验身份证明",
        source: "roster",
      }),
    ).toMatchObject({ basis: "现场核验身份证明", source: "roster" });
    expect(
      validateAuditPayload(AuditAction.CandidateBindingClaim, {
        ...base,
        basis: "核验后认领名册档案",
        source: "roster",
      }),
    ).toMatchObject({ userId: USER_B, source: "roster" });

    expect(
      validateAuditPayload(AuditAction.CandidateBindingUnbind, {
        candidateProfileId: PROFILE,
        previousUserId: USER_A,
        basis: "账号归属更正",
      }),
    ).toMatchObject({ previousUserId: USER_A });

    const rebind = {
      candidateProfileId: PROFILE,
      previousUserId: USER_A,
      userId: USER_B,
      basis: "特权更正：绑错账号",
    };
    expect(() =>
      validateAuditPayload(AuditAction.CandidateBindingRebind, rebind),
    ).toThrow(); // reviewerId is required on the privileged correction
    expect(
      validateAuditPayload(AuditAction.CandidateBindingRebind, {
        ...rebind,
        reviewerId: "reviewer-1",
      }),
    ).toMatchObject({ reviewerId: "reviewer-1", previousUserId: USER_A });
  });

  it("binding events record the profile source; provisional bind adds the ticket evidence", () => {
    const base = {
      candidateProfileId: PROFILE,
      userId: USER_B,
      basis: "身份核验记录",
    };
    // ADR-031 D2.5/D13: bind and claim share this payload, and every binding
    // event carries the profile's provenance (all four source values).
    for (const source of [
      "account",
      "roster",
      "provisional",
      "federated",
    ] as const) {
      expect(
        validateAuditPayload(AuditAction.CandidateBindingBind, {
          ...base,
          source,
        }),
      ).toMatchObject({ source });
      expect(
        validateAuditPayload(AuditAction.CandidateBindingClaim, {
          ...base,
          source,
        }),
      ).toMatchObject({ source });
    }

    // `source` is required: a binding row without provenance is unreadable
    // for the Mode C audit ledger.
    expect(() =>
      validateAuditPayload(AuditAction.CandidateBindingBind, base),
    ).toThrow();
    expect(() =>
      validateAuditPayload(AuditAction.CandidateBindingClaim, base),
    ).toThrow();

    // The consumed ticket's credentialId is the D2.6 verification evidence;
    // it is optional (roster bind/claim events have no ticket).
    expect(
      validateAuditPayload(AuditAction.CandidateBindingBind, {
        ...base,
        source: "provisional",
        credentialId: "cred-1",
      }),
    ).toMatchObject({ credentialId: "cred-1" });
    expect(
      validateAuditPayload(AuditAction.CandidateBindingClaim, {
        ...base,
        source: "roster",
      }),
    ).not.toHaveProperty("credentialId");

    // Strict payload (D12): no plaintext ticket or digest is representable.
    for (const forbidden of [
      { token: "secret" },
      { tokenDigest: "0".repeat(64) },
    ]) {
      expect(() =>
        validateAuditPayload(AuditAction.CandidateBindingBind, {
          ...base,
          source: "provisional",
          credentialId: "cred-1",
          ...forbidden,
        }),
      ).toThrow();
    }
  });

  it("session.reissue is ACTIVE and records old/new pointers without a token", () => {
    expect(
      AUDIT_ACTION_DEFINITIONS[AuditAction.AdmissionSessionReissue].lifecycle,
    ).toBe("active");
    expect(
      AUDIT_ACTION_DEFINITIONS[AuditAction.AdmissionSessionRevoke].lifecycle,
    ).toBe("active");

    const approval = {
      examId: "00000000-0000-4000-8000-000000000001",
      recoveryRequestId: "00000000-0000-4000-8000-000000000002",
      candidateProfileId: "00000000-0000-4000-8000-000000000003",
      previousSessionId: "00000000-0000-4000-8000-000000000004",
      credentialKind: "roster",
      verificationBasis: "考务现场核验持票人与新设备",
    };
    expect(
      validateAuditPayload(AuditAction.AdmissionSessionReissue, approval),
    ).toMatchObject(approval);
    // The claim adds the delivered session pointer and carries no basis.
    expect(
      validateAuditPayload(AuditAction.AdmissionSessionReissue, {
        ...approval,
        verificationBasis: undefined,
        newSessionId: "00000000-0000-4000-8000-000000000005",
      }),
    ).toMatchObject({
      previousSessionId: approval.previousSessionId,
      newSessionId: "00000000-0000-4000-8000-000000000005",
    });
    // D2.7: a provisional approval records its kind and basis too.
    expect(
      validateAuditPayload(AuditAction.AdmissionSessionReissue, {
        ...approval,
        credentialKind: "provisional",
      }),
    ).toMatchObject({
      credentialKind: "provisional",
      verificationBasis: approval.verificationBasis,
    });
    // The kind is mandatory on BOTH halves of the shared action.
    expect(() =>
      validateAuditPayload(AuditAction.AdmissionSessionReissue, {
        examId: approval.examId,
        recoveryRequestId: approval.recoveryRequestId,
        candidateProfileId: approval.candidateProfileId,
        previousSessionId: approval.previousSessionId,
      }),
    ).toThrow();
    // Strict payload: no token/digest field can be recorded.
    expect(() =>
      validateAuditPayload(AuditAction.AdmissionSessionReissue, {
        ...approval,
        token: "secret",
      }),
    ).toThrow();
  });
});

describe("admission provenance payloads (ADR-031 D2.2/D2.3/D12)", () => {
  const EXAM_ID = "00000000-0000-4000-8000-000000000101";
  const CREDENTIAL_ID = "00000000-0000-4000-8000-000000000102";
  const ROSTER_ENTRY_ID = "00000000-0000-4000-8000-000000000103";
  const SESSION_ID = "00000000-0000-4000-8000-000000000104";

  it("credential.issue accepts an unrostered ticket with its provisional kind", () => {
    expect(
      validateAuditPayload(AuditAction.AdmissionCredentialIssue, {
        examId: EXAM_ID,
        rosterEntryId: null,
        credentialId: CREDENTIAL_ID,
        operationId: "op-provisional-issue",
        newlyIssued: true,
        credentialKind: "provisional",
      }),
    ).toMatchObject({
      rosterEntryId: null,
      credentialKind: "provisional",
    });
  });

  it("credential.issue keeps the rostered shape and its roster kind", () => {
    expect(
      validateAuditPayload(AuditAction.AdmissionCredentialIssue, {
        examId: EXAM_ID,
        rosterEntryId: ROSTER_ENTRY_ID,
        credentialId: CREDENTIAL_ID,
        operationId: "op-roster-issue",
        newlyIssued: true,
        credentialKind: "roster",
      }),
    ).toMatchObject({
      rosterEntryId: ROSTER_ENTRY_ID,
      credentialKind: "roster",
    });
  });

  it("credential.issue requires the credential kind", () => {
    expect(() =>
      validateAuditPayload(AuditAction.AdmissionCredentialIssue, {
        examId: EXAM_ID,
        rosterEntryId: ROSTER_ENTRY_ID,
        credentialId: CREDENTIAL_ID,
        operationId: "op-missing-kind",
        newlyIssued: true,
      }),
    ).toThrow();
  });

  it("credential.revoke accepts a null locator with the row kind and requires it", () => {
    expect(
      validateAuditPayload(AuditAction.AdmissionCredentialRevoke, {
        examId: EXAM_ID,
        rosterEntryId: null,
        credentialId: CREDENTIAL_ID,
        credentialKind: "provisional",
      }),
    ).toMatchObject({ rosterEntryId: null, credentialKind: "provisional" });

    expect(() =>
      validateAuditPayload(AuditAction.AdmissionCredentialRevoke, {
        examId: EXAM_ID,
        rosterEntryId: ROSTER_ENTRY_ID,
        credentialId: CREDENTIAL_ID,
      }),
    ).toThrow();
  });

  it("session.revoke requires the session's credential kind", () => {
    expect(
      validateAuditPayload(AuditAction.AdmissionSessionRevoke, {
        examId: EXAM_ID,
        sessionId: SESSION_ID,
        terminatedAdmissionId: null,
        credentialKind: "provisional",
      }),
    ).toMatchObject({ credentialKind: "provisional" });

    expect(() =>
      validateAuditPayload(AuditAction.AdmissionSessionRevoke, {
        examId: EXAM_ID,
        sessionId: SESSION_ID,
        terminatedAdmissionId: null,
      }),
    ).toThrow();
  });
});

describe("admission.credential.redeem provenance (ADR-031 D2.4/D12)", () => {
  const base = {
    credentialId: "credential-1",
    examId: "exam-1",
    sessionId: "session-1",
  };

  it("accepts a provisional redemption with a null roster locator", () => {
    expect(
      validateAuditPayload(AuditAction.AdmissionCredentialRedeem, {
        ...base,
        rosterEntryId: null,
        credentialKind: "provisional",
      }),
    ).toMatchObject({
      rosterEntryId: null,
      credentialKind: "provisional",
    });
  });

  it("accepts a roster redemption with credentialKind='roster'", () => {
    expect(
      validateAuditPayload(AuditAction.AdmissionCredentialRedeem, {
        ...base,
        rosterEntryId: "roster-entry-1",
        credentialKind: "roster",
      }),
    ).toMatchObject({
      rosterEntryId: "roster-entry-1",
      credentialKind: "roster",
    });
  });

  it("rejects a redemption without credentialKind", () => {
    expect(() =>
      validateAuditPayload(AuditAction.AdmissionCredentialRedeem, {
        ...base,
        rosterEntryId: "roster-entry-1",
      }),
    ).toThrow();
  });
});

describe("ADR-031 D12 — Mode D integration audit actions (#645 PR-4)", () => {
  // The PR-4 rows of the ADR-031 D12 table (:1924-1937). Every action here
  // is a same-transaction actor (D3.2 :911, D3.3, D6 :1233-1236,
  // D7 :1305-1326, D7.1), so D12 :1921-1922 pins lifecycle=active and
  // durability=atomic for all of them. The PR-5 delivery rows register with
  // their own emitters and are pinned by their own describes below (dead/
  // cancel with the loop, pull-key rotation/requeue with the admin
  // commands, the pull read row with the Pull route).
  const MODE_D_ACTIONS = [
    "integration.issuer.create",
    "integration.issuer.update",
    "integration.issuer.enable",
    "integration.issuer.disable",
    "integration.issuer.key_rotate",
    "integration.candidate.provision",
    "integration.exam_binding.create",
    "integration.exam_binding.update",
    "integration.exam_binding.revoke",
    "integration.identity_binding.bind",
    "integration.identity_binding.unbind",
    "integration.identity_binding.rebind.request",
    "integration.identity_binding.rebind.cancel",
    "integration.identity_binding.rebind.approve",
    "integration.identity_binding.rebind",
    "integration.launch.redeem",
    "integration.jit.provision",
    "admission.session.recover.propose",
    "admission.session.recover.approve",
  ] as const;

  /** Registration gate shared by the shape tests below. */
  function expectModeDActionsRegistered(): void {
    for (const action of MODE_D_ACTIONS) {
      expect(
        action in AUDIT_ACTION_DEFINITIONS,
        `${action} must have an auditPolicy definition (ADR-031 D12)`,
      ).toBe(true);
    }
  }

  it("registers every Mode D action as atomic with the reserved-until-emitter lifecycle (D12 :1921-1922)", () => {
    expectModeDActionsRegistered();
    // C4.4 (#645) ships the launch transaction, so exactly these two actions
    // now have a production emitter and flip to `active` (the
    // auditArchitecture guard grounds `active` in the recursive production
    // emitter inventory). C4.5 (#645) ships the operator commands, so the
    // issuer/exam-binding/identity-binding/provision emitters flip with it.
    // C4.6 (#645) ships the issuer lifecycle commands, so
    // enable/disable/key_rotate flip with it. C4.7 (#645) ships the D7.1
    // recovery handoff channel, so the propose/confirm pair flips with it.
    const EMITTED_BY_LAUNCH = new Set([
      "integration.launch.redeem",
      "integration.jit.provision",
    ]);
    const EMITTED_BY_MANAGEMENT = new Set([
      "integration.issuer.create",
      "integration.issuer.update",
      "integration.candidate.provision",
      "integration.exam_binding.create",
      "integration.exam_binding.update",
      "integration.exam_binding.revoke",
      "integration.identity_binding.bind",
      "integration.identity_binding.unbind",
      "integration.identity_binding.rebind.request",
      "integration.identity_binding.rebind.cancel",
      "integration.identity_binding.rebind.approve",
      "integration.identity_binding.rebind",
    ]);
    const EMITTED_BY_ISSUER_LIFECYCLE = new Set([
      "integration.issuer.enable",
      "integration.issuer.disable",
      "integration.issuer.key_rotate",
    ]);
    const EMITTED_BY_RECOVERY_HANDOFF = new Set([
      "admission.session.recover.propose",
      "admission.session.recover.approve",
    ]);
    for (const action of MODE_D_ACTIONS) {
      const definition = AUDIT_ACTION_DEFINITIONS[action as AuditActionKey];
      expect(definition, `${action} definition`).toBeDefined();
      // D12 pins the ATOMIC durability contract (same-transaction actor).
      const expectedLifecycle =
        EMITTED_BY_LAUNCH.has(action) ||
        EMITTED_BY_MANAGEMENT.has(action) ||
        EMITTED_BY_ISSUER_LIFECYCLE.has(action) ||
        EMITTED_BY_RECOVERY_HANDOFF.has(action)
          ? "active"
          : "reserved";
      expect(definition?.lifecycle, `${action} lifecycle`).toBe(
        expectedLifecycle,
      );
      expect(definition?.durability, `${action} durability`).toBe("atomic");
    }
  });

  it("records both rebind parties on the privileged identity-binding rewrite (D12 :1932, CandidateBindingRebind precedent)", () => {
    expectModeDActionsRegistered();
    // D3.2 :901-903: the reviewer is resolved from the request context and
    // must differ from the requester; D12 :1911-1912: the row records the
    // request line id and requested_by so "who requested, who reviewed" is
    // independently reconstructible from audit.
    const rebindPayload = {
      requestId: "rebind-request-1",
      requestedBy: "requester-user-1",
      reviewerId: "reviewer-user-2",
      fromCandidateProfileId: "profile-1",
      toCandidateProfileId: "profile-2",
    };
    expect(
      validateAuditPayload(
        "integration.identity_binding.rebind" as AuditActionKey,
        rebindPayload,
      ),
    ).toMatchObject(rebindPayload);
    expect(
      validateAuditPayload(
        "integration.identity_binding.rebind.approve" as AuditActionKey,
        rebindPayload,
      ),
    ).toMatchObject(rebindPayload);
    // D12 :1932 tail: when the `to` profile is provisional, both audit rows
    // carry the ticket-verification credentialId (D2.6) — the same optional
    // slot as bindingEventPayload; account/roster targets omit it.
    const provisionalTo = { ...rebindPayload, credentialId: "credential-1" };
    expect(
      validateAuditPayload(
        "integration.identity_binding.rebind" as AuditActionKey,
        provisionalTo,
      ),
    ).toMatchObject({ credentialId: "credential-1" });
    expect(
      validateAuditPayload(
        "integration.identity_binding.rebind.approve" as AuditActionKey,
        provisionalTo,
      ),
    ).toMatchObject({ credentialId: "credential-1" });
    // The slot is evidence-only: a ticket plaintext field stays
    // unrepresentable (D12 :1943-1951 redlines).
    expect(() =>
      validateAuditPayload(
        "integration.identity_binding.rebind" as AuditActionKey,
        { ...provisionalTo, token: "ticket-plaintext" },
      ),
    ).toThrow();
  });

  it("records before/after key fingerprints on issuer key rotation and never a private key (D12 :1927)", () => {
    expectModeDActionsRegistered();
    const rotated = validateAuditPayload(
      "integration.issuer.key_rotate" as AuditActionKey,
      {
        issuerId: "issuer-1",
        previousKeyFingerprint: "sha256-old",
        keyFingerprint: "sha256-new",
        overlapSeconds: 300,
      },
    );
    expect(rotated).toMatchObject({
      issuerId: "issuer-1",
      previousKeyFingerprint: "sha256-old",
      keyFingerprint: "sha256-new",
      overlapSeconds: 300,
    });
    expect(
      validateAuditPayload("integration.issuer.key_rotate" as AuditActionKey, {
        issuerId: "issuer-1",
        previousKeyFingerprint: null,
        keyFingerprint: "sha256-new",
        overlapSeconds: null,
      }),
    ).toMatchObject({ previousKeyFingerprint: null, overlapSeconds: null });
  });

  it("records the disabled fingerprint and revoked session count on issuer disable, never key material (D12 :1926)", () => {
    expectModeDActionsRegistered();
    expect(
      validateAuditPayload("integration.issuer.disable" as AuditActionKey, {
        issuerId: "issuer-1",
        disabledKeyFingerprint: "sha256-current",
        revokedSessionCount: 3,
      }),
    ).toMatchObject({
      revokedSessionCount: 3,
      disabledKeyFingerprint: "sha256-current",
    });
    expect(() =>
      validateAuditPayload("integration.issuer.disable" as AuditActionKey, {
        issuerId: "issuer-1",
        disabledKeyFingerprint: "sha256-current",
        revokedSessionCount: 3,
        apiKey: "secret-value",
      }),
    ).toThrow();
  });

  it("records the launch redemption anchors and never the grant itself (D12 :1933)", () => {
    expectModeDActionsRegistered();
    expect(
      validateAuditPayload("integration.launch.redeem" as AuditActionKey, {
        issuerId: "issuer-1",
        examId: "exam-1",
        sessionId: "session-1",
        supersededSessionId: null,
      }),
    ).toMatchObject({ issuerId: "issuer-1", sessionId: "session-1" });
    expect(() =>
      validateAuditPayload("integration.launch.redeem" as AuditActionKey, {
        issuerId: "issuer-1",
        examId: "exam-1",
        sessionId: "session-1",
        supersededSessionId: null,
        grant: "eyJhbGciOiJSUzI1NiJ9.launch-grant-body",
      }),
    ).toThrow();
  });

  it("records what JIT provision created with the grant and binding ids (D6 :1233-1236 / D12 :1934)", () => {
    expectModeDActionsRegistered();
    expect(
      validateAuditPayload("integration.jit.provision" as AuditActionKey, {
        issuerId: "issuer-1",
        launchGrantId: "grant-1",
        bindingId: "binding-1",
        examId: "exam-1",
        createdProfile: true,
        createdBinding: true,
        createdEnrollment: true,
      }),
    ).toMatchObject({ issuerId: "issuer-1", launchGrantId: "grant-1" });
  });

  it("records the federated candidate provision with source=federated and no fields blob (D12 :1929)", () => {
    expectModeDActionsRegistered();
    expect(
      validateAuditPayload(
        "integration.candidate.provision" as AuditActionKey,
        {
          candidateProfileId: "profile-1",
          source: "federated",
        },
      ),
    ).toMatchObject({ candidateProfileId: "profile-1", source: "federated" });
    // D12 redline (:1943-1951): candidate_profiles.fields never enters audit.
    expect(() =>
      validateAuditPayload(
        "integration.candidate.provision" as AuditActionKey,
        {
          candidateProfileId: "profile-1",
          source: "federated",
          fields: { student_number: "20240001" },
        },
      ),
    ).toThrow();
  });

  it("records request line, requester and basis on the federated recovery handoff pair (D12 :1937)", () => {
    expectModeDActionsRegistered();
    for (const action of [
      "admission.session.recover.propose",
      "admission.session.recover.approve",
    ] as const) {
      expect(
        validateAuditPayload(action as AuditActionKey, {
          examId: "exam-1",
          recoveryRequestId: "request-1",
          requestedBy: "staff-user-1",
          verificationBasis: "phone call with the candidate",
        }),
      ).toMatchObject({
        recoveryRequestId: "request-1",
        requestedBy: "staff-user-1",
      });
    }
  });

  it("records the exam-binding JIT before/after values (D12 :1930)", () => {
    expectModeDActionsRegistered();
    expect(
      validateAuditPayload(
        "integration.exam_binding.update" as AuditActionKey,
        {
          issuerId: "issuer-1",
          examId: "exam-1",
          examBindingId: "exam-binding-1",
          previousAllowJitEnrollment: false,
          allowJitEnrollment: true,
        },
      ),
    ).toMatchObject({
      examBindingId: "exam-binding-1",
      previousAllowJitEnrollment: false,
      allowJitEnrollment: true,
    });
  });

  it("registers the pull read row with its emitter — the Pull route slice (D8.6 :1748-1753, #645 C5.9)", () => {
    // The delivery-disposition pair (dead / cancel) registered with the
    // delivery loop (#645 PR-5 C5.7) and the admin-command pair (pull-key
    // rotation / requeue) with the integrationAdmin routes (#645 PR-5 C5.8);
    // the last PR-5 row registers with the Pull route's own read
    // transaction, which ships in this slice.
    for (const action of ["integration.result.pull"]) {
      expect(
        action in AUDIT_ACTION_DEFINITIONS,
        `${action} must have an auditPolicy definition (ADR-031 D12 :1951)`,
      ).toBe(true);
    }
  });
});

describe("auditPolicy — federated credential kind (ADR-031 SI6/D12, #645 C4.4)", () => {
  // A federated admission session derives kind = 'federated' from its grant
  // origin (admissionSessionRepo.ts AdmissionSessionKind). The logout
  // (auth.ts) and the console revocation (admissionRoster.ts) write
  // `session.kind` into this enum; a missing 'federated' value would fail
  // the audit payload validation and turn logout/revoke into 503/500. The
  // five credential-family actions share the enum.

  it("accepts credentialKind 'federated' on all five credential-family payloads", () => {
    expect(
      validateAuditPayload(AuditAction.AdmissionCredentialIssue, {
        examId: EXAM_ID,
        rosterEntryId: null,
        credentialId: "cred-fed-1",
        operationId: "op-fed-1",
        newlyIssued: true,
        credentialKind: "federated",
      }),
    ).toMatchObject({ credentialKind: "federated" });

    expect(
      validateAuditPayload(AuditAction.AdmissionCredentialRevoke, {
        examId: EXAM_ID,
        rosterEntryId: null,
        credentialId: "cred-fed-1",
        credentialKind: "federated",
      }),
    ).toMatchObject({ credentialKind: "federated" });

    expect(
      validateAuditPayload(AuditAction.AdmissionCredentialRedeem, {
        credentialId: "cred-fed-1",
        rosterEntryId: null,
        examId: EXAM_ID,
        sessionId: "session-fed-1",
        credentialKind: "federated",
      }),
    ).toMatchObject({
      credentialKind: "federated",
      sessionId: "session-fed-1",
    });

    expect(
      validateAuditPayload(AuditAction.AdmissionSessionRevoke, {
        examId: EXAM_ID,
        sessionId: "session-fed-1",
        terminatedAdmissionId: null,
        credentialKind: "federated",
      }),
    ).toMatchObject({ credentialKind: "federated" });

    expect(
      validateAuditPayload(AuditAction.AdmissionSessionReissue, {
        examId: EXAM_ID,
        recoveryRequestId: "request-fed-1",
        candidateProfileId: "profile-fed-1",
        previousSessionId: "session-fed-0",
        credentialKind: "federated",
        verificationBasis: "考务现场核验",
      }),
    ).toMatchObject({ credentialKind: "federated" });
  });

  it("keeps the enum closed: 'account' is not an admission credential kind", () => {
    expect(() =>
      validateAuditPayload(AuditAction.AdmissionCredentialRedeem, {
        credentialId: "cred-fed-1",
        rosterEntryId: null,
        examId: EXAM_ID,
        sessionId: "session-fed-1",
        credentialKind: "account",
      }),
    ).toThrow();
  });
});

describe("ADR-031 D12 — external result delivery disposition actions (#645 PR-5)", () => {
  // The first PR-5 group of the D12 audit action table (:1951-1953): dead and
  // cancel are emitted by the delivery loop (externalResultLoop plugin) with
  // the system:external-result-delivery synthetic actor, each as a
  // same-transaction write composed with the fenced status transition — so
  // both register lifecycle=active (the emitter lands in the same commit) and
  // durability=atomic. Metadata carries attemptCount plus the error category
  // or the closed-set cancel_reason and NEVER an upstream response body — the
  // strict schemas make the redlined content unrepresentable.
  const DELIVERY_DISPOSITION_ACTIONS = [
    "integration.result_delivery.dead",
    "integration.result_delivery.cancel",
  ] as const;

  it("registers both disposition actions as active + atomic (D12 :1921-1922, emitter lands with this slice)", () => {
    for (const action of DELIVERY_DISPOSITION_ACTIONS) {
      expect(
        action in AUDIT_ACTION_DEFINITIONS,
        `${action} must have an auditPolicy definition (ADR-031 D12)`,
      ).toBe(true);
      const definition = AUDIT_ACTION_DEFINITIONS[action as AuditActionKey];
      expect(definition, `${action} definition`).toBeDefined();
      expect(definition?.lifecycle, `${action} lifecycle`).toBe("active");
      expect(definition?.durability, `${action} durability`).toBe("atomic");
    }
  });

  it("dead metadata carries attemptCount and the error category; no upstream body slot exists", () => {
    const payload = {
      deliveryId: "0b3e6c1e-5f7a-4c2d-9a1b-2e4d6f8a0c3e",
      issuerId: "issuer-1",
      attemptCount: 24,
      errorCategory: "upstream_5xx",
    };
    expect(
      validateAuditPayload(
        "integration.result_delivery.dead" as AuditActionKey,
        payload,
      ),
    ).toMatchObject(payload);
    // D12 red line: the upstream response body is not representable — a
    // strict schema rejects any extra field, including a body-shaped one.
    expect(() =>
      validateAuditPayload(
        "integration.result_delivery.dead" as AuditActionKey,
        {
          ...payload,
          responseBody: "<html>upstream error page</html>",
        },
      ),
    ).toThrow();
    // attemptCount is the delivery-charge fact and must be present.
    expect(() =>
      validateAuditPayload(
        "integration.result_delivery.dead" as AuditActionKey,
        {
          deliveryId: "delivery-1",
          issuerId: "issuer-1",
          errorCategory: "timeout",
        },
      ),
    ).toThrow();
  });

  it("cancel metadata carries the closed-set cancel_reason and no free-form error text", () => {
    expect(
      validateAuditPayload(
        "integration.result_delivery.cancel" as AuditActionKey,
        {
          deliveryId: "delivery-2",
          issuerId: "issuer-1",
          cancelReason: "exam_binding_revoked",
        },
      ),
    ).toMatchObject({
      deliveryId: "delivery-2",
      issuerId: "issuer-1",
      cancelReason: "exam_binding_revoked",
    });
    expect(
      validateAuditPayload(
        "integration.result_delivery.cancel" as AuditActionKey,
        {
          deliveryId: "delivery-2",
          issuerId: "issuer-1",
          cancelReason: "identity_binding_unbound",
        },
      ),
    ).toMatchObject({ cancelReason: "identity_binding_unbound" });
    // The table's cancel_reason CHECK is a closed set of two — the audit
    // schema mirrors it.
    expect(() =>
      validateAuditPayload(
        "integration.result_delivery.cancel" as AuditActionKey,
        {
          deliveryId: "delivery-2",
          issuerId: "issuer-1",
          cancelReason: "operator_was_upset",
        },
      ),
    ).toThrow();
  });
});

describe("ADR-031 D12 — external result pull-key rotation and requeue actions (#645 PR-5 C5.8)", () => {
  // The C5.8 rows of the D12 table (:1942 pull-key rotation, :1949 requeue):
  // both are operator commands on the integrationAdmin surface emitting their
  // audit row in the command's own transaction, so both register
  // lifecycle=active (the routes land in the same commit — the
  // auditArchitecture ACTIVE_WITH_ZERO_CALLSITES=0 discipline) and
  // durability=atomic. Metadata red lines: rotation records the rotation time
  // and NEVER the API key or its digest (:1942); requeue records the delivery
  // charge (attemptCount) and NEVER an upstream response body (:1949) — the
  // strict schemas make the redlined content unrepresentable.
  it("registers both admin actions as active + atomic (D12 :1921-1922, emitters land with this slice)", () => {
    for (const action of [
      "integration.pull_key.rotate",
      "integration.result_delivery.requeue",
    ]) {
      expect(
        action in AUDIT_ACTION_DEFINITIONS,
        `${action} must have an auditPolicy definition (ADR-031 D12)`,
      ).toBe(true);
      const definition = AUDIT_ACTION_DEFINITIONS[action as AuditActionKey];
      expect(definition, `${action} definition`).toBeDefined();
      expect(definition?.lifecycle, `${action} lifecycle`).toBe("active");
      expect(definition?.durability, `${action} durability`).toBe("atomic");
    }
  });

  it("rotate metadata carries the rotation time and has no slot for the API key or its digest (D12 :1942)", () => {
    const payload = {
      issuerId: "issuer-1",
      rotatedAt: "2026-06-01T09:00:00.000Z",
    };
    expect(
      validateAuditPayload(
        "integration.pull_key.rotate" as AuditActionKey,
        payload,
      ),
    ).toMatchObject(payload);
    // Red line: key material and its digest are not representable — a strict
    // schema rejects any extra field, including key-shaped ones.
    expect(() =>
      validateAuditPayload("integration.pull_key.rotate" as AuditActionKey, {
        ...payload,
        apiKey: "rxQ8sTf3d0VFdMdDLvNuKx9ZgfB6fSNfrGvLuEg4Tmc",
      }),
    ).toThrow();
    expect(() =>
      validateAuditPayload("integration.pull_key.rotate" as AuditActionKey, {
        ...payload,
        resultApiKeyDigest:
          "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
      }),
    ).toThrow();
    // The rotation time is the one fact D12 pins — it must be required.
    expect(() =>
      validateAuditPayload("integration.pull_key.rotate" as AuditActionKey, {
        issuerId: "issuer-1",
      }),
    ).toThrow();
  });

  it("requeue metadata carries attemptCount and has no slot for an upstream response body (D12 :1949)", () => {
    const payload = {
      deliveryId: "delivery-3",
      issuerId: "issuer-1",
      attemptCount: 24,
    };
    expect(
      validateAuditPayload(
        "integration.result_delivery.requeue" as AuditActionKey,
        payload,
      ),
    ).toMatchObject(payload);
    // Red line: no upstream response body slot exists.
    expect(() =>
      validateAuditPayload(
        "integration.result_delivery.requeue" as AuditActionKey,
        {
          ...payload,
          responseBody: "<html>upstream error page</html>",
        },
      ),
    ).toThrow();
    // attemptCount is the delivery-charge fact and must be present.
    expect(() =>
      validateAuditPayload(
        "integration.result_delivery.requeue" as AuditActionKey,
        {
          deliveryId: "delivery-3",
          issuerId: "issuer-1",
        },
      ),
    ).toThrow();
  });
});

describe("ADR-031 D12 — external result pull read action (#645 PR-5 C5.9)", () => {
  // The last PR-5 row of the D12 table (:1951): the Pull route writes
  // integration.result.pull in the same transaction as the read (D8.6
  // :1748-1753), actor issuer:<issuerId>, target the external_issuers row —
  // lifecycle active (the emitter lands in this commit; the
  // auditArchitecture guard grounds `active` in the production emitter
  // inventory) and durability atomic. Metadata carries the query anchors and
  // the shape facts (externalExamKey, result count, paged) and NEVER result
  // content — the strict schema makes score-shaped fields unrepresentable.

  it("registers the pull read action as active + atomic (D12 :1921-1922)", () => {
    expect(
      "integration.result.pull" in AUDIT_ACTION_DEFINITIONS,
      "integration.result.pull must have an auditPolicy definition (ADR-031 D12)",
    ).toBe(true);
    const definition =
      AUDIT_ACTION_DEFINITIONS["integration.result.pull" as AuditActionKey];
    expect(definition, "integration.result.pull definition").toBeDefined();
    expect(definition?.lifecycle, "integration.result.pull lifecycle").toBe(
      "active",
    );
    expect(definition?.durability, "integration.result.pull durability").toBe(
      "atomic",
    );
  });

  it("pull metadata carries the query anchors and shape facts; result content is not representable (D12 :1951)", () => {
    // Registration gate first: the shape assertions below are meaningful
    // only once the definition exists.
    expect(
      "integration.result.pull" in AUDIT_ACTION_DEFINITIONS,
      "integration.result.pull must have an auditPolicy definition (ADR-031 D12)",
    ).toBe(true);
    const payload = {
      issuerId: "issuer-1",
      externalExamKey: "exam-key-1",
      externalSubject: "subject-1",
      resultCount: 3,
      paged: true,
    };
    expect(
      validateAuditPayload(
        "integration.result.pull" as AuditActionKey,
        payload,
      ),
    ).toMatchObject(payload);
    // The subject filter is optional; the anchors and shape facts are not.
    expect(
      validateAuditPayload("integration.result.pull" as AuditActionKey, {
        issuerId: "issuer-1",
        externalExamKey: "exam-key-1",
        resultCount: 0,
        paged: false,
      }),
    ).toMatchObject({ resultCount: 0, paged: false });
    expect(() =>
      validateAuditPayload("integration.result.pull" as AuditActionKey, {
        issuerId: "issuer-1",
        externalExamKey: "exam-key-1",
      }),
    ).toThrow();
    expect(() =>
      validateAuditPayload("integration.result.pull" as AuditActionKey, {
        externalExamKey: "exam-key-1",
        resultCount: 1,
        paged: false,
      }),
    ).toThrow();
    // D12 red line: result content has no slot — a strict schema rejects
    // score-shaped fields.
    expect(() =>
      validateAuditPayload("integration.result.pull" as AuditActionKey, {
        ...payload,
        totalScore: 88.5,
      }),
    ).toThrow();
    expect(() =>
      validateAuditPayload("integration.result.pull" as AuditActionKey, {
        ...payload,
        passed: true,
      }),
    ).toThrow();
  });
});
