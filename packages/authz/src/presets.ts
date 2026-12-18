/**
 * Role preset matrix (RBAC-M2).
 *
 * These are **default grants** (preset permissions) and the runtime preset
 * authority. ADR §Role Presets names the matrix; this file is what the API
 * reads. Scope narrowing per resource is a SEPARATE enforcement layer, NOT
 * applied here — its owner is the per-route declaration in apps/api
 * (scopedCapability teacher/proctor/grader access + SQL-side LIST filters).
 *
 * Boundary invariants encoded here (ADR §7 review checklist):
 *  - Admin is a compatibility superset (no Candidate-own, no System-only).
 *  - Teacher does NOT automatically grade / view candidate answers / proctor.
 *  - Proctor cannot grade / view answers / publish results by default.
 *  - Grader can grade but cannot publish results by default.
 *  - Candidate is own-scope only.
 *  - System is non-login, non-assignable, SYS-only perms.
 */
import {
  Permission,
  Role,
  Scope,
  type PermissionKey,
  type RoleKey,
} from "./catalog.js";

export interface RolePreset {
  /** Stable role key. Code constants are the sole role-preset authority (ADR-010 2026-09-25 amendment: the `roles` seed table was never built and is retired). */
  key: RoleKey;
  /** Human label (zh-CN UI may override via i18n; this is the canonical fallback). */
  label: string;
  /** One-line purpose from the ADR. */
  purpose: string;
  /** Immutable built-in preset. Authority lives in these code constants, not in DB rows (ADR-010 2026-09-25 amendment). */
  isSystem: boolean;
  /** Whether a human can be assigned this role via user management. */
  assignable: boolean;
  /** Whether this role may log in. System may not. */
  loginAllowed: boolean;
  /** Default scope the role operates at when no scoped assignment narrows it. */
  defaultScope: ScopeTypeForPreset;
  /** Default permission grants (preset matrix). */
  permissions: readonly PermissionKey[];
  /** Subset of permissions flagged sensitive for audit/scrutiny. */
  sensitivePermissions: readonly PermissionKey[];
}

/** Scope types a preset default may declare. */
type ScopeTypeForPreset = (typeof Scope)[keyof typeof Scope];

// ───────────────────────── Admin (compatibility superset) ─────────────────────────

const ADMIN_PERMISSIONS: readonly PermissionKey[] = [
  // User / Organization
  Permission.UserView,
  Permission.UserCreate,
  Permission.UserUpdate,
  Permission.UserDelete,
  Permission.UserRoleAssign,
  Permission.UserPasswordReset,
  Permission.OrganizationView,
  Permission.OrganizationUpdate,
  Permission.SettingsView,
  Permission.SettingsUpdate,
  Permission.AuditLogView,
  // Candidate management
  Permission.CandidateView,
  Permission.CandidateCreate,
  Permission.CandidateUpdate,
  Permission.CandidateImport,
  Permission.CandidateDelete,
  Permission.CandidateFieldView,
  Permission.CandidateFieldCreate,
  Permission.CandidateFieldUpdate,
  Permission.CandidateFieldDelete,
  // Course / Question
  Permission.CourseView,
  Permission.CourseCreate,
  Permission.CourseUpdate,
  Permission.CourseDelete,
  Permission.QuestionView,
  Permission.QuestionCreate,
  Permission.QuestionUpdate,
  Permission.QuestionDelete,
  Permission.QuestionImport,
  // Exam lifecycle
  Permission.ExamView,
  Permission.ExamCreate,
  Permission.ExamUpdate,
  Permission.ExamPublish,
  Permission.ExamUnpublish,
  Permission.ExamClose,
  Permission.ExamCancel,
  Permission.ExamArchive,
  Permission.ExamDelete,
  Permission.ExamExtend,
  Permission.ExamResultPublish,
  Permission.ExamEnrollmentManage,
  // Proctor runtime — compat superset (the trap perms + monitoring reads)
  Permission.ExamRoomView,
  Permission.AttemptTimelineView,
  Permission.AttemptMisconductMark,
  Permission.AttemptTimeGrant,
  Permission.AttemptForceSubmit,
  // Authorized device takeover (ADR-030 D8, #645) — Admin-only, scoped to
  // the target attempt's organization+exam by the route resolver.
  Permission.AttemptDeviceTakeover,
  Permission.AttemptExport,
  // Grading — compat superset (preserve current Admin grading access)
  Permission.GradingQueueView,
  Permission.GradingDetailView,
  Permission.GradingAnswerView,
  Permission.GradingScoreWrite,
  Permission.GradingFinalize,
  Permission.GradingIdentityView,
  // Scores / Results
  Permission.ScoreAllView,
  Permission.ScoreExport,
  // System / diagnostics (current /system/diagnostics is Admin-gated)
  Permission.SystemHealthView,
  Permission.SystemDiagnosticsView,
  // (ADR-017 D8) the business-integrity diagnostics block is an
  // Admin-only business-domain surface; Maintainer never receives it.
  Permission.SystemBusinessIntegrityView,
  // The business-owner summary dashboard is Admin-only business
  // observation — never granted to Maintainer.
  Permission.SystemBusinessSummaryView,
  // ADR-017 D7: email test is a side effect, split out of the
  // diagnostics view capability. Admin keeps it (compatibility preserved);
  // Maintainer does NOT receive it by default.
  Permission.SystemEmailTest,
  // Incident management (ADR-014)
  Permission.IncidentView,
  Permission.IncidentCreate,
  Permission.IncidentInvestigate,
  Permission.IncidentResolve,
  // Admin-only Recovery Center read (J5-R0): NOT granted to Proctor.
  Permission.IncidentRecoveryView,
  // Proctor-to-Exam assignment management (ADR-015 §16) — Admin only; never
  // granted to Proctor/Teacher/Grader/Candidate.
  Permission.ExamProctorAssignmentView,
  Permission.ExamProctorAssignmentManage,
  // Teacher-to-Course assignment management (issue #286 §3B) — Admin only;
  // the scope carrier itself grants zero capabilities.
  Permission.CourseTeacherAssignmentView,
  Permission.CourseTeacherAssignmentManage,
  // Grader-to-Exam assignment management (issue #296) — Admin only; the
  // scope carrier itself grants zero capabilities.
  Permission.ExamGraderAssignmentView,
  Permission.ExamGraderAssignmentManage,
  // Roster admission + candidate binding (ADR-030 D2/D3, #645) —
  // first-round grants are Admin-ONLY: roster register/update/revoke,
  // credential issue/revoke, session revoke, the read-only session list
  // (ADR-031 D2.7), and the binding commands (bind/claim share
  // CandidateBindingBind; unbind = Q5.1 ruling; rebind = privileged
  // correction). Teacher's ExamEnrollmentManage still covers account-profile
  // enrollment only; Proctor/Grader/Candidate get nothing here. Session
  // REISSUE gates only the staff approval half of the recovery flow
  // (ADR-030 D3): the candidate's request/claim halves are unauthenticated by
  // design and carry no capability (EXSEM-19).
  Permission.ExamRosterManage,
  Permission.ExamAdmissionCredentialIssue,
  Permission.ExamAdmissionCredentialRevoke,
  Permission.ExamAdmissionSessionRevoke,
  Permission.ExamAdmissionSessionView,
  Permission.ExamAdmissionSessionReissue,
  Permission.CandidateBindingBind,
  Permission.CandidateBindingUnbind,
  Permission.CandidateBindingRebind,
  // Federated admission & external integrations (ADR-031 D3.2, #645 PR-4) —
  // first round is Admin-only (D3.2 :907-910): issuer/trust-root and exam
  // binding commands (Organization scope), the account-less federated
  // candidate provision, the external identity binding commands
  // (Candidate scope), the two-phase rebind request/approve pair, and the
  // federated recovery reissue REVIEW grant (Exam scope; the proposal half
  // reuses ExamAdmissionSessionReissue above). The external-result admin
  // commands (C5.8: pull-key rotation,
  // the delivery diagnostics read face, the dead-letter requeue) join the
  // same first-round Admin-only rule. The deployment ceiling
  // (admission.federated / integration.external_result) still gates the
  // NEW commitments these grants unlock (EXSEM-19).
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

// ───────────────────────── Teacher (course/exam manager) ─────────────────────────
//
// Authority = capability × assignment, not capability alone. Teacher@Course
// reach is enforced in apps/api: the teacher_course_assignments carrier
// persists the Teacher↔Course episodes, the course/question/exam routes declare
// teacherAccess: "course_assignment_scoped" (resolved fresh per request), and
// LIST routes filter in SQL BEFORE pagination. Admin keeps its org-wide
// short-circuit. Which capabilities narrow under this rule is owned by those
// route declarations, not by this preset.

const TEACHER_PERMISSIONS: readonly PermissionKey[] = [
  Permission.OrganizationView,
  Permission.CandidateView,
  Permission.CourseView,
  Permission.CourseCreate,
  Permission.CourseUpdate,
  Permission.QuestionView,
  Permission.QuestionCreate,
  Permission.QuestionUpdate,
  Permission.QuestionDelete,
  Permission.QuestionImport,
  Permission.ExamView,
  Permission.ExamCreate,
  Permission.ExamUpdate,
  Permission.ExamPublish,
  Permission.ExamClose,
  Permission.ExamEnrollmentManage,
  Permission.ExamResultPublish,
  Permission.ScoreAllView,
  // Explicitly NOT granted: GradingAnswerView, GradingScoreWrite, proctor perms.
];

// ───────────────────────── Proctor (exam-room runtime authority) ─────────────────────────

const PROCTOR_PERMISSIONS: readonly PermissionKey[] = [
  Permission.ExamRoomView,
  Permission.AttemptTimelineView,
  // J4-I1D (ADR-015 §13 / ADR-014 §8 target grant): the low-risk incident
  // read/create/investigate set, activated ONLY behind the J4-I1B resolver
  // enforcement. incident.resolve stays Admin-only (terminal judgment).
  Permission.IncidentView,
  Permission.IncidentCreate,
  Permission.IncidentInvestigate,
  // AttemptMisconductMark + AttemptForceSubmit are deliberately NOT Proctor
  // capabilities: the routes stay scoped (`proctorAccess = admin_only`) and the
  // permissions remain valid Admin grants. A future dangerous-permissions
  // policy profile may re-add them ONLY with its own activation gate — they are
  // not deferred Proctor capabilities.
  // Operator time grant (AttemptTimeGrant) is Admin-only; Proctor has no grant path.
  // Explicitly NOT granted: grading.*, ExamResultPublish, ScoreAllView, ExamPublish.
];

// ───────────────────────── Grader (manual scoring) ─────────────────────────
//
// Grader@Exam reach is enforced at runtime. The grader_exam_assignments carrier
// persists the Grader↔Exam episodes; grading detail/write routes resolve the
// attempt→exam chain fresh from the DB per request (graderAccess:
// "exam_assignment_scoped") and the grading-queue LIST filters in SQL BEFORE
// pagination/count. Authority = capability × assignment: the Grader preset
// capabilities above are NECESSARY but not sufficient — without an active
// assignment row the routes answer 404 (anti-enumeration) and the queue is
// empty. Admin stays org-wide.

const GRADER_PERMISSIONS: readonly PermissionKey[] = [
  Permission.GradingQueueView,
  Permission.GradingDetailView,
  Permission.GradingAnswerView,
  Permission.GradingScoreWrite,
  // GradingFinalize — ⚠️ scoped (not all graders finalize); omitted by default.
  // GradingIdentityView — ⚠️ scoped (double-blind denies); omitted by default.
  // Explicitly NOT granted: ExamResultPublish.
];

// ───────────────────────── Maintainer (system operations owner) ─────────────────────────

/**
 * Application Maintainer preset (ADR-017 D2/D3 Plane B, amends ADR-010 role
 * preset set).
 *
 * HARD CONSTRAINT: ONLY operational observation capabilities, zero business
 * permissions. No `user.*`, `candidate.*`, `course.*`, `question.*`, `exam.*`,
 * `grading.*`, `score.*`, no incident business mutation, no force-submit /
 * time-grant / misconduct, no result publish, no email test side effect, no
 * permanently-forbidden execution capability (ADR-017 D4).
 */
const MAINTAINER_PERMISSIONS: readonly PermissionKey[] = [
  Permission.SystemHealthView,
  Permission.SystemDiagnosticsView,
];

// ───────────────────────── Candidate (own-scope runtime) ─────────────────────────

const CANDIDATE_PERMISSIONS: readonly PermissionKey[] = [
  Permission.ExamTake,
  Permission.AttemptViewOwn,
  Permission.AttemptStart,
  Permission.AttemptAnswerSave,
  Permission.AttemptSubmit,
  Permission.AttemptRestore,
  Permission.AttemptHeartbeatSend,
  Permission.ScoreOwnView,
];

/**
 * Fixed capability subset of a roster credential session (ADR-030 D3/D9.2).
 *
 * A credential session is NOT a users row and never reads
 * `user_role_assignments`; its capabilities are this closed set, further
 * narrowed by the session's single-exam scope. This constant is the single
 * authority — the auth boundary must not inline a second copy.
 */
export const CANDIDATE_SESSION_CAPABILITIES: readonly PermissionKey[] =
  Object.freeze([
    Permission.ExamTake,
    Permission.AttemptViewOwn,
    Permission.AttemptStart,
    Permission.AttemptAnswerSave,
    Permission.AttemptSubmit,
    Permission.AttemptRestore,
    Permission.AttemptHeartbeatSend,
  ]);

// ───────────────────────── System actor (non-login, non-assignable) ─────────────────────────

const SYSTEM_PERMISSIONS: readonly PermissionKey[] = [
  Permission.SystemAutoSubmit,
  Permission.SystemHeartbeatScan,
  Permission.SystemLifecycleReconcile,
  Permission.SystemIncidentCreate,
];

// ───────────────────────── Preset registry ─────────────────────────

export const ROLE_PRESETS: Record<RoleKey, RolePreset> = {
  [Role.Admin]: {
    key: Role.Admin,
    label: "Admin",
    purpose:
      "Platform-wide configuration & migration-compatibility superset (organization scope).",
    isSystem: true,
    assignable: true,
    loginAllowed: true,
    defaultScope: Scope.Organization,
    permissions: ADMIN_PERMISSIONS,
    sensitivePermissions: [
      Permission.UserRoleAssign,
      Permission.AttemptForceSubmit,
      Permission.AttemptDeviceTakeover,
      Permission.AttemptTimeGrant,
      Permission.AttemptMisconductMark,
      Permission.IncidentResolve,
      Permission.GradingAnswerView,
      Permission.GradingScoreWrite,
      Permission.ScoreExport,
    ],
  },

  [Role.Teacher]: {
    key: Role.Teacher,
    label: "Teacher",
    purpose: "Course/exam authoring & lifecycle manager (course scope).",
    isSystem: true,
    assignable: true,
    loginAllowed: true,
    defaultScope: Scope.Course,
    permissions: TEACHER_PERMISSIONS,
    sensitivePermissions: [
      Permission.ExamPublish,
      Permission.ExamClose,
      Permission.ExamResultPublish,
      Permission.ScoreAllView,
    ],
  },

  [Role.Proctor]: {
    key: Role.Proctor,
    label: "Proctor",
    purpose: "Exam-room runtime authority during a live exam (exam scope).",
    isSystem: true,
    assignable: true,
    loginAllowed: true,
    defaultScope: Scope.Exam,
    permissions: PROCTOR_PERMISSIONS,
    // AttemptForceSubmit + AttemptMisconductMark removed from the Proctor
    // preset in J4-I1B (ADR-015 §13) — the sensitive projection derives from
    // the preset and must not re-introduce them.
    sensitivePermissions: [],
  },

  [Role.Grader]: {
    key: Role.Grader,
    label: "Grader",
    purpose: "Manual scoring of subjective questions (exam/attempt scope).",
    isSystem: true,
    assignable: true,
    loginAllowed: true,
    defaultScope: Scope.Exam,
    permissions: GRADER_PERMISSIONS,
    sensitivePermissions: [
      Permission.GradingDetailView,
      Permission.GradingAnswerView,
      Permission.GradingScoreWrite,
    ],
  },

  [Role.Candidate]: {
    key: Role.Candidate,
    label: "Candidate",
    purpose: "The examinee identity; takes assigned exams (own scope).",
    isSystem: true,
    assignable: true,
    loginAllowed: true,
    defaultScope: Scope.OwnAttempt,
    permissions: CANDIDATE_PERMISSIONS,
    sensitivePermissions: [], // all own-scope, low blast radius
  },

  [Role.Maintainer]: {
    key: Role.Maintainer,
    label: "Maintainer",
    purpose:
      "Application-side system operations owner — operational observation only (system scope).",
    isSystem: true,
    assignable: true,
    loginAllowed: true,
    defaultScope: Scope.System,
    permissions: MAINTAINER_PERMISSIONS,
    // Read-only observation; no side effects, no business mutation.
    sensitivePermissions: [],
  },

  [Role.System]: {
    key: Role.System,
    label: "System",
    purpose:
      "Non-human background work (deadline auto-submit, heartbeat scan, reconcile).",
    isSystem: true,
    assignable: false, // bound to synthetic actor identities at code level
    loginAllowed: false,
    defaultScope: Scope.System,
    permissions: SYSTEM_PERMISSIONS,
    sensitivePermissions: [...SYSTEM_PERMISSIONS], // all sensitive (no human in loop)
  },
};

/** Returns the default permission grants for a role preset. */
export function permissionsForRole(role: RoleKey): readonly PermissionKey[] {
  return ROLE_PRESETS[role]?.permissions ?? [];
}
