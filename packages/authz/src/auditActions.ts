/**
 * Audit action constants (AUDIT-M1).
 *
 * Closed, type-safe union of every audit action written by the platform.
 * This file owns vocabulary only. Lifecycle, durability, obligation,
 * frequency, payload validation, and runtime emitter ownership are separate
 * concerns defined by the API audit boundary.
 *
 * **NO rename.** The legacy spellings (`attempt.forceSubmit`,
 * `grading.score_entered`, `export_scores`, `branding.update`, …) are the wire
 * and stored vocabulary and are kept verbatim; new vocabulary is additive
 * (ADR "Naming collision guard"). Lifecycle and compatibility decisions are
 * recorded by the policy layer rather than encoded in this enum.
 */

export const AuditAction = {
  // ── Admin / account ──
  AdminBootstrap: "admin.bootstrap",
  AdminPasswordResetLocal: "admin.password_reset.local",

  // ── Auth ──
  LoginSuccess: "login.success",
  LoginFailure: "login.failure",
  Logout: "logout",
  AuthProfileUpdate: "auth.profile_update",
  AuthPasswordUpdate: "auth.password_update",
  // Identity lifecycle. Issuance of a reset capability is an atomic
  // credential fact (committed with token + outbox); rejected/burst request
  // observations are best-effort under a separate action. Both record the
  // routing outcome only — never a client-visible signal, and the actor is
  // always the anonymous requester, never the target account.
  AuthPasswordResetRequested: "auth.password_reset_requested",
  AuthPasswordResetRequestRejected: "auth.password_reset_request_rejected",
  AuthPasswordReset: "auth.password_reset",

  // ── Attempt lifecycle (candidate runtime) ──
  AttemptStart: "attempt.start",
  AttemptSaveAnswer: "attempt.saveAnswer",
  AttemptSubmit: "attempt.submit",
  AttemptRestore: "attempt.restore",

  // ── Attempt admin / proctor operations ──
  AttemptForceSubmit: "attempt.forceSubmit",
  // Authorized device takeover (ADR-030 D8, #645): applied handoff and
  // security revoke are separate audit facts. Payload carries the operator
  // basis, candidate, old/new generation, and handoff id — never a token or
  // digest.
  AttemptLeaseTakeover: "attempt.lease.takeover",
  AttemptLeaseRevoke: "attempt.lease.revoke",
  AttemptExtendTime: "attempt.extendTime",
  AttemptTimeGrant: "attempt.timeGrant",
  AttemptMisconductFlagged: "attempt.misconductFlagged",
  AttemptExported: "attempt.exported",

  // ── System actor (scanners) ──
  AttemptAutoSubmit: "attempt.autoSubmit",
  AttemptDisrupted: "attempt.disrupted",

  // ── Branding / settings ──
  BrandingUpdate: "branding.update",

  // ── System operations (ADR-017 D7) ──
  // POST /email/test is a side-effecting action; it is audited under its own
  // action, never under a diagnostics-view action.
  SystemEmailTest: "system.email.test",
  // Retired with the backup-evidence subsystem removal: the only emitter
  // (PUT /system/ops-policy) is gone and the audit policy marks this action
  // deprecated. The key stays declared for historical audit-row rendering.
  // Formerly (ADR-017 D9): Admin records the operational policy INTENT.
  OpsPolicyUpdated: "ops.policy.updated",

  // ── Candidate ──
  CandidateCreate: "candidate.create",
  CandidateUpdate: "candidate.update",
  CandidateImport: "candidate.import",
  CandidatePasswordReset: "candidate.password_reset",

  // ── Candidate fields ──
  CandidateFieldCreate: "candidate_field.create",
  CandidateFieldUpdate: "candidate_field.update",
  CandidateFieldDelete: "candidate_field.delete",

  // ── Course ──
  CourseCreate: "course.create",
  CourseUpdate: "course.update",
  CourseDelete: "course.delete",

  // ── Enrollment ──
  EnrollmentAdd: "enrollment.add",
  EnrollmentRemove: "enrollment.remove",

  // ── Exam lifecycle ──
  ExamCreate: "exam.create",
  ExamUpdate: "exam.update",
  ExamPublish: "exam.publish",
  ExamUnpublish: "exam.unpublish",
  ExamClose: "exam.close",
  ExamCancel: "exam.cancel",
  ExamArchive: "exam.archive",
  ExamDelete: "exam.delete",
  ExamExtend: "exam.extend",
  ExamPublishResults: "exam.publish_results",
  ExamOpen: "exam.open",
  ExamClosed: "exam.closed",

  // ── Exam policy profiles (authoring templates) ──
  ExamProfileCreate: "exam_profile.create",
  ExamProfileUpdate: "exam_profile.update",
  ExamProfileDelete: "exam_profile.delete",

  // ── Question ──
  QuestionCreate: "question.create",
  QuestionUpdate: "question.update",
  QuestionDelete: "question.delete",
  QuestionImport: "question.import",

  // ── User ──
  UserCreate: "user.create",
  UserUpdate: "user.update",
  UserProfileUpdated: "user.profile_updated",
  UserDisabled: "user.disabled",
  UserReactivated: "user.reactivated",
  UserDelete: "user.delete",
  // Staff invitation lifecycle.
  UserInvited: "user.invited",
  UserInvitationRevoked: "user.invitation_revoked",
  UserInvitationAccepted: "user.invitation_accepted",

  // ── Exports ──
  ExportScores: "export_scores",
  AuditLogExported: "audit_log.exported",

  // ── Grading ──
  GradingScoreEntered: "grading.score_entered",
  GradingFinalized: "grading.finalized",

  // ── Privileged access and authority ──
  GradingDetailViewed: "grading.detail_viewed",
  UserRoleChanged: "user.role_changed",

  // ── Published exam security-sensitive update ──
  ExamPublishedScheduleUpdated: "exam.published_schedule_updated",

  // ── Email outbox ──
  EmailOutboxCreated: "email.outbox_created",
  EmailSendFailed: "email.send_failed",
  EmailSendRetried: "email.send_retried",

  // ── Proctor incidents ──
  ProctorIncidentMarked: "proctor.incident_marked",

  // ── Exam incidents (ADR-014) ──
  IncidentCreated: "incident.created",
  IncidentInvestigated: "incident.investigated",
  IncidentNoteAdded: "incident.note_added",
  IncidentSeverityChanged: "incident.severity_changed",
  IncidentResolved: "incident.resolved",
  IncidentDismissed: "incident.dismissed",
  IncidentActionLinked: "incident.action_linked",
  IncidentAttemptLinked: "incident.attempt_linked",
  IncidentInterruptionLinked: "incident.interruption_linked",

  // ── Proctor-to-Exam assignments (ADR-015) ──
  ExamProctorAssigned: "exam.proctor_assigned",
  ExamProctorRevoked: "exam.proctor_revoked",

  // ── Teacher-to-Course assignments (ADR-010 §4.12 carriers) ──
  CourseTeacherAssigned: "course.teacher_assigned",
  CourseTeacherRevoked: "course.teacher_revoked",

  // ── Grader-to-Exam assignments (ADR-010 §4.13 carriers) ──
  ExamGraderAssigned: "exam.grader_assigned",
  ExamGraderRevoked: "exam.grader_revoked",

  // ── Roster admission & candidate binding (ADR-030 D3/D4, #645) ──
  // Roster-entry lifecycle: register/update/revoke is the write-once
  // snapshot ledger (Q10-a) — each command audits with operator + exam
  // anchors; update carries the before/after registration-key pointers.
  AdmissionRosterRegister: "admission.roster.register",
  AdmissionRosterUpdate: "admission.roster.update",
  AdmissionRosterRevoke: "admission.roster.revoke",
  // Credential lifecycle: issue audits NEVER carry the token or its digest
  // (the plaintext exists only in its one-time delivery); revoke blocks new
  // redemption only (C2 dichotomy).
  AdmissionCredentialIssue: "admission.credential.issue",
  AdmissionCredentialRevoke: "admission.credential.revoke",
  // Redemption is the authority event that converts a one-time credential
  // into an admission session: the credential is consumed, the roster
  // profile materialized and the session minted in ONE transaction whose
  // audit row names the resulting session. The actor is the roster candidate
  // (`candidate:<candidateProfileId>`), never the anonymous HTTP caller.
  AdmissionCredentialRedeem: "admission.credential.redeem",
  // Admission-session lifecycle: revoke is the explicit C2 "revoke current
  // answering authorization" command (not a submission). REISSUE records
  // the staff approval of a recovery request, emitted in the same
  // transaction that revokes the old session (ADR-030 D3).
  AdmissionSessionRevoke: "admission.session.revoke",
  AdmissionSessionReissue: "admission.session.reissue",
  // Candidate binding event ledger (ADR-030 D2/D5): every event records
  // operator, basis (依据) and before/after user pointers; claim is a bind
  // event after ownership verification (audited under its own action);
  // unbind is the Q5.1 approved capability; rebind is the privileged
  // correction (BOUND(A) → BOUND(B)) with a separate reviewer.
  CandidateBindingBind: "candidate.binding.bind",
  CandidateBindingClaim: "candidate.binding.claim",
  CandidateBindingUnbind: "candidate.binding.unbind",
  CandidateBindingRebind: "candidate.binding.rebind",

  // ── Federated admission & external integrations (ADR-031 D12, #645 PR-4) ──
  // Issuer lifecycle (D3.1/D3.2/D3.3): every command audits in the same
  // transaction as the write. Key rotation records before/after fingerprints
  // (+ overlap window); disable records the disabled fingerprint and the
  // number of revoked sessions — never key material or API keys (D12
  // :1943-1951 redlines).
  IntegrationIssuerCreate: "integration.issuer.create",
  IntegrationIssuerUpdate: "integration.issuer.update",
  IntegrationIssuerEnable: "integration.issuer.enable",
  IntegrationIssuerDisable: "integration.issuer.disable",
  IntegrationIssuerKeyRotate: "integration.issuer.key_rotate",
  // E0 account-less federated candidate provision (D5.1): source='federated',
  // user_id NULL; candidate_profiles.fields never enter the payload.
  IntegrationCandidateProvision: "integration.candidate.provision",
  // External exam binding lifecycle (D5.2); update carries the JIT
  // enrollment-flag before/after values (the E1 second authorization).
  IntegrationExamBindingCreate: "integration.exam_binding.create",
  IntegrationExamBindingUpdate: "integration.exam_binding.update",
  IntegrationExamBindingRevoke: "integration.exam_binding.revoke",
  // External identity binding lifecycle (D5.1): bind/unbind record the basis
  // and the affected profile; the privileged correction is two-phase —
  // request/cancel/approve name the request line id, requested_by and both
  // profile pointers, and the actual rewrite in the review transaction is
  // its own `.rebind` row (D12 :1932).
  IntegrationIdentityBindingBind: "integration.identity_binding.bind",
  IntegrationIdentityBindingUnbind: "integration.identity_binding.unbind",
  IntegrationIdentityBindingRebindRequest:
    "integration.identity_binding.rebind.request",
  IntegrationIdentityBindingRebindCancel:
    "integration.identity_binding.rebind.cancel",
  IntegrationIdentityBindingRebindApprove:
    "integration.identity_binding.rebind.approve",
  IntegrationIdentityBindingRebind: "integration.identity_binding.rebind",
  // Launch redemption (D7): the actor is the candidate self
  // (candidate:<candidateId>); the row names issuer/exam/session anchors and
  // whether an old session was superseded — never the grant or its fragments.
  IntegrationLaunchRedeem: "integration.launch.redeem",
  // JIT provisioning (D6): actor is the issuer synthetic subject
  // (issuer:<issuerId>, D12 :1902-1906); metadata names the grant/binding
  // anchors and which objects the transaction created.
  IntegrationJitProvision: "integration.jit.provision",
  // Federated session offline recovery handoff (D7.1): the proposal and the
  // reviewer-side approval each record the request line id, requested_by and
  // the operator's stated basis (D12 :1937).
  AdmissionSessionRecoverPropose: "admission.session.recover.propose",
  AdmissionSessionRecoverApprove: "admission.session.recover.approve",
  // External result delivery dispositions (ADR-031 D12 :1951-1953, #645
  // PR-5): dead and cancel are emitted by the delivery loop with the
  // system:external-result-delivery synthetic actor; the requeue is the
  // operator command on a dead letter (D12 :1949) and the pull-key rotation
  // the operator command on an issuer's Pull API key (D12 :1942) — both
  // emitted by the integrationAdmin routes. Each registered in the same
  // commit as its production emitter (externalResultLoop.ts /
  // integrationAdmin.ts). The Pull read row (D12 :1951) registers with its
  // own emitter, the Pull route's read transaction (integrationResults.ts,
  // #645 C5.9).
  IntegrationResultDeliveryDead: "integration.result_delivery.dead",
  IntegrationResultDeliveryCancel: "integration.result_delivery.cancel",
  IntegrationPullKeyRotate: "integration.pull_key.rotate",
  IntegrationResultDeliveryRequeue: "integration.result_delivery.requeue",
  // Pull read (D8.6 :1748-1753 / D12 :1951): actor issuer:<issuerId>,
  // target the external_issuers row — the audit row IS the record that a
  // leaked key cannot pull results without a trace. Metadata carries the
  // query anchors and shape facts, never result content.
  IntegrationResultPull: "integration.result.pull",
} as const;

export type AuditActionKey = (typeof AuditAction)[keyof typeof AuditAction];

const AUDIT_ACTION_VALUES: ReadonlySet<string> = new Set(
  Object.values(AuditAction),
);

/** Type guard: true iff `value` is a known {@link AuditActionKey}. */
export function isAuditAction(value: unknown): value is AuditActionKey {
  return typeof value === "string" && AUDIT_ACTION_VALUES.has(value);
}

/**
 * Asserts `action` is a known {@link AuditActionKey}. Throws on unknown.
 * Used at the API audit boundary so an unregistered action fails loud
 * (ADR §3.9 — never silently accept a malformed audit row).
 */
export function assertAuditAction(
  action: string,
): asserts action is AuditActionKey {
  if (!AUDIT_ACTION_VALUES.has(action)) {
    throw new Error(
      `Unknown audit action: ${action}. Add it to AuditAction in @exam/authz.`,
    );
  }
}
