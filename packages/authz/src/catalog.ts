/**
 * Scoped RBAC catalog constants (RBAC-M1).
 *
 * Source of truth: `docs/adr/ADR-010-scoped-rbac-architecture.md`
 * §Permission Catalog v0, §Scope Model v0, §Role Presets.
 *
 * These are the closed, type-safe unions and the SOLE built-in permission
 * authority (ADR-010 2026-09-25 amendment). Unknown strings are prevented by
 * the closed union itself: a typo against the union is a compile error, and
 * conformance tests guard the registry surface.
 *
 * Naming: dotted `domain.resource.action` (lowercase). It is layered over —
 * and must not be conflated with — the legacy `SCREAMING_SNAKE` keys in the
 * `@exam/domain` enums, which remain only as the legacy flat-permission type.
 */

// ───────────────────────── Permissions (ADR §4) ─────────────────────────

/**
 * Permission catalog. Every key is `domain.resource.action`.
 * Grouped by domain to mirror ADR §4.1–§4.9.
 */
export const Permission = {
  // §4.1 User / Organization
  UserView: "user.view",
  UserCreate: "user.create",
  UserUpdate: "user.update",
  UserDelete: "user.delete",
  UserRoleAssign: "user.role.assign",
  UserPasswordReset: "user.password.reset",
  OrganizationView: "organization.view",
  OrganizationUpdate: "organization.update",
  SettingsView: "settings.view",
  SettingsUpdate: "settings.update",
  AuditLogView: "audit_log.view",

  // §4.2 Candidate Management
  CandidateView: "candidate.view",
  CandidateCreate: "candidate.create",
  CandidateUpdate: "candidate.update",
  CandidateImport: "candidate.import",
  // CandidateDelete (candidate.delete): granted to Admin but no
  // DELETE /candidates/:id route consumes it, so no request path can reach it.
  // Retained pending a product decision on candidate deletion.
  CandidateDelete: "candidate.delete",
  CandidateFieldView: "candidate_field.view",
  CandidateFieldCreate: "candidate_field.create",
  CandidateFieldUpdate: "candidate_field.update",
  CandidateFieldDelete: "candidate_field.delete",
  // Candidate binding commands (ADR-030 D2/D3, #645): staff-verified account
  // association for candidate profiles. First round is Admin-only. Bind and
  // claim share CandidateBindingBind (a successful claim IS a bind event,
  // audited under its own action); unbind (Q5.1 ruling) and rebind
  // (privileged correction) are separate grants.
  CandidateBindingBind: "candidate.binding.bind",
  CandidateBindingUnbind: "candidate.binding.unbind",
  CandidateBindingRebind: "candidate.binding.rebind",

  // §4.3 Course / Question
  CourseView: "course.view",
  CourseCreate: "course.create",
  CourseUpdate: "course.update",
  CourseDelete: "course.delete",
  QuestionView: "question.view",
  QuestionCreate: "question.create",
  QuestionUpdate: "question.update",
  QuestionDelete: "question.delete",
  QuestionImport: "question.import",

  // §4.4 Exam Lifecycle
  ExamView: "exam.view",
  ExamCreate: "exam.create",
  ExamUpdate: "exam.update",
  ExamPublish: "exam.publish",
  ExamUnpublish: "exam.unpublish",
  ExamClose: "exam.close",
  ExamCancel: "exam.cancel",
  ExamArchive: "exam.archive",
  ExamDelete: "exam.delete",
  ExamExtend: "exam.extend",
  ExamResultPublish: "exam.result.publish",
  ExamEnrollmentManage: "exam.enrollment.manage",
  // Roster admission commands (ADR-030 D3, #645): first round is Admin-only
  // (Teacher's ExamEnrollmentManage still covers only account-profile
  // enrollment). Roster register/update/revoke share ExamRosterManage;
  // credential issue/revoke, session revoke and session reissue are separate
  // grants. The exam-scoped admission-session list has its own read-only
  // grant (ADR-031 D2.7) so approval/revoke operators are not forced to hold
  // the list gate and vice versa.
  ExamRosterManage: "exam.roster.manage",
  ExamAdmissionCredentialIssue: "exam.admission.credential.issue",
  ExamAdmissionCredentialRevoke: "exam.admission.credential.revoke",
  ExamAdmissionSessionRevoke: "exam.admission.session.revoke",
  ExamAdmissionSessionView: "exam.admission.session.view",
  // Session reissue (ADR-030 D3/D4, #645): the staff approval half of the
  // recovery-request/claim delivery. The new session token is delivered ONLY
  // to the new device's recovery cookie — never to the operator console.
  ExamAdmissionSessionReissue: "exam.admission.session.reissue",

  // §4.5 Candidate Runtime
  ExamTake: "exam.take",
  AttemptViewOwn: "attempt.view_own",
  AttemptStart: "attempt.start",
  AttemptAnswerSave: "attempt.answer.save",
  AttemptSubmit: "attempt.submit",
  AttemptRestore: "attempt.restore",
  AttemptHeartbeatSend: "attempt.heartbeat.send",
  ScoreOwnView: "score.own.view",

  // §4.6 Proctor Runtime
  ExamRoomView: "exam_room.view",
  AttemptTimelineView: "attempt.timeline.view",
  AttemptMisconductMark: "attempt.misconduct.mark",
  AttemptTimeGrant: "attempt.time.grant",
  AttemptForceSubmit: "attempt.force_submit",
  // Authorized device takeover (ADR-030 D8, #645): advance the attempt's
  // answer-lease generation and mint/revoke holder authorization. Scope =
  // attempt; first round is Admin-only and limited to Admin scoped to the
  // organization+exam (Q12/C3). Proctor does NOT receive it — on-site
  // proctoring identity never authorizes takeover.
  AttemptDeviceTakeover: "attempt.device.takeover",
  AttemptExport: "attempt.export",

  // §4.7 Grading
  GradingQueueView: "grading.queue.view",
  GradingDetailView: "grading.detail.view",
  GradingAnswerView: "grading.answer.view",
  GradingScoreWrite: "grading.score.write",
  // GradingFinalize / GradingIdentityView: RESERVED for scoped grading
  // (scoped finalize + double-blind identity). No HTTP route gates on them:
  // grade-question + finalizeTerminalGrading run without a separate
  // capability gate, so the grants are inert. The Grader preset omits both
  // by default; Admin holds them as part of its compat superset (presets.ts).
  GradingFinalize: "grading.finalize",
  GradingIdentityView: "grading.identity.view",

  // §4.8 Scores / Results
  ScoreAllView: "score.all.view",
  ScoreExport: "score.export",

  // §4.9 System / Diagnostics
  SystemHealthView: "system.health.view",
  SystemDiagnosticsView: "system.diagnostics.view",
  // SystemBusinessIntegrityView (system.business_integrity.view):
  // (ADR-017 D8) the business-integrity diagnostics block (submitted-not-
  // terminalized / workset-mismatch attempt anomalies) is a BUSINESS-domain
  // surface, Admin-only. GET /system/diagnostics includes the `integrity`
  // block only for actors holding this capability; the operational projection
  // (Maintainer) never receives it.
  SystemBusinessIntegrityView: "system.business_integrity.view",
  // SystemBusinessSummaryView (system.business_summary.view): the
  // business-owner summary dashboard (question/exam/candidate/attempt
  // aggregates + recent exams) is BUSINESS-domain observation, Admin-only.
  // The Maintainer preset must never receive business statistics through an
  // operational capability.
  SystemBusinessSummaryView: "system.business_summary.view",
  // SystemEmailTest (system.email.test): (ADR-017 D7) — the
  // side-effecting email test action split out of the diagnostics VIEW
  // capability. VIEW CAPABILITY MUST NOT AUTHORIZE SIDE EFFECT; POST /email/test
  // is gated by this permission, never by SystemDiagnosticsView. Granted to the
  // Admin preset only; the Maintainer preset does NOT receive it by default.
  SystemEmailTest: "system.email.test",
  // SystemInfoView (system.info.view): GET /system/info is unauthenticated, so
  // no route gates on this permission. Retained pending a product decision on
  // whether system info needs a gated variant.
  SystemInfoView: "system.info.view",
  // SystemAutoSubmit / SystemHeartbeatScan / SystemLifecycleReconcile:
  // System-actor-only capabilities bound to synthetic actor identities in the
  // deadlineScanner / heartbeat plugins. Not human HTTP-route permissions; not
  // login-capable; never reach the assignment-authority path.
  SystemAutoSubmit: "system.auto_submit",
  SystemHeartbeatScan: "system.heartbeat_scan",
  SystemLifecycleReconcile: "system.lifecycle_reconcile",
  // SystemIncidentCreate (system.incident.create): System-actor-only authority
  // to create evidence-bearing incidents from a bounded detector
  // (ADR-014 §8 Gate A item 2). Held by the System preset only; creation is
  // creation-only authority and implies no time-grant (Gate B stays CLOSED).
  SystemIncidentCreate: "system.incident.create",

  // §4.10 Incident Management (ADR-014)
  IncidentView: "incident.view",
  IncidentCreate: "incident.create",
  IncidentInvestigate: "incident.investigate",
  IncidentResolve: "incident.resolve",
  // Admin-only Recovery Center read: organization-wide recovery queue and
  // aggregate incident detail. NOT granted to Proctor (Proctor uses
  // IncidentView via assignment_scoped on the core incident routes).
  IncidentRecoveryView: "incident.recovery.view",

  // §4.11 Proctor-to-Exam assignments (ADR-015)
  ExamProctorAssignmentView: "exam.proctor_assignment.view",
  ExamProctorAssignmentManage: "exam.proctor_assignment.manage",

  // §4.12 Teacher-to-Course assignments (ADR-015-style scope management) —
  // Admin-only. The carrier grants zero capabilities by itself.
  CourseTeacherAssignmentView: "course.teacher_assignment.view",
  CourseTeacherAssignmentManage: "course.teacher_assignment.manage",

  // §4.13 Grader-to-Exam assignments — Admin-only scope management. The
  // carrier grants zero capabilities by itself.
  ExamGraderAssignmentView: "exam.grader_assignment.view",
  ExamGraderAssignmentManage: "exam.grader_assignment.manage",

  // Federated admission & external integrations (ADR-031 D3.2, #645 PR-4):
  // first round is Admin-only (D3.2 :907-910 — a catalog entry without a
  // preset grant is "Admin-only but usable by no one"). EXSEM-19: catalog
  // registration is not a supported-capability claim — the deployment
  // ceiling (`admission.federated` via the bootstrap append channel) gates
  // the new product commitments; the integration scopes reuse ADR-010
  // existing scopes (Organization needs no resolver; Candidate/Exam
  // resolvers are already registered, D3.2 :904-906).
  IntegrationIssuerManage: "integration.issuer.manage",
  IntegrationIssuerKeyManage: "integration.issuer.key.manage",
  IntegrationJitGrantManage: "integration.jit.manage",
  IntegrationExamBindingManage: "integration.exam_binding.manage",
  // E0 step one: provision an account-less federated candidate profile
  // (source='federated', userId NULL — never a nullable candidateId).
  IntegrationFederatedCandidateProvision: "integration.candidate.provision",
  // External identity binding commands (D5.1): bind/unbind target an
  // existing profile (Candidate scope); the privileged correction is
  // two-phase — request/approve — and the actual rewrite lands in the
  // review transaction under `.rebind`.
  IntegrationIdentityBindingBind: "integration.identity_binding.bind",
  IntegrationIdentityBindingUnbind: "integration.identity_binding.unbind",
  IntegrationIdentityBindingRebindRequest:
    "integration.identity_binding.rebind.request",
  IntegrationIdentityBindingRebindApprove:
    "integration.identity_binding.rebind.approve",
  // Federated session offline recovery (D7.1): the staff proposal reuses the
  // existing ExamAdmissionSessionReissue; the second-phase REVIEWER holds
  // this separate approval grant (reviewer resolved from the request
  // context, never a request field — D3.2 :901-903).
  ExamAdmissionSessionReissueApprove: "exam.admission.session.reissue.approve",
  // External-result admin commands (D3.2 :886/:895, #645 PR-5 C5.8): pull-key
  // generation/rotation is RESULT DATA ACCESS (threat-matrix row 12 — the
  // one-time plaintext enables Pull reads), so it is a grant of its own,
  // separate from the other integration maintenance powers (D3.2 :898-900);
  // the delivery view and dead-letter requeue pair the console's read face
  // with the operator command. Registered in the same commit as their route
  // consumers (integrationAdmin.ts).
  IntegrationPullKeyManage: "integration.pull_key.manage",
  IntegrationResultDeliveryView: "integration.result_delivery.view",
  IntegrationResultDeliveryRequeue: "integration.result_delivery.requeue",
} as const;

/** Closed permission union. A typo is a compile error. */
export type PermissionKey = (typeof Permission)[keyof typeof Permission];

// ───────────────────────── Scopes (ADR §5) ─────────────────────────

/**
 * Scope model. `school`, `grading_task` are deferred (no tables) and therefore
 * intentionally absent. `question` is a resource, not an enforced scope
 * (ADR §5.4) — not listed as a scope.
 */
export const Scope = {
  System: "system",
  Organization: "organization",
  Course: "course",
  Exam: "exam",
  Attempt: "attempt",
  Candidate: "candidate",
  OwnAttempt: "own_attempt",
  OwnScore: "own_score",
} as const;

export type ScopeType = (typeof Scope)[keyof typeof Scope];

// ───────────────────────── Roles (ADR Role Presets) ─────────────────────────

/**
 * The seven Phase 3+ role presets. System is non-login, non-assignable; the
 * others are product defaults assigned via the existing user-management
 * surface. These code constants are the sole built-in preset authority
 * (ADR-010 2026-09-25 amendment): no DB seed rows back them. Custom-role
 * persistence is not decided by this catalog — any future custom-role model
 * requires a separate accepted design decision.
 *
 * ADR-017 D2 amendment of ADR-010: Maintainer is the seventh
 * built-in assignable human role — the Application Maintainer / System
 * Operations Owner preset. It holds ONLY operational observation
 * capabilities and zero business permissions.
 */
export const Role = {
  Admin: "Admin",
  Teacher: "Teacher",
  Proctor: "Proctor",
  Grader: "Grader",
  Candidate: "Candidate",
  Maintainer: "Maintainer",
  System: "System",
} as const;

export type RoleKey = (typeof Role)[keyof typeof Role];

// Audit actions are owned by auditActions.ts (AUDIT-M1: full legacy union and
// API audit-boundary validation). See that module for the closed set; the
// barrel re-exports `AuditAction` / `AuditActionKey` for convenience.
