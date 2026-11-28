import { z } from "zod";
import {
  InterruptionTimePolicySchema,
  POSTGRES_INTEGER_MAX,
  normalizeInterruptionPolicyConfiguration,
} from "./interruption.js";

// ── Exam ──────────────────────────────────────────────────────────

export const ExamStatusEnum = z.enum([
  "draft",
  "published",
  "open",
  "closed",
  "canceled",
  "archived",
]);
export type ExamStatus = z.infer<typeof ExamStatusEnum>;
export const TimingModeEnum = z.enum([
  "timed_sync",
  "timed_window",
  "deadline",
  "untimed",
]);
/**
 * Timing modes authoring may select. `timed_sync` remains in the wire enum
 * (the response contract already carries it) but is rejected with
 * `EXAM_TIMING_MODE_INVALID` by the canonical exam-policy validator, the ONE
 * timing-matrix authority (`packages/exam-engine`). Zod stays shape-level.
 */
export const AuthoringTimingModeEnum = z.enum([
  "timed_window",
  "deadline",
  "untimed",
]);
const QuestionSelectionModeEnum = z.enum(["manual", "random"]);
export const ScoreStrategyEnum = z.enum(["highest", "latest", "first"]);
// Wire vocabulary for exam rows (superset of the authoring enum: the extra
// literals are retained legacy values that new authoring cannot produce —
// EXSEM-019). Exported for candidate-facing projections that pass the
// exam's retake policy through as a display fact.
export const RetakePolicyEnum = z.enum([
  "unlimited",
  "max_attempts",
  "daily_limit",
  "weekly_limit",
  "pass_then_stop",
]);
const AuthoringQuestionSelectionModeEnum = z.literal("manual");
export const AuthoringRetakePolicyEnum = z.enum([
  "unlimited",
  "max_attempts",
  "pass_then_stop",
]);
// Result publishing policy. Authoritative visibility field;
// showResultImmediately remains as a legacy input only.
export const ResultPublicationModeEnum = z.enum([
  "immediate",
  "after_grading",
  "manual",
]);
export type ResultPublicationMode = z.infer<typeof ResultPublicationModeEnum>;

const ControlFlagsSchema = z.object({
  shuffleQuestions: z.boolean().default(false),
  shuffleOptions: z.boolean().default(false),
  detectTabSwitch: z.boolean().default(false),
  disableCopyPaste: z.boolean().default(false),
  requireQueue: z.boolean().default(false),
  // ADR-030 D3/D7 (#645): roster admission + single-device answering for
  // this exam. Requires the deployment ceiling to admit the roster pair;
  // publish/enable validations reject attachment-bearing frozen snapshots
  // (Q4-d). Default false: ordinary account exams are unaffected.
  requireRosterAdmission: z.boolean().default(false),
  // ADR-030 D8 (#645): single-device answering for this exam. Draft-editable;
  // frozen with controlFlags at publish. Publish rejects it on attachment-
  // bearing papers (Q4-d) and requires the deployment ceiling to admit
  // `attempt.single_device`.
  requireSingleActiveDevice: z.boolean().default(false),
  batchSize: z.number().int().min(1).default(10),
  batchInterval: z.number().int().min(1).default(3),
  restrictIp: z.boolean().default(false),
  requireLockdown: z.boolean().default(false),
  showResultImmediately: z.boolean().default(true),
});

/**
 * Schema for an exam entity, containing all configuration including timing, scoring,
 * question selection, control flags, and retake policies.
 */
export const ExamSchema = z.object({
  id: z.string().uuid(),
  organizationId: z.string().uuid(),
  title: z.string(),
  description: z.string(),
  courseId: z.string().uuid(),
  status: ExamStatusEnum,
  timingMode: TimingModeEnum,
  // null duration = no personal time limit (deadline/untimed);
  // null closeAt = open-ended (untimed only).
  durationMinutes: z.number().int().positive().nullable(),
  openAt: z.string().datetime(),
  closeAt: z.string().datetime().nullable(),
  passingScore: z.number().min(0),
  totalScore: z.number().positive(),
  questionSelectionMode: QuestionSelectionModeEnum,
  questionIds: z.array(z.string().uuid()),
  controlFlags: ControlFlagsSchema,
  retakePolicy: RetakePolicyEnum,
  scoreStrategy: ScoreStrategyEnum,
  maxAttempts: z.number().int().min(1),
  // ADR-005 Slice 3 timing policy. null = disabled.
  latestStartOffsetMinutes: z.number().int().nullable(),
  minSubmitAfterStartMinutes: z.number().int().nullable(),
  // Result publishing policy + manual publish timestamp.
  resultPublicationMode: ResultPublicationModeEnum,
  resultsPublishedAt: z.string().datetime().nullable(),
  // ADR-013 §3: interruption time-compensation policy. The DB column is
  // NOT NULL with a `strict` default, so the response always carries the
  // resolved policy. Caps are nullable (null for strict / operator_incident;
  // required positive integers for bounded_grace).
  interruptionTimePolicy: InterruptionTimePolicySchema,
  interruptionGracePerIncidentSeconds: z.number().int().positive().nullable(),
  interruptionGracePerAttemptSeconds: z.number().int().positive().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

/** Represents a complete exam entity with all configuration and metadata. */
export type ExamDTO = z.infer<typeof ExamSchema>;

/**
 * Machine code identifying why score viewing is unavailable for an exam list
 * item (message contract D0.8 additive bridge). Closed enum: the state space
 * is exactly the blocked conditions of the exam-list projection; `null`
 * means scores are viewable. Emitted beside the legacy natural-language
 * `scoreViewDisabledReason` field, which is retained unchanged as
 * compatibility text.
 */
export const ScoreViewDisabledReasonCodeEnum = z.enum([
  "EXAM_CANCELED",
  // Same underlying condition (exam not ended) as the published
  // RESOURCE_CONFLICT + EXAM_NOT_FINISHED details.reason — one condition,
  // one name across the reason vocabulary.
  "EXAM_NOT_FINISHED",
  // Exam ended but attempts are still unfinalized: results stay hidden until
  // they settle. Mirrors the scores/export RESOURCE_CONFLICT
  // details.reason vocabulary.
  "UNRESOLVED_ATTEMPTS_EXIST",
  "NO_GRADED_ATTEMPTS",
]);

/** Machine code for why a score list is unavailable; null when viewable. */
export type ScoreViewDisabledReasonCode = z.infer<
  typeof ScoreViewDisabledReasonCodeEnum
>;

/**
 * Machine code identifying why an exam cannot be deleted (message contract
 * D0.8 additive bridge). Only draft exams are deletable, so the state space
 * has a single blocked member; `null` means deletable. Emitted beside the
 * legacy natural-language `deleteDisabledReason` field.
 */
export const DeleteDisabledReasonCodeEnum = z.enum(["EXAM_NOT_DRAFT"]);

/** Machine code for why deletion is blocked; null when deletable. */
export type DeleteDisabledReasonCode = z.infer<
  typeof DeleteDisabledReasonCodeEnum
>;

/**
 * Request schema for enrolling candidates into an exam.
 */
export const EnrollCandidatesRequestSchema = z.object({
  candidateIds: z.array(z.string().uuid()).min(1),
});

/** Type for an enroll-candidates request. */
export type EnrollCandidatesRequest = z.infer<
  typeof EnrollCandidatesRequestSchema
>;

/**
 * Authoring `questionIds` shape: uuid array without duplicates (#1039).
 * Duplicates are a request-shape violation — the publish freeze snapshot
 * derives one grading-workset entry per element keyed by
 * (attemptId, questionId), so a repeated id would freeze a repeated snapshot
 * item and collide with the `attempt_grading_entries` UNIQUE constraint at
 * submit time. The canonical exam-policy validator re-checks the same
 * invariant on persisted/merged policy (historical rows, draft PATCH merge);
 * this schema owns only the untrusted-request boundary.
 */
const UniqueQuestionIdsSchema = z
  .array(z.string().uuid())
  .refine((ids) => new Set(ids).size === ids.length, {
    message: "questionIds must not contain duplicate question ids",
  });

/**
 * Raw authoring shape for creating an exam (design §20 Option A).
 *
 * This is the FASTIFY-BOUNDARY schema: it validates the raw request shape
 * WITHOUT applying any defaults (and without the canonical refine). Because
 * the fastify zod validator writes its parsed output back into
 * `request.body`, a defaults-applying schema would inject code defaults into
 * the body and defeat the profile presence detection ("caller omitted field"
 * would be indistinguishable from "Zod inserted the code default"). With this
 * raw schema the handler can detect TRUE omission, overlay profile defaults,
 * and then run the canonical full parse (`CreateExamRequestSchema`) which
 * applies code defaults to whatever is still omitted.
 *
 * Question selection is still `manual`-only; timing-mode legality (including
 * the `timed_sync` rejection) is owned by the canonical engine validator.
 */
export const CreateExamRequestBaseSchema = z.object({
  title: z.string().min(1).max(200),
  // Every field that carries a code default in the canonical schema is
  // OPTIONAL here (shape-only, no default, no required): the canonical parse
  // in the handler applies the defaults. `durationMinutes` is optional
  // because a selected exam policy profile may supply it — without a
  // profileId the canonical refine keeps it REQUIRED, so no-profile create
  // behavior is unchanged.
  description: z.string().max(2000).optional(),
  courseId: z.string().uuid(),
  // Full wire enum: `timed_sync` is accepted syntactically and rejected with a
  // structured EXAM_TIMING_MODE_INVALID conflict by the canonical engine
  // validator — the ONE matrix authority (no duplicated enum gate here).
  timingMode: TimingModeEnum.optional(),
  durationMinutes: z.number().int().positive().nullish(),
  openAt: z.string().datetime(),
  closeAt: z.string().datetime().nullish(),
  passingScore: z.number().min(0),
  totalScore: z.number().positive(),
  questionSelectionMode: AuthoringQuestionSelectionModeEnum.optional(),
  questionIds: UniqueQuestionIdsSchema.optional(),
  // Raw passthrough at the fastify boundary: ControlFlagsSchema applies nested
  // defaults (showResultImmediately etc.), which would make the route's legacy
  // showResultImmediately presence check see a defaulted flag as explicit
  // input. The full schema parse in the handler validates the real shape.
  controlFlags: z.record(z.unknown()).optional(),
  retakePolicy: AuthoringRetakePolicyEnum.optional(),
  scoreStrategy: ScoreStrategyEnum.optional(),
  maxAttempts: z.number().int().min(1).optional(),
  // ADR-005 Slice 3 timing policy. null/omitted = disabled.
  latestStartOffsetMinutes: z.number().int().min(0).nullish(),
  minSubmitAfterStartMinutes: z.number().int().min(0).nullish(),
  // Result publishing policy. Optional here so the API boundary can
  // detect "caller did not send it" and coerce from the legacy
  // controlFlags.showResultImmediately; the route handler applies the
  // 'immediate' default after coercion.
  resultPublicationMode: ResultPublicationModeEnum.optional(),
  // ADR-013 §3: interruption time-compensation authoring fields. Optional
  // input; omitted resolves to `strict` with null caps. The route normalizes
  // via `normalizeInterruptionPolicyConfiguration`, which enforces the
  // ADR-013 cross-field rules (strict/operator_incident ⇒ null caps;
  // bounded_grace ⇒ both caps present, positive, perIncident ≤ perAttempt).
  interruptionTimePolicy: InterruptionTimePolicySchema.optional(),
  // Per-field shape bounds only (design §10): `.positive()` + PostgreSQL int
  // max. Cross-field caps rules (strict/op_incident ⇒ null caps; bounded_grace
  // ⇒ both caps, perIncident ≤ perAttempt) are enforced by the route's
  // `normalizeInterruptionPolicyConfiguration` + the canonical engine
  // validator, not by this schema.
  interruptionGracePerIncidentSeconds: z
    .number()
    .int()
    .positive()
    .max(POSTGRES_INTEGER_MAX)
    .nullish(),
  interruptionGracePerAttemptSeconds: z
    .number()
    .int()
    .positive()
    .max(POSTGRES_INTEGER_MAX)
    .nullish(),
  // Optional authoring input selecting an exam policy profile. The
  // profile's defaults are COPY-ON-APPLY into the concrete Exam columns at
  // creation; the created Exam never depends on the profile at runtime.
  profileId: z.string().uuid().optional(),
});

/**
 * Canonical create-exam schema: the raw shape + the existing code defaults +
 * the profile guard. `durationMinutes` may be omitted ONLY when a profile is
 * selected (the profile supplies it). Without a profile, omitting
 * `durationMinutes` fails with the exact same `invalid_type` issue the schema
 * previously produced for the required field — no-profile behavior is
 * byte-identical.
 */
export const CreateExamRequestSchema = CreateExamRequestBaseSchema.extend({
  description: z.string().max(2000).default(""),
  timingMode: TimingModeEnum.default("timed_window"),
  questionSelectionMode: AuthoringQuestionSelectionModeEnum.default("manual"),
  questionIds: UniqueQuestionIdsSchema.default([]),
  controlFlags: ControlFlagsSchema.default({}),
  retakePolicy: AuthoringRetakePolicyEnum.default("unlimited"),
  scoreStrategy: ScoreStrategyEnum.default("highest"),
  maxAttempts: z.number().int().min(1).default(1),
}).superRefine((data, ctx) => {
  // Only `timed_window` requires a duration (personal time limit). A profile
  // may supply it; without one the omission keeps the legacy Required error.
  // deadline/untimed legitimately carry no duration — their mode invariants
  // (duration null, closeAt presence, interruption strict) are owned by the
  // canonical engine validator.
  if (
    data.timingMode === "timed_window" &&
    data.profileId === undefined &&
    data.durationMinutes === undefined
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.invalid_type,
      expected: "number",
      received: "undefined",
      path: ["durationMinutes"],
      message: "Required",
    });
  }
});

/** Type for a create-exam request. */
export type CreateExamRequest = z.infer<typeof CreateExamRequestSchema>;

/**
 * Request schema for updating an existing exam. All fields are optional;
 * only provided fields will be updated.
 */
export const UpdateExamRequestBaseSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  description: z.string().max(2000).optional(),
  timingMode: TimingModeEnum.optional(),
  durationMinutes: z.number().int().positive().nullish(),
  openAt: z.string().datetime().optional(),
  // Explicit null clears closeAt (timed_window/deadline → untimed switch);
  // the mode legality of the resulting combination is owned by the canonical
  // engine validator on the merged draft policy.
  closeAt: z.string().datetime().nullish(),
  passingScore: z.number().min(0).optional(),
  totalScore: z.number().positive().optional(),
  questionIds: UniqueQuestionIdsSchema.optional(),
  controlFlags: ControlFlagsSchema.partial().optional(),
  retakePolicy: AuthoringRetakePolicyEnum.optional(),
  scoreStrategy: ScoreStrategyEnum.optional(),
  maxAttempts: z.number().int().min(1).optional(),
  latestStartOffsetMinutes: z.number().int().min(0).nullish(),
  minSubmitAfterStartMinutes: z.number().int().min(0).nullish(),
  // Result publishing policy. Optional on update (only draft exams
  // accept full edits; published is schedule-only per ADR-005 Slice 2 §3.7).
  resultPublicationMode: ResultPublicationModeEnum.optional(),
  // ADR-013 §3: interruption time-compensation authoring fields. Optional on
  // update. The route normalizes the partial input together with the existing
  // exam's resolved policy via `normalizeInterruptionPolicyConfiguration`,
  // enforcing the cross-field rules against the POST-resolution shape.
  // These fields are substantive authoring fields and may only be mutated
  // while the exam is `draft` (enforced by the route's draft-only guard).
  interruptionTimePolicy: InterruptionTimePolicySchema.optional(),
  interruptionGracePerIncidentSeconds: z
    .number()
    .int()
    .positive()
    .max(POSTGRES_INTEGER_MAX)
    .nullish(),
  interruptionGracePerAttemptSeconds: z
    .number()
    .int()
    .positive()
    .max(POSTGRES_INTEGER_MAX)
    .nullish(),
});

export const UpdateExamRequestSchema = UpdateExamRequestBaseSchema;

/** Type for an update-exam request. */
export type UpdateExamRequest = z.infer<typeof UpdateExamRequestSchema>;

// ── Exam Enrollment ───────────────────────────────────────────────

/**
 * Schema for an exam enrollment record, tracking a candidate's enrollment status,
 * attempt count, and final score for a specific exam.
 */
export const ExamEnrollmentSchema = z.object({
  id: z.string().uuid(),
  organizationId: z.string().uuid(),
  examId: z.string().uuid(),
  candidateId: z.string().uuid(),
  status: z.enum(["assigned", "started", "completed", "blocked"]),
  attemptCount: z.number().int(),
  finalScore: z.number().optional(),
  finalPassed: z.boolean().optional(),
  finalAttemptId: z.string().uuid().optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

/** Represents a candidate's enrollment in an exam with attempt tracking. */
export type ExamEnrollmentDTO = z.infer<typeof ExamEnrollmentSchema>;
