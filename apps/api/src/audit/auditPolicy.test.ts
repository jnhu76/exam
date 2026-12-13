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
