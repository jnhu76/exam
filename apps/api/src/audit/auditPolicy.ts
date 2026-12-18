import { z } from "zod";
import { AuditAction, type AuditActionKey } from "@exam/authz";
import {
  IncidentActionType,
  IncidentRelationshipType,
  IncidentSeverity,
  IncidentType,
} from "@exam/domain";
// The delivery error categories are the closed set the outbound webhook
// client emits — one authority, mirrored into the dead-letter audit schema.
import { EXTERNAL_RESULT_ERROR_CATEGORIES } from "../lib/externalResult/externalResultWebhookClient.js";

export type AuditLifecycle = "active" | "reserved" | "deprecated";
export type AuditDurability =
  | "atomic"
  | "synchronous_sensitive_read"
  | "best_effort"
  | "domain_history";
export type AuditObligation =
  | "authority"
  | "credential"
  | "privileged_mutation"
  | "privacy_access"
  | "domain_state"
  | "operational";
export type AuditFrequency = "low" | "medium" | "high" | "burst";
export type AuditPayloadSchema = z.ZodType<Record<string, unknown>>;

export interface AuditActionDefinition {
  lifecycle: AuditLifecycle;
  durability: AuditDurability;
  obligation: AuditObligation;
  frequency: AuditFrequency;
  payloadSchema: AuditPayloadSchema;
}

export const AUDIT_TARGET_TYPE_MAX_LENGTH = 64;
export const AUDIT_TARGET_ID_MAX_LENGTH = 128;
export const AUDIT_REQUEST_ID_MAX_LENGTH = 128;
export const AUDIT_OPERATION_ID_MAX_LENGTH = 128;
export const AUDIT_USER_AGENT_MAX_LENGTH = 512;
export const AUDIT_IP_ADDRESS_MAX_LENGTH = 64;
export const AUDIT_METADATA_MAX_BYTES = 4_096;

const shortText = z.string().max(100);
const identifier = z.string().max(128);
const freeText = z.string().max(1_000);
/**
 * Admission provenance of a credential/session row, derived from
 * `roster_entry_id` at read time (ADR-031 D2.2/SI6) — never stored as a
 * second discriminator column.
 */
const admissionCredentialKindSchema = z.enum([
  "roster",
  "provisional",
  "federated",
]);
const emptyPayload: AuditPayloadSchema = z.object({}).strict();

// Canonical Incident domain values (ADR-014) — single source: @exam/domain
// runtime const objects. Arbitrary strings are rejected at the audit boundary.
const incidentTypeSchema = z.enum(
  Object.values(IncidentType) as [IncidentType, ...IncidentType[]],
);
const incidentSeveritySchema = z.enum(
  Object.values(IncidentSeverity) as [IncidentSeverity, ...IncidentSeverity[]],
);
const incidentActionTypeSchema = z.enum(
  Object.values(IncidentActionType) as [
    IncidentActionType,
    ...IncidentActionType[],
  ],
);
const incidentRelationshipTypeSchema = z.enum(
  Object.values(IncidentRelationshipType) as [
    IncidentRelationshipType,
    ...IncidentRelationshipType[],
  ],
);
// Incident versions are monotonically increasing and start at 1.
const incidentVersion = z.number().int().positive();
const usernamePayload: AuditPayloadSchema = z
  .object({ username: z.string().max(50), source: z.literal("local_script") })
  .strict();
// Operator-provided basis (依据) for a binding event (ADR-030 D2/D5 ledger):
// why the operator authorized the association. Required, non-empty.
const bindingBasis = z.string().min(1).max(1_000);
// Profile provenance of a bind/claim event (ADR-031 D2.5/D13): those rows
// name which identity axis the profile came from, so a Mode C event is
// readable without joining candidate_profiles. Unbind/rebind carry no
// provenance because they only move an existing profile between accounts.
const bindingProfileSource = z.enum([
  "account",
  "roster",
  "provisional",
  "federated",
]);
// Bind/claim event payload: the target account, the basis and the profile's
// provenance. Claim is a bind event after ownership verification (audited
// under its own action). `credentialId` is the consumed-ticket evidence for
// a provisional profile's first account binding (ADR-031 D2.6); it is
// optional because roster bind/claim events have no ticket. The payload is
// strict (D12): no ticket plaintext or digest is representable.
const bindingEventPayload: AuditPayloadSchema = z
  .object({
    candidateProfileId: identifier,
    userId: identifier,
    basis: bindingBasis,
    source: bindingProfileSource,
    credentialId: identifier.optional(),
  })
  .strict();
const changedFieldsPayload: AuditPayloadSchema = z
  .object({ changedFields: z.array(shortText).max(32) })
  .strict();
const stateTransitionPayload: AuditPayloadSchema = z
  .object({
    reason: z.string().max(500).optional(),
    fromStatus: shortText,
    toStatus: shortText,
    activeAttemptCount: z.number().int().nonnegative().optional(),
  })
  .strict();
const roleChangePayload: AuditPayloadSchema = z
  .object({
    oldRole: shortText.optional(),
    newRole: shortText.optional(),
    role: shortText.optional(),
    isPrimary: z.boolean().optional(),
    assignmentAdded: z.boolean().optional(),
    assignmentActivated: z.boolean().optional(),
    assignmentDeactivated: z.boolean().optional(),
    oldPrimaryRole: shortText.optional(),
    resultingPrimaryRole: shortText.nullable().optional(),
    assignmentId: identifier.optional(),
    removed: z.boolean().optional(),
    affectedUserId: identifier.optional(),
  })
  .strict();

function definition<
  Lifecycle extends AuditLifecycle,
  Durability extends AuditDurability,
  Obligation extends AuditObligation,
  Frequency extends AuditFrequency,
>(
  lifecycle: Lifecycle,
  durability: Durability,
  obligation: Obligation,
  frequency: Frequency,
  payloadSchema: AuditPayloadSchema = emptyPayload,
): {
  lifecycle: Lifecycle;
  durability: Durability;
  obligation: Obligation;
  frequency: Frequency;
  payloadSchema: AuditPayloadSchema;
} {
  return { lifecycle, durability, obligation, frequency, payloadSchema };
}

export const AUDIT_ACTION_DEFINITIONS = {
  [AuditAction.AdminBootstrap]: definition(
    "active",
    "atomic",
    "authority",
    "low",
    z
      .object({
        username: z.string().max(50),
        name: z.string().max(100),
        // The bootstrap adapter that invoked the canonical mutation: the
        // operator CLI (local_script) or the HTTP Launchpad first-install
        // adapter (launchpad).
        source: z.enum(["local_script", "launchpad"]),
      })
      .strict(),
  ),
  [AuditAction.AdminPasswordResetLocal]: definition(
    "active",
    "atomic",
    "credential",
    "low",
    usernamePayload,
  ),
  [AuditAction.LoginSuccess]: definition(
    "active",
    "best_effort",
    "credential",
    "medium",
  ),
  [AuditAction.LoginFailure]: definition(
    "active",
    "best_effort",
    "credential",
    "burst",
    z
      .object({
        reason: z.enum([
          "unknown_user",
          "invalid_password",
          "invalid_credentials",
          "disabled_user",
          "no_active_assignments",
          "non_login_role",
        ]),
        role: shortText.optional(),
      })
      .strict(),
  ),
  [AuditAction.Logout]: definition(
    "active",
    "best_effort",
    "operational",
    "medium",
    // #325: revoked=true records that a durable epoch advance happened;
    // false covers stale-token logout where the CAS matched nothing (no
    // revocation occurred). No epoch values, tokens, or secrets are logged.
    z
      .object({
        revoked: z.boolean(),
      })
      .strict(),
  ),
  [AuditAction.AuthProfileUpdate]: definition(
    "active",
    "best_effort",
    "domain_state",
    "low",
    changedFieldsPayload,
  ),
  [AuditAction.AuthPasswordUpdate]: definition(
    "active",
    "atomic",
    "credential",
    "low",
  ),
  // #297 email password reset. Issuing a reset capability is an
  // authority-grade credential fact: recorded ATOMICALLY in the same
  // transaction as the token + outbox row. Rejected/burst request
  // observations (unknown user, no email, disabled, cooldown) are
  // diagnostic only and stay best-effort under the separate _rejected
  // action. The actor on both is the anonymous HTTP requester — never the
  // target account. No token, no email body.
  [AuditAction.AuthPasswordResetRequested]: definition(
    "active",
    "atomic",
    "credential",
    "low",
    z.object({ outcome: z.literal("issued") }).strict(),
  ),
  [AuditAction.AuthPasswordResetRequestRejected]: definition(
    "active",
    "best_effort",
    "credential",
    "burst",
    z
      .object({
        outcome: z.enum([
          "unknown_user",
          "no_email",
          "disabled_user",
          "cooldown",
        ]),
      })
      .strict(),
  ),
  [AuditAction.AuthPasswordReset]: definition(
    "active",
    "atomic",
    "credential",
    "low",
  ),
  [AuditAction.AttemptStart]: definition(
    "deprecated",
    "domain_history",
    "domain_state",
    "burst",
  ),
  [AuditAction.AttemptSaveAnswer]: definition(
    "deprecated",
    "domain_history",
    "domain_state",
    "high",
  ),
  [AuditAction.AttemptSubmit]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "burst",
  ),
  [AuditAction.AttemptRestore]: definition(
    "deprecated",
    "domain_history",
    "domain_state",
    "burst",
  ),
  [AuditAction.AttemptForceSubmit]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    // Metadata carries the operationId the receipt was committed under, so the
    // audit row links to the operation identity. `reason` is part of the
    // operation-aware contract and is always canonical-trimmed.
    z
      .object({
        operationId: z.string().uuid(),
        reason: z.string().trim().min(1).max(500),
      })
      .strict(),
  ),
  // ADR-030 D8 (#645): authorized device takeover. The audit actor is the
  // scoped Admin; the payload pins the candidate, the operator's authorization
  // basis, the generation transition, and the handoff identity. Tokens and
  // digests are unrepresentable by construction.
  [AuditAction.AttemptLeaseTakeover]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    z
      .object({
        operationId: z.string().uuid(),
        candidateId: identifier,
        basis: z.string().trim().min(1).max(1_000),
        previousGeneration: z.number().int().nonnegative(),
        generation: z.number().int().nonnegative(),
        takeoverRequestId: z.string().uuid(),
        handoffId: z.string().uuid(),
      })
      .strict(),
  ),
  [AuditAction.AttemptLeaseRevoke]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    z
      .object({
        operationId: z.string().uuid(),
        candidateId: identifier,
        basis: z.string().trim().min(1).max(1_000),
        previousGeneration: z.number().int().nonnegative(),
        generation: z.number().int().nonnegative(),
      })
      .strict(),
  ),
  // Retained verbatim for audit-vocabulary compatibility (ADR: NO rename); no
  // production emitter remains.
  [AuditAction.AttemptExtendTime]: definition(
    "deprecated",
    "atomic",
    "privileged_mutation",
    "low",
    z.object({ additionalMinutes: z.number().int().positive() }).strict(),
  ),
  [AuditAction.AttemptTimeGrant]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    z
      .object({
        // The attempt.timeGrant audit is written ONLY on outcome `granted`,
        // for which a non-null adjustment ledger row always exists. A nullable
        // adjustmentId admitted the impossible "granted audit, no adjustment"
        // combination; making it a required UUID encodes the invariant.
        adjustmentId: z.string().uuid(),
        operationId: z.string().uuid(),
        addedSeconds: z.number().int().positive(),
        reasonCode: z.string().max(100),
        interruptionId: z.string().uuid().nullable().optional(),
      })
      .strict(),
  ),
  [AuditAction.AttemptMisconductFlagged]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    // Metadata carries the operationId the receipt was committed under, so the
    // audit row links to the operation identity. `severity` + `notes` are the
    // canonical misconduct payload (notes trimmed 1..1000 by the canonicalizer);
    // both are required and written in the same transaction as the receipt.
    z
      .object({
        operationId: z.string().uuid(),
        severity: z.enum(["warning", "serious"]),
        notes: z.string().trim().min(1).max(1000),
      })
      .strict(),
  ),
  [AuditAction.AttemptExported]: definition(
    "active",
    "synchronous_sensitive_read",
    "privacy_access",
    "low",
    z.object({ format: z.string().max(16) }).strict(),
  ),
  [AuditAction.AttemptAutoSubmit]: definition(
    "deprecated",
    "domain_history",
    "domain_state",
    "burst",
  ),
  [AuditAction.AttemptDisrupted]: definition(
    "deprecated",
    "domain_history",
    "domain_state",
    "burst",
  ),
  [AuditAction.BrandingUpdate]: definition(
    "active",
    "best_effort",
    "domain_state",
    "low",
    changedFieldsPayload,
  ),
  // ADR-017 D7: the email test side effect is audited under its own action with
  // a masked recipient (never the verbatim address).
  [AuditAction.SystemEmailTest]: definition(
    "active",
    "best_effort",
    "operational",
    "low",
    z
      .object({
        recipientMasked: shortText,
      })
      .strict(),
  ),
  // Retired with the backup-evidence subsystem removal: PUT /system/ops-policy
  // and its only emitter are gone. The action stays declared + deprecated so
  // historical audit rows keep rendering; the emitter inventory test asserts
  // no production writer is reintroduced.
  [AuditAction.OpsPolicyUpdated]: definition(
    "deprecated",
    "atomic",
    "domain_state",
    "low",
    z
      .object({
        desiredRpoSeconds: z.number().int(),
        desiredRtoSeconds: z.number().int().nullable(),
        desiredRetentionDays: z.number().int(),
        desiredDrillCadenceDays: z.number().int(),
        reason: shortText,
      })
      .strict(),
  ),
  [AuditAction.CandidateCreate]: definition(
    "active",
    "atomic",
    "authority",
    "medium",
  ),
  [AuditAction.CandidateUpdate]: definition(
    "active",
    "best_effort",
    "domain_state",
    "medium",
    changedFieldsPayload,
  ),
  [AuditAction.CandidateImport]: definition(
    "active",
    "best_effort",
    "domain_state",
    "burst",
    z
      .object({
        total: z.number().int().nonnegative(),
        created: z.number().int().nonnegative(),
        updated: z.number().int().nonnegative(),
        errors: z.number().int().nonnegative(),
      })
      .strict(),
  ),
  [AuditAction.CandidatePasswordReset]: definition(
    "active",
    "atomic",
    "credential",
    "low",
  ),
  [AuditAction.CandidateFieldCreate]: definition(
    "active",
    "best_effort",
    "domain_state",
    "low",
  ),
  [AuditAction.CandidateFieldUpdate]: definition(
    "active",
    "best_effort",
    "domain_state",
    "low",
    changedFieldsPayload,
  ),
  [AuditAction.CandidateFieldDelete]: definition(
    "active",
    "best_effort",
    "domain_state",
    "low",
  ),
  [AuditAction.CourseCreate]: definition(
    "active",
    "best_effort",
    "domain_state",
    "low",
  ),
  [AuditAction.CourseUpdate]: definition(
    "active",
    "best_effort",
    "domain_state",
    "low",
    changedFieldsPayload,
  ),
  [AuditAction.CourseDelete]: definition(
    "active",
    "best_effort",
    "domain_state",
    "low",
  ),
  [AuditAction.EnrollmentAdd]: definition(
    "active",
    "atomic",
    "authority",
    "medium",
    // notificationSkipped (ADR-030 D6): the enrolled profile has no bound
    // user account, so the account-addressed Inbox/Email legs were skipped.
    z
      .object({
        examId: identifier,
        candidateId: identifier,
        notificationSkipped: z.literal("unbound_candidate").optional(),
      })
      .strict(),
  ),
  [AuditAction.EnrollmentRemove]: definition(
    "active",
    "atomic",
    "authority",
    "medium",
    z.object({ examId: identifier, candidateId: identifier }).strict(),
  ),
  [AuditAction.ExamCreate]: definition(
    "active",
    "best_effort",
    "domain_state",
    "low",
    // Optional provenance only: the Exam row already contains the applied
    // concrete values, so sourceProfileId/sourceProfileName are never resolved at
    // runtime and are NOT runtime authority.
    z
      .object({
        sourceProfileId: identifier.optional(),
        sourceProfileName: z.string().max(100).optional(),
      })
      .strict(),
  ),
  [AuditAction.ExamUpdate]: definition(
    "active",
    "best_effort",
    "domain_state",
    "medium",
    changedFieldsPayload,
  ),
  [AuditAction.ExamPublishedScheduleUpdated]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    changedFieldsPayload,
  ),
  [AuditAction.ExamPublish]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
  ),
  [AuditAction.ExamUnpublish]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    stateTransitionPayload,
  ),
  [AuditAction.ExamClose]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    stateTransitionPayload,
  ),
  [AuditAction.ExamCancel]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    stateTransitionPayload,
  ),
  [AuditAction.ExamArchive]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    stateTransitionPayload,
  ),
  [AuditAction.ExamDelete]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
  ),
  [AuditAction.ExamExtend]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    z
      .object({
        extendMinutes: z.number().int().positive(),
        oldCloseAt: z.string().datetime(),
        newCloseAt: z.string().datetime(),
        reason: z.string().max(500).optional(),
      })
      .strict(),
  ),
  [AuditAction.ExamPublishResults]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    // skippedUnboundCandidateCount (ADR-030 D6): how many result-visible
    // candidates had no bound account and therefore received no Inbox row.
    // The count stays bounded inside the audit metadata size cap.
    z
      .object({
        resultsPublishedAt: z.string().datetime(),
        skippedUnboundCandidateCount: z.number().int().nonnegative().optional(),
      })
      .strict(),
  ),
  [AuditAction.ExamOpen]: definition(
    "deprecated",
    "domain_history",
    "domain_state",
    "burst",
  ),
  [AuditAction.ExamClosed]: definition(
    "deprecated",
    "domain_history",
    "domain_state",
    "burst",
  ),
  // Exam policy profiles — ordinary authoring data (editable templates, NOT
  // execution authority). Best-effort durability mirrors course/question
  // authoring mutations; profiles carry no secrets.
  [AuditAction.ExamProfileCreate]: definition(
    "active",
    "best_effort",
    "domain_state",
    "low",
  ),
  [AuditAction.ExamProfileUpdate]: definition(
    "active",
    "best_effort",
    "domain_state",
    "low",
    changedFieldsPayload,
  ),
  [AuditAction.ExamProfileDelete]: definition(
    "active",
    "best_effort",
    "domain_state",
    "low",
  ),
  [AuditAction.QuestionCreate]: definition(
    "active",
    "best_effort",
    "domain_state",
    "medium",
  ),
  [AuditAction.QuestionUpdate]: definition(
    "active",
    "best_effort",
    "domain_state",
    "medium",
    changedFieldsPayload,
  ),
  [AuditAction.QuestionDelete]: definition(
    "active",
    "best_effort",
    "domain_state",
    "medium",
  ),
  [AuditAction.QuestionImport]: definition(
    "active",
    "best_effort",
    "domain_state",
    "burst",
    z
      .object({
        total: z.number().int().nonnegative(),
        valid: z.number().int().nonnegative(),
        errors: z.number().int().nonnegative(),
      })
      .strict(),
  ),
  [AuditAction.UserCreate]: definition("active", "atomic", "authority", "low"),
  [AuditAction.UserUpdate]: definition(
    "deprecated",
    "best_effort",
    "domain_state",
    "low",
  ),
  [AuditAction.UserProfileUpdated]: definition(
    "active",
    "best_effort",
    "domain_state",
    "low",
    changedFieldsPayload,
  ),
  [AuditAction.UserDisabled]: definition(
    "active",
    "atomic",
    "authority",
    "low",
  ),
  [AuditAction.UserReactivated]: definition(
    "active",
    "atomic",
    "authority",
    "low",
  ),
  [AuditAction.UserDelete]: definition("active", "atomic", "authority", "low"),
  // Staff invitation lifecycle. Payloads carry the invitation id, the
  // invited email, and the role — never the raw token (only its hash exists
  // server-side, and that is not part of any audit payload either).
  [AuditAction.UserInvited]: definition(
    "active",
    "atomic",
    "authority",
    "low",
    z
      .object({
        invitationId: shortText,
        email: shortText,
        role: shortText,
      })
      .strict(),
  ),
  [AuditAction.UserInvitationRevoked]: definition(
    "active",
    "atomic",
    "authority",
    "low",
    z
      .object({
        invitationId: shortText,
        email: shortText,
        role: shortText,
      })
      .strict(),
  ),
  [AuditAction.UserInvitationAccepted]: definition(
    "active",
    "atomic",
    "authority",
    "low",
    z
      .object({
        invitationId: shortText,
        email: shortText,
        role: shortText,
        userId: shortText,
      })
      .strict(),
  ),
  [AuditAction.ExportScores]: definition(
    "active",
    "synchronous_sensitive_read",
    "privacy_access",
    "low",
    z
      .object({
        format: z.literal("csv"),
        rowCount: z.number().int().nonnegative(),
      })
      .strict(),
  ),
  // Audit-log CSV export is a sensitive-read projection — audited under
  // its own action at synchronous_sensitive_read durability (the same contract
  // as export_scores). Target is the organization (the export is org-wide);
  // the payload records format + row count only, never the exported rows.
  [AuditAction.AuditLogExported]: definition(
    "active",
    "synchronous_sensitive_read",
    "privacy_access",
    "low",
    z
      .object({
        format: z.literal("csv"),
        rowCount: z.number().int().nonnegative(),
      })
      .strict(),
  ),
  [AuditAction.GradingScoreEntered]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "medium",
    z
      .object({
        questionId: identifier,
        score: z.number().nonnegative(),
        maxScore: z.number().nonnegative(),
        previousScore: z.number().nullable(),
        graderId: identifier,
      })
      .strict(),
  ),
  [AuditAction.GradingFinalized]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    z
      .object({
        gradingStatus: z.literal("fully_graded"),
        graderId: identifier,
      })
      .strict(),
  ),
  [AuditAction.GradingDetailViewed]: definition(
    "active",
    "synchronous_sensitive_read",
    "privacy_access",
    "medium",
    z.object({ examId: identifier, candidateId: identifier }).strict(),
  ),
  [AuditAction.UserRoleChanged]: definition(
    "active",
    "atomic",
    "authority",
    "low",
    roleChangePayload,
  ),
  [AuditAction.EmailOutboxCreated]: definition(
    "reserved",
    "best_effort",
    "operational",
    "medium",
  ),
  [AuditAction.EmailSendFailed]: definition(
    "reserved",
    "best_effort",
    "operational",
    "medium",
  ),
  [AuditAction.EmailSendRetried]: definition(
    "reserved",
    "best_effort",
    "operational",
    "medium",
  ),
  [AuditAction.ProctorIncidentMarked]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    z
      .object({
        incidentType: z.string().max(50),
        examId: identifier,
        candidateId: identifier,
        attemptId: identifier,
        reasonCode: z.string().max(100).nullable(),
        note: z.string().max(500).nullable(),
      })
      .strict(),
  ),

  // ── Incident audit actions (ADR-014) ──
  [AuditAction.IncidentCreated]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    z
      .object({
        incidentId: identifier,
        examId: identifier,
        attemptId: identifier.optional(),
        type: incidentTypeSchema,
        version: incidentVersion,
      })
      .strict(),
  ),
  [AuditAction.IncidentInvestigated]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    z
      .object({
        incidentId: identifier,
        version: incidentVersion,
        reasonCode: z.string().max(100).nullable(),
      })
      .strict(),
  ),
  [AuditAction.IncidentNoteAdded]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    z
      .object({
        incidentId: identifier,
        noteId: identifier,
        version: incidentVersion,
      })
      .strict(),
  ),
  [AuditAction.IncidentSeverityChanged]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    z
      .object({
        incidentId: identifier,
        beforeSeverity: incidentSeveritySchema,
        afterSeverity: incidentSeveritySchema,
        version: incidentVersion,
        reasonCode: z.string().max(100).nullable(),
      })
      .strict(),
  ),
  [AuditAction.IncidentResolved]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    z
      .object({
        incidentId: identifier,
        version: incidentVersion,
        reasonCode: z.string().max(100).nullable(),
      })
      .strict(),
  ),
  [AuditAction.IncidentDismissed]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    z
      .object({
        incidentId: identifier,
        version: incidentVersion,
        reasonCode: z.string().max(100).nullable(),
      })
      .strict(),
  ),
  [AuditAction.IncidentActionLinked]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    z
      .object({
        incidentId: identifier,
        actionType: incidentActionTypeSchema,
        actionId: identifier,
        attemptId: identifier,
        version: incidentVersion,
      })
      .strict(),
  ),
  [AuditAction.IncidentAttemptLinked]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    z
      .object({
        incidentId: identifier,
        attemptId: identifier,
        relationshipType: incidentRelationshipTypeSchema,
        version: incidentVersion,
      })
      .strict(),
  ),
  [AuditAction.IncidentInterruptionLinked]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    z
      .object({
        incidentId: identifier,
        interruptionId: identifier,
        attemptId: identifier,
        version: incidentVersion,
      })
      .strict(),
  ),

  // ── Proctor-to-Exam assignment audit actions (ADR-015 §14) ──
  // Atomic compliance facts written ONLY when the assignment state change
  // actually applies (outcome=applied). Metadata is bounded and carries
  // identifiers only — never candidate answers or candidate PII.
  [AuditAction.ExamProctorAssigned]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    z
      .object({
        organizationId: identifier,
        examId: identifier,
        proctorUserId: identifier,
        assignmentId: identifier,
        actorId: identifier,
        operationId: identifier,
        assignedAt: z.string().datetime(),
        reasonCode: z.string().max(100).nullable(),
      })
      .strict(),
  ),
  [AuditAction.ExamProctorRevoked]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    z
      .object({
        organizationId: identifier,
        examId: identifier,
        proctorUserId: identifier,
        assignmentId: identifier,
        actorId: identifier,
        operationId: identifier,
        revokedAt: z.string().datetime(),
        reasonCode: z.string().max(100).nullable(),
      })
      .strict(),
  ),

  // ── Teacher-to-Course assignment audit actions ──
  // Atomic compliance facts written ONLY when the assignment state change
  // actually applies (outcome=applied). Deliberately NO operationId — teacher
  // course assignment is a Admin config surface without the live-exam race
  // that motivates ADR-015 receipt/recovery machinery (assign-already-active
  // resolves to no_change; revoke-without-active resolves to 404).
  // Identifiers only — never candidate answers or candidate PII.
  [AuditAction.CourseTeacherAssigned]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    z
      .object({
        organizationId: identifier,
        courseId: identifier,
        teacherUserId: identifier,
        assignmentId: identifier,
        actorId: identifier,
        assignedAt: z.string().datetime(),
      })
      .strict(),
  ),
  [AuditAction.CourseTeacherRevoked]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    z
      .object({
        organizationId: identifier,
        courseId: identifier,
        teacherUserId: identifier,
        assignmentId: identifier,
        actorId: identifier,
        revokedAt: z.string().datetime(),
      })
      .strict(),
  ),

  // ── Grader-to-Exam assignments ──
  // Atomic compliance facts written ONLY when the assignment state change
  // actually applies (outcome=applied). Deliberately NO operationId — grader
  // exam assignment is an Admin config surface without the live-exam race
  // (assign-already-active → no_change; revoke-without-active → 404).
  // Identifiers only — never candidate answers or candidate PII.
  [AuditAction.ExamGraderAssigned]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    z
      .object({
        organizationId: identifier,
        examId: identifier,
        graderUserId: identifier,
        assignmentId: identifier,
        actorId: identifier,
        assignedAt: z.string().datetime(),
      })
      .strict(),
  ),
  [AuditAction.ExamGraderRevoked]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    z
      .object({
        organizationId: identifier,
        examId: identifier,
        graderUserId: identifier,
        assignmentId: identifier,
        actorId: identifier,
        revokedAt: z.string().datetime(),
      })
      .strict(),
  ),

  // ── Roster admission & candidate binding (ADR-030 D3/D4, #645) ──
  //
  // All roster-admission and binding commands are in-transaction authority /
  // credential / privileged-mutation facts: the audit row commits with the
  // command (atomic) or the command rolls back with it. Payloads NEVER
  // carry a token or its digest (credential plaintext exists only in its
  // one-time delivery channel).
  //
  // The binding event ledger (ADR-030 D2/D5): every event carries the
  // operator-provided basis (依据) and the before/after user pointers, so
  // the ledger alone explains who authorized what and which account gained
  // or lost view access. C1 ruling: after a rebind the new account follows
  // the EXISTING score-visibility rules (no per-access re-review); Q5.1:
  // unbind removes the original account's view access via the live
  // candidate_profiles.user_id the own-scope chain already reads.
  // Roster lifecycle: the admission EVIDENCE is the roster row itself (the
  // Q10-a frozen snapshot lives on exam_roster_entries); the audit row is
  // the command record. Domain-state durability therefore follows the
  // Course* precedent (best_effort) instead of the credential family.
  [AuditAction.AdmissionRosterRegister]: definition(
    "active",
    "best_effort",
    "domain_state",
    "low",
    z
      .object({
        examId: identifier,
        rosterEntryId: identifier,
        registrationKey: shortText,
      })
      .strict(),
  ),
  [AuditAction.AdmissionRosterUpdate]: definition(
    "active",
    "best_effort",
    "domain_state",
    "low",
    z
      .object({
        examId: identifier,
        rosterEntryId: identifier,
        previousRegistrationKey: shortText,
        registrationKey: shortText,
      })
      .strict(),
  ),
  [AuditAction.AdmissionRosterRevoke]: definition(
    "active",
    "best_effort",
    "domain_state",
    "low",
    z.object({ examId: identifier, rosterEntryId: identifier }).strict(),
  ),
  [AuditAction.AdmissionCredentialIssue]: definition(
    "active",
    "atomic",
    "credential",
    "low",
    z
      .object({
        examId: identifier,
        /** Null for a provisional (unrostered) ticket (ADR-031 D2.3). */
        rosterEntryId: identifier.nullable(),
        credentialId: identifier,
        operationId: identifier,
        newlyIssued: z.boolean(),
        credentialKind: admissionCredentialKindSchema,
      })
      .strict(),
  ),
  [AuditAction.AdmissionCredentialRevoke]: definition(
    "active",
    "atomic",
    "credential",
    "low",
    z
      .object({
        examId: identifier,
        /** Null for a provisional (unrostered) ticket (ADR-031 D2.2). */
        rosterEntryId: identifier.nullable(),
        credentialId: identifier,
        credentialKind: admissionCredentialKindSchema,
      })
      .strict(),
  ),
  [AuditAction.AdmissionCredentialRedeem]: definition(
    // ADR-030 D3/D4 / ADR-031 D2.4 (#645): redemption consumes the
    // credential, creates the profile and mints the admission session in ONE
    // transaction. The payload pins the consumed credential, the exam and
    // the created session — tokens and digests are unrepresentable. Both
    // provenance arms name their row kind; a provisional ticket has no
    // roster locator.
    "active",
    "atomic",
    "credential",
    "low",
    z
      .object({
        credentialId: identifier,
        rosterEntryId: identifier.nullable(),
        examId: identifier,
        sessionId: identifier,
        credentialKind: admissionCredentialKindSchema,
      })
      .strict(),
  ),
  [AuditAction.AdmissionSessionRevoke]: definition(
    // ADR-030 D3 "主动撤销" (#645 W6-b): the S2 effect — terminating the
    // candidate's unconsumed admission membership — rides the SAME command's
    // audit row (one transaction, B1 command-level closure).
    // `terminatedAdmissionId` is non-null iff an admission row was put into
    // the cancel terminal state (null for S1 no-row and S3 already-consumed).
    "active",
    "atomic",
    "credential",
    "low",
    z
      .object({
        examId: identifier,
        sessionId: identifier,
        terminatedAdmissionId: identifier.nullable(),
        credentialKind: admissionCredentialKindSchema,
      })
      .strict(),
  ),
  [AuditAction.AdmissionSessionReissue]: definition(
    // ADR-030 D3 (#645): staff approval of a recovery request. The approval
    // row records the old session and the request id (the pending-delivery
    // pointer); the claim row adds the delivered new session id. No token or
    // digest is representable on this surface.
    "active",
    "atomic",
    "credential",
    "low",
    z
      .object({
        examId: identifier,
        // `requestId` is RESERVED by the audit writer for the HTTP request
        // correlation; the operator-facing recovery request id uses its own
        // field so it is not overwritten.
        recoveryRequestId: identifier,
        candidateProfileId: identifier,
        previousSessionId: identifier,
        // The shared approval/claim action always names the row kind; the
        // approval half additionally records the operator's stated basis.
        credentialKind: admissionCredentialKindSchema,
        verificationBasis: z.string().min(1).optional(),
        newSessionId: identifier.optional(),
      })
      .strict(),
  ),
  [AuditAction.CandidateBindingBind]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    bindingEventPayload,
  ),
  [AuditAction.CandidateBindingClaim]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    bindingEventPayload,
  ),
  [AuditAction.CandidateBindingUnbind]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    // Q5.1 (approved capability): the payload pins the REMOVED account
    // (previousUserId) — the ledger fact that ends the original account's
    // view access.
    z
      .object({
        candidateProfileId: identifier,
        previousUserId: identifier,
        basis: bindingBasis,
      })
      .strict(),
  ),
  [AuditAction.CandidateBindingRebind]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    // Privileged correction (BOUND(A) → BOUND(B)): the reviewer must be a
    // DIFFERENT staff member from the operator (enforced at the command
    // boundary; the audit row records both identities).
    z
      .object({
        candidateProfileId: identifier,
        previousUserId: identifier,
        userId: identifier,
        reviewerId: identifier,
        basis: bindingBasis,
      })
      .strict(),
  ),

  // ── Federated admission & external integrations (ADR-031 D12, #645 PR-4) ──
  // Every Mode D action below is a same-transaction actor (D3.2 :911,
  // D3.3, D6 :1233-1236, D7 :1305-1326, D7.1), so D12 :1921-1922 pins all
  // of them atomic. Payloads never carry key material, API keys, tokens or
  // digests (D12 :1943-1951 redlines — strict schemas make them
  // unrepresentable). The PR-5 delivery rows register with their emitters:
  // dead/cancel with the loop (C5.7), pull-key rotation/requeue with the
  // integrationAdmin commands (C5.8), and integration.result.pull with the
  // Pull route (C5.9) — the read and its audit share one transaction.
  //
  // LIFECYCLE: "reserved" until the slice's production emitter lands —
  // the launch route (C4.4), the issuer/exam-binding/identity-binding/
  // provision commands (C4.5), the issuer lifecycle commands
  // disable/enable/key_rotate (C4.6) and the federated recovery handoff
  // pair propose/confirm (D7.1) are active. This matches the
  // auditArchitecture guard that grounds `active` in the recursive
  // production emitter inventory (an active action with no emitter would
  // claim durability semantics no code path can produce; EmailOutbox* is
  // the standing reserved precedent). The durability contract is NOT
  // deferred with it.
  [AuditAction.IntegrationIssuerCreate]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    // The audit target row already names the issuer; the payload pins the
    // issuer anchor without key material (D12 :1926).
    z.object({ issuerId: identifier }).strict(),
  ),
  [AuditAction.IntegrationIssuerUpdate]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    // D3.2 :887/:889 route JIT grant/revoke audits through issuer.update:
    // the before/after values are present exactly when JIT changed.
    z
      .object({
        issuerId: identifier,
        previousAllowJit: z.boolean().optional(),
        allowJit: z.boolean().optional(),
      })
      .strict(),
  ),
  [AuditAction.IntegrationIssuerEnable]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    z.object({ issuerId: identifier }).strict(),
  ),
  [AuditAction.IntegrationIssuerDisable]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    // D3.3: disable revokes the issuer's sessions in the same transaction;
    // D12 :1926 requires the recorded disabled fingerprint and the revoked
    // session count (null fingerprint = none was recorded). Never a key.
    z
      .object({
        issuerId: identifier,
        disabledKeyFingerprint: identifier.nullable(),
        revokedSessionCount: z.number().int().nonnegative(),
      })
      .strict(),
  ),
  [AuditAction.IntegrationIssuerKeyRotate]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    // D12 :1927: before/after key fingerprints plus the overlap window —
    // fingerprints are the audit-visible identity of a key; the key itself
    // (public or private) is unrepresentable. Nulls when there was no
    // previous key / no overlap window.
    z
      .object({
        issuerId: identifier,
        previousKeyFingerprint: identifier.nullable(),
        keyFingerprint: identifier,
        overlapSeconds: z.number().int().nonnegative().nullable(),
      })
      .strict(),
  ),
  [AuditAction.IntegrationCandidateProvision]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    // D12 :1929: source='federated', user_id NULL — the strict schema has
    // no userId and no fields slot, so candidate_profiles.fields cannot
    // leak into audit.
    z
      .object({
        candidateProfileId: identifier,
        source: z.literal("federated"),
      })
      .strict(),
  ),
  [AuditAction.IntegrationExamBindingCreate]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    z
      .object({
        issuerId: identifier,
        examId: identifier,
        examBindingId: identifier,
        allowJitEnrollment: z.boolean(),
      })
      .strict(),
  ),
  [AuditAction.IntegrationExamBindingUpdate]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    // D12 :1930: the JIT enrollment flag before/after values are the E1
    // second-authorization audit fact.
    z
      .object({
        issuerId: identifier,
        examId: identifier,
        examBindingId: identifier,
        previousAllowJitEnrollment: z.boolean(),
        allowJitEnrollment: z.boolean(),
      })
      .strict(),
  ),
  [AuditAction.IntegrationExamBindingRevoke]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    z
      .object({
        issuerId: identifier,
        examId: identifier,
        examBindingId: identifier,
      })
      .strict(),
  ),
  [AuditAction.IntegrationIdentityBindingBind]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    // D12 :1931: the stated basis and the profile pointer the binding now
    // carries (bind's before state is always "no binding").
    z
      .object({
        issuerId: identifier,
        identityBindingId: identifier,
        candidateProfileId: identifier,
        basis: bindingBasis,
      })
      .strict(),
  ),
  [AuditAction.IntegrationIdentityBindingUnbind]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    // Q5.1 unbind precedent: the payload pins the REMOVED pointer.
    z
      .object({
        issuerId: identifier,
        identityBindingId: identifier,
        candidateProfileId: identifier,
        basis: bindingBasis,
      })
      .strict(),
  ),
  [AuditAction.IntegrationIdentityBindingRebindRequest]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    // D12 :1932: the request row names the request line id, requested_by
    // and both profile pointers; no reviewer exists yet at request time.
    z
      .object({
        requestId: identifier,
        requestedBy: identifier,
        fromCandidateProfileId: identifier,
        toCandidateProfileId: identifier,
      })
      .strict(),
  ),
  [AuditAction.IntegrationIdentityBindingRebindCancel]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    z
      .object({
        requestId: identifier,
        requestedBy: identifier,
        fromCandidateProfileId: identifier,
        toCandidateProfileId: identifier,
      })
      .strict(),
  ),
  [AuditAction.IntegrationIdentityBindingRebindApprove]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    // D3.2 :901-903: the reviewer is resolved from the request context and
    // must differ from the requester; D12 :1911-1912 keeps "who requested,
    // who reviewed" independently reconstructible — CandidateBindingRebind
    // precedent shape (:1304-1321). D12 :1932: when the `to` profile is
    // provisional, the ticket-verification evidence rides the same slot as
    // bindingEventPayload (credentialId, optional — account/roster targets
    // have no ticket).
    z
      .object({
        requestId: identifier,
        requestedBy: identifier,
        reviewerId: identifier,
        fromCandidateProfileId: identifier,
        toCandidateProfileId: identifier,
        credentialId: identifier.optional(),
      })
      .strict(),
  ),
  [AuditAction.IntegrationIdentityBindingRebind]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    // The actual rewrite inside the review transaction records the same
    // both-parties shape as its approval, including the optional
    // ticket-verification credentialId for a provisional `to` profile
    // (D12 :1932 / D2.6).
    z
      .object({
        requestId: identifier,
        requestedBy: identifier,
        reviewerId: identifier,
        fromCandidateProfileId: identifier,
        toCandidateProfileId: identifier,
        credentialId: identifier.optional(),
      })
      .strict(),
  ),
  [AuditAction.IntegrationLaunchRedeem]: definition(
    "active",
    "atomic",
    "credential",
    "low",
    // D12 :1933: the redemption row names issuer/exam/session anchors and
    // whether an old session was superseded — the actor is the candidate
    // self; the grant itself is unrepresentable (D12 redlines).
    z
      .object({
        issuerId: identifier,
        examId: identifier,
        sessionId: identifier,
        supersededSessionId: identifier.nullable(),
      })
      .strict(),
  ),
  [AuditAction.IntegrationJitProvision]: definition(
    "active",
    "atomic",
    "credential",
    "low",
    // D6 :1233-1236: metadata carries issuerId, launchGrantId, bindingId,
    // examId and WHICH objects the transaction created; the actor is the
    // issuer synthetic subject (D12 :1902-1906). Audit failure rolls the
    // whole launch back.
    z
      .object({
        issuerId: identifier,
        launchGrantId: identifier,
        bindingId: identifier,
        examId: identifier,
        createdProfile: z.boolean(),
        createdBinding: z.boolean(),
        createdEnrollment: z.boolean(),
      })
      .strict(),
  ),
  [AuditAction.AdmissionSessionRecoverPropose]: definition(
    "active",
    "atomic",
    "credential",
    "low",
    // D12 :1937: the handoff proposal records the request line id,
    // requested_by and the operator's stated basis (D7.1).
    z
      .object({
        examId: identifier,
        recoveryRequestId: identifier,
        requestedBy: identifier,
        verificationBasis: z.string().min(1).optional(),
      })
      .strict(),
  ),
  [AuditAction.AdmissionSessionRecoverApprove]: definition(
    "active",
    "atomic",
    "credential",
    "low",
    // The reviewer-side approval records the same anchors; the reviewer is
    // the row's actor (resolved from context, never a request field).
    z
      .object({
        examId: identifier,
        recoveryRequestId: identifier,
        requestedBy: identifier,
        verificationBasis: z.string().min(1).optional(),
      })
      .strict(),
  ),

  // ── External result delivery dispositions (ADR-031 D12 :1951-1953, #645
  // PR-5) ── Dead and cancel are emitted by the delivery loop with the
  // system:external-result-delivery synthetic actor, composed atomically
  // with the fenced terminal/cancelled transition in the caller's
  // transaction. The rotation and requeue rows below are the OPERATOR
  // commands on the integrationAdmin surface (D12 :1942/:1949), composed
  // atomically with their command transaction. Metadata carries the delivery
  // charge (attemptCount) and the closed error-category or cancel_reason;
  // rotation records only the rotation time — the strict schemas make the
  // redlined content (upstream response body, API keys, digests, tokens)
  // unrepresentable.
  [AuditAction.IntegrationResultDeliveryDead]: definition(
    "active",
    "atomic",
    "operational",
    "low",
    z
      .object({
        deliveryId: identifier,
        issuerId: identifier,
        attemptCount: z.number().int().nonnegative(),
        errorCategory: z.enum(EXTERNAL_RESULT_ERROR_CATEGORIES),
      })
      .strict(),
  ),
  [AuditAction.IntegrationResultDeliveryCancel]: definition(
    "active",
    "atomic",
    "operational",
    "low",
    // The cancel_reason closed set mirrors the table's CHECK constraint
    // (external_result_outbox_cancel_reason_check).
    z
      .object({
        deliveryId: identifier,
        issuerId: identifier,
        cancelReason: z.enum([
          "exam_binding_revoked",
          "identity_binding_unbound",
        ]),
      })
      .strict(),
  ),
  [AuditAction.IntegrationPullKeyRotate]: definition(
    "active",
    "atomic",
    "privileged_mutation",
    "low",
    // D12 :1942: the rotation records WHEN the issuer's Pull API key was
    // replaced — the API key and its digest are unrepresentable (strict
    // schema), the plaintext exists only in the one-time response.
    z
      .object({
        issuerId: identifier,
        rotatedAt: z.string().datetime(),
      })
      .strict(),
  ),
  [AuditAction.IntegrationResultDeliveryRequeue]: definition(
    "active",
    "atomic",
    "operational",
    "low",
    // D12 :1949: the operator requeue carries the delivery charge
    // (attemptCount); no upstream response body slot exists.
    z
      .object({
        deliveryId: identifier,
        issuerId: identifier,
        attemptCount: z.number().int().nonnegative(),
      })
      .strict(),
  ),
  [AuditAction.IntegrationResultPull]: definition(
    "active",
    "atomic",
    "privacy_access",
    "low",
    // D12 :1951 (D8.6 :1748-1753): the Pull read row is written in the same
    // transaction as the read itself — a leaked key cannot pull results
    // without a trace. Metadata carries the query anchors (issuerId,
    // externalExamKey, the optional externalSubject filter) and the shape
    // facts (resultCount, paged); the strict schema leaves no slot for any
    // result content (scores, pass/fail, completion instants).
    z
      .object({
        issuerId: identifier,
        externalExamKey: z.string().min(1),
        externalSubject: z.string().min(1).optional(),
        resultCount: z.number().int().nonnegative(),
        paged: z.boolean(),
      })
      .strict(),
  ),
} as const satisfies Record<AuditActionKey, AuditActionDefinition>;

export type AuditActionForDurability<Durability extends AuditDurability> = {
  [Action in AuditActionKey]: (typeof AUDIT_ACTION_DEFINITIONS)[Action]["durability"] extends Durability
    ? Action
    : never;
}[AuditActionKey];

export type AuditActionForLifecycle<Lifecycle extends AuditLifecycle> = {
  [Action in AuditActionKey]: (typeof AUDIT_ACTION_DEFINITIONS)[Action]["lifecycle"] extends Lifecycle
    ? Action
    : never;
}[AuditActionKey];

export type ActiveAuditActionForDurability<Durability extends AuditDurability> =
  Extract<
    AuditActionForDurability<Durability>,
    AuditActionForLifecycle<"active">
  >;

export function assertAuditDurability(
  action: AuditActionKey,
  expected: AuditDurability,
): void {
  const actual = AUDIT_ACTION_DEFINITIONS[action].durability;
  if (actual !== expected) {
    throw new Error(
      `Audit action ${action} has durability ${actual}, not ${expected}`,
    );
  }
}

export function assertActiveAuditAction(action: AuditActionKey): void {
  const lifecycle = AUDIT_ACTION_DEFINITIONS[action].lifecycle;
  if (lifecycle !== "active") {
    throw new Error(`Audit action ${action} is ${lifecycle}, not active`);
  }
}

export function validateAuditPayload(
  action: AuditActionKey,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  return AUDIT_ACTION_DEFINITIONS[action].payloadSchema.parse(payload);
}
