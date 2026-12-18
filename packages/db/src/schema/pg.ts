import type {
  AnswerRecord,
  Attachment,
  AttemptGradingEntry,
  AttemptLeaseHolderKind,
  AttemptStatus,
  ContentDocumentV1,
  ContentMode,
  ControlFlags,
  EmailOutboxStatus,
  EmailType,
  EnrollmentStatus,
  ExamStatus,
  GradingEntryMode,
  GradingEntryStatus,
  GradingRule,
  GradingStatus,
  MisconductFlag,
  NotificationType,
  QuestionScoreResult,
  QuestionSnapshot,
  ResultPublicationMode,
  SubmittedAnswersSnapshot,
  AttemptInterruptionEvent,
  AttemptTimeAdjustment,
  InterruptionTimePolicy,
  ExamProfileRetakePolicy,
  ExamProfileTimingMode,
  ScoreStrategy,
} from "@exam/domain";
import {
  bigint,
  boolean,
  check,
  customType,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

/** Creates a primary key column. */
const id = () => text("id").primaryKey();
/** Creates a non-null organization_id column referencing the organizations table. */
const organizationId = () => text("organization_id").notNull();
/** Creates a non-null `created_at` timestamp with timezone. */
const createdAt = () =>
  timestamp("created_at", { withTimezone: true, mode: "date" })
    .defaultNow()
    .notNull();
/** Creates a non-null `updated_at` timestamp with timezone. */
const updatedAt = () =>
  timestamp("updated_at", { withTimezone: true, mode: "date" })
    .defaultNow()
    .notNull();

/** Organizations table — stores tenant organizations. */
export const organizations = pgTable(
  "organizations",
  {
    id: id(),
    name: text("name").notNull(),
    displayName: text("display_name").notNull(),
    slug: text("slug").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [uniqueIndex("organizations_slug_unique").on(table.slug)],
);

/** Organization settings table — stores per-organization branding and configuration. */
export const organizationSettings = pgTable(
  "organization_settings",
  {
    id: id(),
    organizationId: organizationId().references(() => organizations.id),
    productName: text("product_name"),
    productSubtitle: text("product_subtitle"),
    footerText: text("footer_text"),
    organizationDisplayName: text("organization_display_name"),
    timezone: text("timezone"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("organization_settings_org_unique").on(table.organizationId),
  ],
);

/** Candidate fields table — defines configurable identity fields for candidates. */
export const candidateFields = pgTable(
  "candidate_fields",
  {
    id: id(),
    organizationId: organizationId().references(() => organizations.id),
    name: text("name").notNull(),
    label: text("label").notNull(),
    fieldType: text("field_type").notNull(),
    required: boolean("required").notNull(),
    unique: boolean("unique").notNull(),
    sortOrder: integer("sort_order").notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex("candidate_fields_org_name_unique").on(
      table.organizationId,
      table.name,
    ),
    // DB backstop of the at-most-one identity field invariant (SPEC.md §2.3,
    // #1066): the API prechecks are check-then-act and serialize only via the
    // candidate-identity advisory lock, so a write path that bypasses the
    // lock must still fail closed here.
    uniqueIndex("candidate_fields_org_identity_uidx")
      .on(table.organizationId)
      .where(sql`"unique" = true`),
  ],
);

/** Users table — stores user accounts (Admin, Candidate roles). */
export const users = pgTable(
  "users",
  {
    id: id(),
    organizationId: organizationId().references(() => organizations.id),
    username: text("username").notNull(),
    passwordHash: text("password_hash").notNull(),
    name: text("name").notNull(),
    role: text("role").notNull(),
    isActive: boolean("is_active").notNull(),
    /**
     * Optional notification recipient email.
     *
     * NOT used for login. NOT unique. NOT verified. The V1 consumer is
     * the `result_published` Inbox + Email outbox integration. The contract
     * layer normalizes (trim-only, case-preserved) and maps blank input to null.
     */
    email: text("email"),
    /**
     * Durable per-user credential epoch — the revocation
     * authority for JWT auth. Login signs the current epoch into the JWT;
     * authentication accepts a token only when its claim matches this
     * column. Logout / password change / password reset advance it, so all
     * JWTs issued under a previous generation fail closed. One bounded
     * scalar per user replaces any session/blacklist table.
     */
    authEpoch: integer("auth_epoch").default(0).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("users_org_username_unique").on(
      table.organizationId,
      table.username,
    ),
    // Composite-FK target for org-owned actor references (e.g.
    // attempt_command_receipts(organization_id, actor_id)): proves the actor
    // is a MEMBER of the same organization, not merely an existing user.
    // users.organization_id is NOT NULL, so a cross-org actor cannot satisfy
    // the composite FK.
    uniqueIndex("users_org_id_unique").on(table.organizationId, table.id),
  ],
);

/**
 * Candidate profiles table — candidate field values with optional account
 * binding (ADR-030 D2 / Q5-a).
 *
 * `user_id` is nullable: account-less (roster) candidates own a profile row
 * without a users row. The unique index still enforces one profile per
 * (organization, bound user); PostgreSQL treats NULLs as distinct, so
 * multiple unbound profiles coexist and the roster registration key owns
 * their de-duplication (later slice).
 *
 * `source` records provenance. New account writers rely on the 'account'
 * default; the roster materialization path must pass 'roster' explicitly.
 */
export const candidateProfiles = pgTable(
  "candidate_profiles",
  {
    id: id(),
    organizationId: organizationId().references(() => organizations.id),
    userId: text("user_id").references(() => users.id),
    fields: jsonb("fields").$type<Record<string, unknown>>().notNull(),
    source: text("source")
      .$type<"account" | "roster" | "provisional" | "federated">()
      .notNull()
      .default("account"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("candidate_profiles_org_user_unique").on(
      table.organizationId,
      table.userId,
    ),
    // Composite-FK target for org-composite references to profiles
    // (external_identity_bindings, rebind requests — ADR-031 D13-7).
    uniqueIndex("candidate_profiles_org_id_unique").on(
      table.organizationId,
      table.id,
    ),
    // Org-bound binding (ADR-030 D2): the single-column users FK proves the
    // account exists; this composite FK proves it belongs to the PROFILE's
    // organization. Matched via users_org_id_unique.
    foreignKey({
      columns: [table.organizationId, table.userId],
      foreignColumns: [users.organizationId, users.id],
      name: "candidate_profiles_org_user_fk",
    }),
    check(
      "candidate_profiles_source_check",
      sql`${table.source} IN ('account', 'roster', 'provisional', 'federated')`,
    ),
  ],
);

/** Courses table — stores course definitions grouped by code. */
export const courses = pgTable(
  "courses",
  {
    id: id(),
    organizationId: organizationId().references(() => organizations.id),
    name: text("name").notNull(),
    code: text("code").notNull(),
    description: text("description").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("courses_org_code_unique").on(table.organizationId, table.code),
    // Composite-FK target for teacher_course_assignments (mirrors the
    // exams_org_id_unique convention for exam_proctor_assignments):
    // PostgreSQL requires a unique on the referenced (organization_id, id)
    // pair.
    uniqueIndex("courses_org_id_unique").on(table.organizationId, table.id),
  ],
);

/**
 * postgres.js has already decoded JSONB on read. Drizzle's built-in jsonb
 * mapper JSON.parse's any resulting string a second time, so an authored
 * fill-blank answer like "42" becomes the number 42 before snapshot freeze
 * and fails the string-only grading matcher (#845).
 *
 * Keep the native JSONB SQL type and JSON.stringify write behavior, but return
 * the value already decoded by postgres.js without parsing again. This is a
 * COLUMN-scoped adapter, not a global parser override: raw postgres.js clients
 * keep their existing JSONB behavior.
 */
const postgresJsDecodedJsonb = customType<{
  data: unknown;
  driverData: string;
}>({
  dataType() {
    return "jsonb";
  },
  toDriver(value) {
    return JSON.stringify(value);
  },
  fromDriver(value) {
    return value;
  },
});

/** Questions table — stores question bank items with options, scoring, and grading rules. */
export const questions = pgTable(
  "questions",
  {
    id: id(),
    organizationId: organizationId().references(() => organizations.id),
    courseId: text("course_id")
      .notNull()
      .references(() => courses.id),
    type: text("type").notNull(),
    content: text("content").notNull(),
    // Dual-mode content authority. NULL → Plain (`content` is the
    // authority); non-null → Rich (the document is the authority and
    // `content` is the server-derived plainTextProjection). Nullable so the
    // schema admits the plain default.
    contentDocument: jsonb("content_document").$type<ContentDocumentV1>(),
    // Author-defined answer input mode for text_response. NULL → plain
    // (legacy rows and plain-default); CHECK guards the stored value while
    // staying null-safe for the plain default.
    answerMode: text("answer_mode").$type<ContentMode>(),
    options: jsonb("options")
      .$type<
        Array<{
          id: string;
          content: string;
          contentDocument?: ContentDocumentV1 | null;
          isCorrect?: boolean | undefined;
        }>
      >()
      .notNull(),
    // Nullable so historical rows and text_response's optional reference
    // answer can carry null. Grading mode derives from question TYPE
    // (isManualGradedQuestion), NOT from answer nullness — the write boundary
    // rejects null standardAnswer for auto-graded types (protocol §1.4).
    standardAnswer: postgresJsDecodedJsonb("standard_answer"),
    // Rubric authoring/editing source (dual-layer). text_response
    // requires non-empty at publish; objective questions are null.
    // Copied into QuestionSnapshot.rubric at attempt creation.
    rubric: text("rubric"),
    attachments: jsonb("attachments").$type<Attachment[]>().notNull(),
    score: doublePrecision("score").notNull(),
    difficulty: integer("difficulty").notNull(),
    tags: jsonb("tags").$type<string[]>().notNull(),
    gradingRule: jsonb("grading_rule").$type<GradingRule>().notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    index("questions_org_course_idx").on(table.organizationId, table.courseId),
    check(
      "questions_answer_mode_check",
      sql`${table.answerMode} in ('plain', 'rich')`,
    ),
  ],
);

/** Exams table — stores exam configurations including timing, scoring, and question snapshots. */
export const exams = pgTable(
  "exams",
  {
    id: id(),
    organizationId: organizationId().references(() => organizations.id),
    title: text("title").notNull(),
    description: text("description").notNull(),
    courseId: text("course_id")
      .notNull()
      .references(() => courses.id),
    // Typed against the domain lifecycle vocabulary; the DB-side value
    // set is enforced by `exams_status_check` (drift between the two is
    // caught by the status-contract test, not by this marker).
    status: text("status").$type<ExamStatus>().notNull(),
    timingMode: text("timing_mode").notNull(),
    // Null duration = deadline/untimed (no personal limit);
    // null closeAt = untimed (open-ended). Per-mode invariants are owned by
    // the canonical exam-policy validator.
    durationMinutes: integer("duration_minutes"),
    openAt: timestamp("open_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    closeAt: timestamp("close_at", {
      withTimezone: true,
      mode: "date",
    }),
    // Durable synchronized-start authority. Null = the operator
    // has not triggered the sitting (timed_sync only; other modes stay null).
    // Written exactly once by the canonical sync-start command; the column
    // carries no CHECK — per-mode legality is owned by the canonical
    // exam-policy validator.
    syncStartedAt: timestamp("sync_started_at", {
      withTimezone: true,
      mode: "date",
    }),
    passingScore: doublePrecision("passing_score").notNull(),
    totalScore: doublePrecision("total_score").notNull(),
    questionSelectionMode: text("question_selection_mode").notNull(),
    questionIds: jsonb("question_ids").$type<string[]>().notNull(),
    questionSnapshot: jsonb("question_snapshot")
      .$type<QuestionSnapshot[]>()
      .notNull(),
    controlFlags: jsonb("control_flags").$type<ControlFlags>().notNull(),
    retakePolicy: text("retake_policy").notNull(),
    scoreStrategy: text("score_strategy").notNull(),
    maxAttempts: integer("max_attempts").notNull(),
    // ADR-005 Slice 3: candidate runtime timing policy. null = disabled.
    latestStartOffsetMinutes: integer("latest_start_offset_minutes"),
    minSubmitAfterStartMinutes: integer("min_submit_after_start_minutes"),
    // Result publishing policy. Authoritative visibility field;
    // legacy controlFlags.showResultImmediately remains as a deprecated input.
    resultPublicationMode: text("result_publication_mode")
      .$type<ResultPublicationMode>()
      .notNull()
      .default("immediate"),
    // Server time authority instant of the first publish-results call.
    // Null until manual publish; idempotent re-publish does not update it.
    resultsPublishedAt: timestamp("results_published_at", {
      withTimezone: true,
      mode: "date",
    }),
    interruptionTimePolicy: text("interruption_time_policy")
      .$type<InterruptionTimePolicy>()
      .notNull()
      .default("strict"),
    interruptionGracePerIncidentSeconds: integer(
      "interruption_grace_per_incident_seconds",
    ),
    interruptionGracePerAttemptSeconds: integer(
      "interruption_grace_per_attempt_seconds",
    ),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    // Composite-FK target for child tables (exam_incidents, and J4-I1's
    // exam_proctor_assignments): PostgreSQL requires a unique on the
    // referenced (organization_id, id) pair. Additive index; no column edits.
    uniqueIndex("exams_org_id_unique").on(table.organizationId, table.id),
    check(
      "exams_latest_start_offset_minutes_check",
      sql`${table.latestStartOffsetMinutes} >= 0`,
    ),
    check(
      "exams_min_submit_after_start_minutes_check",
      sql`${table.minSubmitAfterStartMinutes} >= 0`,
    ),
    check("exams_passing_score_min_check", sql`${table.passingScore} >= 0`),
    check("exams_total_score_positive_check", sql`${table.totalScore} > 0`),
    check(
      "exams_passing_score_max_check",
      sql`${table.passingScore} <= ${table.totalScore}`,
    ),
    check(
      "exams_interruption_time_policy_check",
      sql`${table.interruptionTimePolicy} IN ('strict', 'bounded_grace', 'operator_incident')`,
    ),
    // Persistence integrity backstop for the exam lifecycle vocabulary.
    // The semantic transition authority is EXAM_VALID_TRANSITIONS +
    // examCommands; this only bounds the stored value set.
    check(
      "exams_status_check",
      sql`${table.status} IN ('draft', 'published', 'open', 'closed', 'canceled', 'archived')`,
    ),
    check(
      "exams_interruption_policy_caps_check",
      sql`
        (
          ${table.interruptionTimePolicy} IN ('strict', 'operator_incident')
          AND ${table.interruptionGracePerIncidentSeconds} IS NULL
          AND ${table.interruptionGracePerAttemptSeconds} IS NULL
        )
        OR
        (
          ${table.interruptionTimePolicy} = 'bounded_grace'
          AND ${table.interruptionGracePerIncidentSeconds} IS NOT NULL
          AND ${table.interruptionGracePerAttemptSeconds} IS NOT NULL
          AND ${table.interruptionGracePerIncidentSeconds} > 0
          AND ${table.interruptionGracePerAttemptSeconds} > 0
          AND ${table.interruptionGracePerIncidentSeconds} <= ${table.interruptionGracePerAttemptSeconds}
        )
      `,
    ),
  ],
);

/**
 * Exam policy profiles — organization-owned authoring templates.
 *
 * A profile is an EDITABLE AUTHORING CONVENIENCE, NOT execution authority
 * (copy-on-apply; see docs/contracts/exam-profile-templates.md). Applying a
 * profile to an exam copies its typed values into the ordinary `exams`
 * columns; the published Exam row is the immutable execution authority and is
 * never resolved through a profile again. Typed columns instead of a
 * `policy_defaults jsonb` blob so the small known set is SQL-visible,
 * migration-readable, and auditable.
 *
 * Excluded from profiles (by design): courseId, openAt/closeAt,
 * passingScore/totalScore, questionIds/snapshot, lifecycle status,
 * title/description, timingMode + questionSelectionMode (fixed literals), and
 * ALL control_flags (latent/unenforced).
 */
export const examPolicyProfiles = pgTable(
  "exam_policy_profiles",
  {
    id: id(),
    organizationId: organizationId().references(() => organizations.id),
    name: text("name").notNull(),
    description: text("description").notNull(),
    // Profiles carry the timing mode they default to (never
    // timed_sync); null duration for deadline/untimed profiles.
    timingMode: text("timing_mode")
      .$type<ExamProfileTimingMode>()
      .notNull()
      .default("timed_window"),
    durationMinutes: integer("duration_minutes"),
    latestStartOffsetMinutes: integer("latest_start_offset_minutes"),
    minSubmitAfterStartMinutes: integer("min_submit_after_start_minutes"),
    retakePolicy: text("retake_policy")
      .$type<ExamProfileRetakePolicy>()
      .notNull(),
    maxAttempts: integer("max_attempts").notNull(),
    scoreStrategy: text("score_strategy").$type<ScoreStrategy>().notNull(),
    resultPublicationMode: text("result_publication_mode")
      .$type<ResultPublicationMode>()
      .notNull(),
    interruptionTimePolicy: text("interruption_time_policy")
      .$type<InterruptionTimePolicy>()
      .notNull()
      .default("strict"),
    interruptionGracePerIncidentSeconds: integer(
      "interruption_grace_per_incident_seconds",
    ),
    interruptionGracePerAttemptSeconds: integer(
      "interruption_grace_per_attempt_seconds",
    ),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("exam_policy_profiles_org_name_unique").on(
      table.organizationId,
      table.name,
    ),
    check(
      "exam_policy_profiles_duration_minutes_positive_check",
      sql`${table.durationMinutes} > 0`,
    ),
    check(
      "exam_policy_profiles_latest_start_offset_minutes_check",
      sql`${table.latestStartOffsetMinutes} >= 0`,
    ),
    check(
      "exam_policy_profiles_min_submit_after_start_minutes_check",
      sql`${table.minSubmitAfterStartMinutes} >= 0`,
    ),
    check(
      "exam_policy_profiles_retake_policy_check",
      sql`${table.retakePolicy} IN ('unlimited', 'max_attempts', 'pass_then_stop')`,
    ),
    check(
      "exam_policy_profiles_score_strategy_check",
      sql`${table.scoreStrategy} IN ('highest', 'latest', 'first')`,
    ),
    check(
      "exam_policy_profiles_interruption_time_policy_check",
      sql`${table.interruptionTimePolicy} IN ('strict', 'bounded_grace', 'operator_incident')`,
    ),
    check(
      "exam_policy_profiles_interruption_policy_caps_check",
      sql`
        (
          ${table.interruptionTimePolicy} IN ('strict', 'operator_incident')
          AND ${table.interruptionGracePerIncidentSeconds} IS NULL
          AND ${table.interruptionGracePerAttemptSeconds} IS NULL
        )
        OR
        (
          ${table.interruptionTimePolicy} = 'bounded_grace'
          AND ${table.interruptionGracePerIncidentSeconds} IS NOT NULL
          AND ${table.interruptionGracePerAttemptSeconds} IS NOT NULL
          AND ${table.interruptionGracePerIncidentSeconds} > 0
          AND ${table.interruptionGracePerAttemptSeconds} > 0
          AND ${table.interruptionGracePerIncidentSeconds} <= ${table.interruptionGracePerAttemptSeconds}
        )
      `,
    ),
  ],
);

/** Exam enrollments table — tracks candidate qualification, attempt counts, and final scores per exam. */
export const examEnrollments = pgTable(
  "exam_enrollments",
  {
    id: id(),
    organizationId: organizationId().references(() => organizations.id),
    examId: text("exam_id")
      .notNull()
      .references(() => exams.id),
    candidateId: text("candidate_id")
      .notNull()
      .references(() => candidateProfiles.id),
    // Typed against the domain vocabulary; DB value set enforced by
    // `exam_enrollments_status_check` (drift caught by the status-contract test).
    status: text("status").$type<EnrollmentStatus>().notNull(),
    attemptCount: integer("attempt_count").notNull(),
    finalScore: doublePrecision("final_score"),
    finalPassed: boolean("final_passed"),
    finalAttemptId: text("final_attempt_id"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("exam_enrollments_org_exam_candidate_unique").on(
      table.organizationId,
      table.examId,
      table.candidateId,
    ),
    // Persistence integrity backstop for the enrollment vocabulary
    // (`blocked` is a reserved ENROLLMENT_VALID_TRANSITIONS target with no
    // current writer — it stays a legal stored value by explicit design).
    check(
      "exam_enrollments_status_check",
      sql`${table.status} IN ('assigned', 'started', 'completed', 'blocked')`,
    ),
  ],
);

/** Exam attempts table — stores individual attempt data including answers, snapshots, and grading results. */
export const examAttempts = pgTable(
  "exam_attempts",
  {
    id: id(),
    organizationId: organizationId().references(() => organizations.id),
    examId: text("exam_id")
      .notNull()
      .references(() => exams.id),
    enrollmentId: text("enrollment_id")
      .notNull()
      .references(() => examEnrollments.id),
    candidateId: text("candidate_id")
      .notNull()
      .references(() => candidateProfiles.id),
    attemptNo: integer("attempt_no").notNull(),
    // Typed against the domain vocabulary; DB value set enforced by
    // `exam_attempts_status_check` (drift caught by the status-contract test).
    // The value set includes the reserved not_started/queued/voided targets;
    // `grading` is NOT in the set.
    status: text("status").$type<AttemptStatus>().notNull(),
    questionSnapshot: jsonb("question_snapshot")
      .$type<QuestionSnapshot[]>()
      .notNull(),
    answers: jsonb("answers").$type<AnswerRecord[]>().notNull(),
    gradingResult: jsonb("grading_result").$type<QuestionScoreResult[]>(),
    score: doublePrecision("total_score"),
    passed: boolean("passed"),
    startedAt: timestamp("started_at", { withTimezone: true, mode: "date" }),
    deadlineAt: timestamp("deadline_at", { withTimezone: true, mode: "date" }),
    submittedAt: timestamp("submitted_at", {
      withTimezone: true,
      mode: "date",
    }),
    gradedAt: timestamp("graded_at", { withTimezone: true, mode: "date" }),
    lastActivityAt: timestamp("last_activity_at", {
      withTimezone: true,
      mode: "date",
    }),
    misconduct: jsonb("misconduct").$type<MisconductFlag | null>(),
    gradingStatus: text("grading_status")
      .$type<GradingStatus>()
      .default("auto_graded"),
    // Frozen answer snapshot written once in the submit transaction.
    // Null for attempts that predate the column or were never submitted. Read
    // exclusively by grading/result paths; never by the candidate take
    // endpoint draft-answer branch.
    submittedAnswers: jsonb(
      "submitted_answers",
    ).$type<SubmittedAnswersSnapshot | null>(),
    // Why the attempt was submitted. Null for legacy rows (treated as
    // unknown); every submit path populates it.
    submissionReason: text("submission_reason"),
    interruptionPolicySnapshotVersion: integer(
      "interruption_policy_snapshot_version",
    )
      .notNull()
      .default(1),
    interruptionTimePolicySnapshot: text("interruption_time_policy_snapshot")
      .$type<InterruptionTimePolicy>()
      .notNull()
      .default("strict"),
    interruptionGracePerIncidentSecondsSnapshot: integer(
      "interruption_grace_per_incident_seconds_snapshot",
    ),
    interruptionGracePerAttemptSecondsSnapshot: integer(
      "interruption_grace_per_attempt_seconds_snapshot",
    ),
    currentInterruptionId: uuid("current_interruption_id"),
    interruptedAt: timestamp("interrupted_at", {
      withTimezone: true,
      mode: "date",
    }),
    /**
     * Answer-lease generation authority (ADR-030 D8, #645). ONE integer per
     * attempt; 0 means "created before the lease layer" (deploy-time
     * in-flight attempts are generation 0 by construction). It must live on
     * the attempt row — not only on `attempt_leases` — because `revoke`
     * advances the generation WITHOUT creating a lease or handoff, and the
     * takeover CAS must be a single conditional UPDATE on this row.
     * `attempt_leases.generation` records the generation a lease row was
     * minted at; this column remains the authoritative current value.
     */
    leaseGeneration: integer("lease_generation").notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("exam_attempts_org_enrollment_attempt_unique").on(
      table.organizationId,
      table.enrollmentId,
      table.attemptNo,
    ),
    uniqueIndex("exam_attempts_org_id_unique").on(
      table.organizationId,
      table.id,
    ),
    check(
      "exam_attempts_interruption_snapshot_version_check",
      sql`${table.interruptionPolicySnapshotVersion} = 1`,
    ),
    check(
      "exam_attempts_interruption_snapshot_policy_check",
      sql`${table.interruptionTimePolicySnapshot} IN ('strict', 'bounded_grace', 'operator_incident')`,
    ),
    check(
      "exam_attempts_interruption_snapshot_caps_check",
      sql`
        (
          ${table.interruptionTimePolicySnapshot} IN ('strict', 'operator_incident')
          AND ${table.interruptionGracePerIncidentSecondsSnapshot} IS NULL
          AND ${table.interruptionGracePerAttemptSecondsSnapshot} IS NULL
        )
        OR
        (
          ${table.interruptionTimePolicySnapshot} = 'bounded_grace'
          AND ${table.interruptionGracePerIncidentSecondsSnapshot} IS NOT NULL
          AND ${table.interruptionGracePerAttemptSecondsSnapshot} IS NOT NULL
          AND ${table.interruptionGracePerIncidentSecondsSnapshot} > 0
          AND ${table.interruptionGracePerAttemptSecondsSnapshot} > 0
          AND ${table.interruptionGracePerIncidentSecondsSnapshot} <= ${table.interruptionGracePerAttemptSecondsSnapshot}
        )
      `,
    ),
    check(
      "exam_attempts_current_interruption_pair_check",
      sql`
        (${table.currentInterruptionId} IS NULL AND ${table.interruptedAt} IS NULL)
        OR
        (${table.currentInterruptionId} IS NOT NULL AND ${table.interruptedAt} IS NOT NULL)
      `,
    ),
    check(
      "exam_attempts_lease_generation_check",
      sql`${table.leaseGeneration} >= 0`,
    ),
    check(
      "exam_attempts_status_pointer_check",
      sql`
        (${table.status} = 'disrupted' AND ${table.currentInterruptionId} IS NOT NULL AND ${table.interruptedAt} IS NOT NULL)
        OR
        (${table.status} != 'disrupted' AND ${table.currentInterruptionId} IS NULL AND ${table.interruptedAt} IS NULL)
      `,
    ),
    // Persistence integrity backstop for the attempt lifecycle vocabulary.
    // The semantic transition authority is the engine's TRANSITION_TABLE +
    // locked commands; this only bounds the stored value set. It is NOT a
    // transition machine. Reserved targets (not_started/queued/voided) stay
    // legal; `grading` is not.
    check(
      "exam_attempts_status_check",
      sql`${table.status} IN ('not_started', 'queued', 'in_progress', 'disrupted', 'submitted', 'graded', 'voided')`,
    ),
    // Scoring-pipeline label, orthogonal to `status`. Null-safe by CHECK
    // semantics: legacy rows may be NULL and are classified at read time
    // (grading.ts), never rewritten.
    check(
      "exam_attempts_grading_status_check",
      sql`${table.gradingStatus} IN ('auto_graded', 'pending_manual', 'fully_graded')`,
    ),
    // Org+exam status distribution for the Recovery Exam aggregate
    // (contract §6.5 `GROUP BY status`). Covers the org+exam predicate and
    // the grouped status column.
    index("exam_attempts_org_exam_status_idx").on(
      table.organizationId,
      table.examId,
      table.status,
    ),
  ],
);

/** Stable parent identity for one interruption episode on an attempt. */
export const attemptInterruptions = pgTable(
  "attempt_interruptions",
  {
    id: uuid("id").primaryKey(),
    organizationId: organizationId().references(() => organizations.id),
    attemptId: text("attempt_id")
      .notNull()
      .references(() => examAttempts.id),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex("attempt_interruptions_org_attempt_id_unique").on(
      table.organizationId,
      table.attemptId,
      table.id,
    ),
    foreignKey({
      columns: [table.organizationId, table.attemptId],
      foreignColumns: [examAttempts.organizationId, examAttempts.id],
      name: "attempt_interruptions_org_attempt_fk",
    }),
  ],
);

/** Append-only ledger of positive deadline adjustments. */
export const attemptTimeAdjustments = pgTable(
  "attempt_time_adjustments",
  {
    id: id(),
    operationId: uuid("operation_id").notNull(),
    organizationId: organizationId().references(() => organizations.id),
    attemptId: text("attempt_id")
      .notNull()
      .references(() => examAttempts.id),
    interruptionId: uuid("interruption_id"),
    incidentId: uuid("incident_id"),
    policy: text("policy").$type<InterruptionTimePolicy>().notNull(),
    source: text("source").$type<AttemptTimeAdjustment["source"]>().notNull(),
    beforeDeadline: timestamp("before_deadline", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    afterDeadline: timestamp("after_deadline", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    addedSeconds: integer("added_seconds").notNull(),
    eligibleSeconds: integer("eligible_seconds"),
    reasonCode: varchar("reason_code", { length: 100 }).notNull(),
    reasonText: text("reason_text"),
    actorId: text("actor_id").references(() => users.id),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex("attempt_time_adjustments_org_operation_unique").on(
      table.organizationId,
      table.operationId,
    ),
    uniqueIndex("attempt_time_adjustments_bounded_interruption_unique")
      .on(table.interruptionId)
      .where(sql`${table.source} = 'bounded_grace'`),
    index("attempt_time_adjustments_org_attempt_created_idx").on(
      table.organizationId,
      table.attemptId,
      table.createdAt,
    ),
    check(
      "attempt_time_adjustments_policy_check",
      sql`${table.policy} IN ('strict', 'bounded_grace', 'operator_incident')`,
    ),
    check(
      "attempt_time_adjustments_source_check",
      sql`${table.source} IN ('bounded_grace', 'operator', 'system_incident', 'administrative_correction')`,
    ),
    check(
      "attempt_time_adjustments_added_seconds_check",
      sql`${table.addedSeconds} > 0`,
    ),
    check(
      "attempt_time_adjustments_deadline_order_check",
      sql`${table.afterDeadline} > ${table.beforeDeadline}`,
    ),
    check(
      "attempt_time_adjustments_deadline_delta_check",
      sql`${table.afterDeadline} = ${table.beforeDeadline} + (${table.addedSeconds} * interval '1 second')`,
    ),
    check(
      "attempt_time_adjustments_eligible_seconds_check",
      sql`${table.eligibleSeconds} IS NULL OR ${table.eligibleSeconds} >= 0`,
    ),
    check(
      "attempt_time_adjustments_reason_code_check",
      sql`length(btrim(${table.reasonCode})) > 0`,
    ),
    check(
      "attempt_time_adjustments_source_shape_check",
      sql`
        (
          ${table.source} = 'bounded_grace'
          AND ${table.policy} = 'bounded_grace'
          AND ${table.interruptionId} IS NOT NULL
          AND ${table.eligibleSeconds} IS NOT NULL
          AND ${table.actorId} IS NULL
        )
        OR
        (
          ${table.source} IN ('operator', 'administrative_correction')
          AND ${table.actorId} IS NOT NULL
          AND ${table.reasonText} IS NOT NULL
          AND length(btrim(${table.reasonText})) > 0
        )
        OR ${table.source} = 'system_incident'
      `,
    ),
    foreignKey({
      columns: [table.organizationId, table.attemptId],
      foreignColumns: [examAttempts.organizationId, examAttempts.id],
      name: "attempt_time_adjustments_org_attempt_fk",
    }),
    foreignKey({
      columns: [table.organizationId, table.attemptId, table.interruptionId],
      foreignColumns: [
        attemptInterruptions.organizationId,
        attemptInterruptions.attemptId,
        attemptInterruptions.id,
      ],
      name: "attempt_time_adjustments_org_interruption_fk",
    }),
  ],
);

/** Append-only evidence and outcome ledger for interruption episodes. */
export const attemptInterruptionEvents = pgTable(
  "attempt_interruption_events",
  {
    id: id(),
    organizationId: organizationId().references(() => organizations.id),
    attemptId: text("attempt_id")
      .notNull()
      .references(() => examAttempts.id),
    interruptionId: uuid("interruption_id").notNull(),
    eventType: text("event_type")
      .$type<AttemptInterruptionEvent["eventType"]>()
      .notNull(),
    occurredAt: timestamp("occurred_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    observedLastActivityAt: timestamp("observed_last_activity_at", {
      withTimezone: true,
      mode: "date",
    }),
    detectionSource:
      text("detection_source").$type<
        AttemptInterruptionEvent["detectionSource"]
      >(),
    timeoutSeconds: integer("timeout_seconds"),
    policy: text("policy").$type<InterruptionTimePolicy>().notNull(),
    eligibleSeconds: integer("eligible_seconds"),
    timeAdjustmentId: text("time_adjustment_id"),
    actorId: text("actor_id").references(() => users.id),
    reasonCode: varchar("reason_code", { length: 100 }).notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex("attempt_interruption_events_detected_unique")
      .on(table.interruptionId)
      .where(sql`${table.eventType} = 'detected'`),
    uniqueIndex("attempt_interruption_events_outcome_unique")
      .on(table.interruptionId)
      .where(sql`${table.eventType} IN ('restored', 'terminalized')`),
    index("attempt_interruption_events_org_attempt_created_idx").on(
      table.organizationId,
      table.attemptId,
      table.createdAt,
    ),
    check(
      "attempt_interruption_events_type_check",
      sql`${table.eventType} IN ('detected', 'restored', 'terminalized')`,
    ),
    check(
      "attempt_interruption_events_policy_check",
      sql`${table.policy} IN ('strict', 'bounded_grace', 'operator_incident')`,
    ),
    check(
      "attempt_interruption_events_reason_code_check",
      sql`length(btrim(${table.reasonCode})) > 0`,
    ),
    check(
      "attempt_interruption_events_eligible_seconds_check",
      sql`${table.eligibleSeconds} IS NULL OR ${table.eligibleSeconds} >= 0`,
    ),
    check(
      "attempt_interruption_events_shape_check",
      sql`
        (
          ${table.eventType} = 'detected'
          AND ${table.detectionSource} IS NOT NULL
          AND ${table.timeAdjustmentId} IS NULL
          AND (
            (
              ${table.detectionSource} = 'heartbeat_timeout'
              AND ${table.observedLastActivityAt} IS NOT NULL
              AND ${table.timeoutSeconds} IS NOT NULL
              AND ${table.timeoutSeconds} > 0
            )
            OR
            (
              ${table.detectionSource} = 'migration_backfill'
              AND ${table.timeoutSeconds} IS NULL
              AND ${table.reasonCode} = 'migration_backfill_unknown_detected_at'
            )
          )
        )
        OR
        (
          ${table.eventType} IN ('restored', 'terminalized')
          AND ${table.detectionSource} IS NULL
          AND ${table.timeoutSeconds} IS NULL
          AND ${table.observedLastActivityAt} IS NULL
        )
      `,
    ),
    foreignKey({
      columns: [table.organizationId, table.attemptId, table.interruptionId],
      foreignColumns: [
        attemptInterruptions.organizationId,
        attemptInterruptions.attemptId,
        attemptInterruptions.id,
      ],
      name: "attempt_interruption_events_org_interruption_fk",
    }),
    foreignKey({
      columns: [table.timeAdjustmentId],
      foreignColumns: [attemptTimeAdjustments.id],
      name: "attempt_interruption_events_adjustment_fk",
    }),
  ],
);

/**
 * Attempt grading entries — the materialized per-question grading workset.
 * One durable row per frozen question per attempt, created at
 * submit-freeze time from `submitted_answers` + the frozen `QuestionSnapshot`.
 *
 * This is the single durable grading truth. The manual grading queue reads
 * `WHERE grading_mode = 'manual' AND status = 'pending_manual'`; manual
 * scoring flips `pending_manual → completed_manual`; terminal final
 * aggregation reads all completed entries. `attempt.gradingResult` is a
 * denormalized projection generated from these entries — never consumed as
 * scoring input.
 *
 * Uniqueness of `(attemptId, questionId)` prevents duplicate work items.
 * `questionId` joins `QuestionSnapshot.originalQuestionId`.
 */
export const attemptGradingEntries = pgTable(
  "attempt_grading_entries",
  {
    id: id(),
    organizationId: organizationId().references(() => organizations.id),
    attemptId: text("attempt_id")
      .notNull()
      .references(() => examAttempts.id),
    questionId: text("question_id").notNull(),
    gradingMode: text("grading_mode").$type<GradingEntryMode>().notNull(),
    status: text("status").$type<GradingEntryStatus>().notNull(),
    maxScore: doublePrecision("max_score").notNull(),
    earnedScore: doublePrecision("earned_score"),
    candidateAnswer: jsonb("candidate_answer"),
    standardAnswer: jsonb("standard_answer"),
    correct: boolean("correct"),
    comment: text("comment").notNull().default(""),
    gradedBy: text("graded_by"),
    gradedAt: timestamp("graded_at", {
      withTimezone: true,
      mode: "date",
    }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("attempt_grading_entries_attempt_question_unique").on(
      table.attemptId,
      table.questionId,
    ),
    index("attempt_grading_entries_queue_index").on(
      table.organizationId,
      table.status,
    ),
    check(
      "attempt_grading_entries_mode_check",
      sql`${table.gradingMode} IN ('auto', 'manual')`,
    ),
    check(
      "attempt_grading_entries_status_check",
      sql`${table.status} IN ('completed_auto', 'pending_manual', 'completed_manual')`,
    ),
    check(
      "attempt_grading_entries_max_score_check",
      sql`${table.maxScore} >= 0`,
    ),
    check(
      "attempt_grading_entries_earned_score_check",
      sql`${table.earnedScore} >= 0`,
    ),
    check(
      "attempt_grading_entries_earned_score_limit_check",
      sql`${table.earnedScore} <= ${table.maxScore}`,
    ),
  ],
);

/**
 * Import job logs table — persists import operation summaries and diagnostics.
 *
 * `createdCount` / `updatedCount` / `errors` are import-result COUNTS (how
 * many rows were created/updated/errored in this import run), NOT timestamps.
 * The row creation time lives in `createdAt`.
 *
 * Append-only: rows are written once per import run and never updated.
 */
export const importJobLogs = pgTable(
  "import_job_logs",
  {
    id: id(),
    organizationId: organizationId().references(() => organizations.id),
    type: text("type").notNull(),
    status: text("status").notNull(),
    total: integer("total").notNull(),
    createdCount: integer("created_count").notNull(),
    updatedCount: integer("updated_count").notNull(),
    errors: integer("errors").notNull(),
    metadata: jsonb("metadata")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    errorsDetail: jsonb("errors_detail").$type<Array<{
      row: number;
      code: string;
      message: string;
    }> | null>(),
    createdAt: createdAt(),
  },
  (table) => [
    // Single-tenant boundary: every list query filters by organizationId and
    // orders by createdAt desc. This composite index covers both.
    index("import_job_logs_org_created_at_idx").on(
      table.organizationId,
      table.createdAt,
    ),
  ],
);

export const auditLogs = pgTable(
  "audit_logs",
  {
    id: id(),
    organizationId: organizationId().references(() => organizations.id),
    actorId: text("actor_id").notNull(),
    action: text("action").notNull(),
    targetType: text("target_type").notNull(),
    targetId: text("target_id").notNull(),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    createdAt: createdAt(),
  },
  (table) => [
    index("audit_logs_org_created_at_idx").on(
      table.organizationId,
      table.createdAt,
    ),
  ],
);

/**
 * Client events table — observational telemetry reported by the browser
 * (frontend logger, future exam runtime / proctor instrumentation).
 *
 * Deliberately separate from `auditLogs`: audit logs are compliance records
 * of admin/actor actions; client events are best-effort frontend
 * observability. The single-tenant boundary is enforced via `organizationId`
 * on every row, populated server-side from the authenticated context.
 *
 * `userId` is nullable so anonymous-but-authenticated-edge events can still
 * be recorded; `receivedAt` is server time and the source of truth for
 * ordering, while `occurredAt` is the client-reported instant.
 */
export const clientEvents = pgTable(
  "client_events",
  {
    id: id(),
    organizationId: organizationId().references(() => organizations.id),
    userId: text("user_id"),
    attemptId: text("attempt_id"),
    examId: text("exam_id"),
    questionId: text("question_id"),
    kind: text("kind").notNull(),
    level: text("level").notNull(),
    name: text("name").notNull(),
    route: text("route"),
    occurredAt: timestamp("occurred_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    receivedAt: timestamp("received_at", {
      withTimezone: true,
      mode: "date",
    })
      .defaultNow()
      .notNull(),
    clientSessionId: text("client_session_id"),
    // #863: optional client-generated idempotency key. NULL for legacy
    // clients (NULLs are distinct, so they never conflict). The unique
    // index below carries the authenticated (org, user) boundary — an
    // eventId alone proves nothing and must never dedupe across users.
    eventId: text("event_id"),
    metadata: jsonb("metadata")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    userAgent: text("user_agent"),
  },
  (table) => [
    index("client_events_org_received_at_idx").on(
      table.organizationId,
      table.receivedAt,
    ),
    index("client_events_org_kind_received_at_idx").on(
      table.organizationId,
      table.kind,
      table.receivedAt,
    ),
    index("client_events_org_attempt_received_at_idx").on(
      table.organizationId,
      table.attemptId,
      table.receivedAt,
    ),
    index("client_events_org_exam_received_at_idx").on(
      table.organizationId,
      table.examId,
      table.receivedAt,
    ),
    index("client_events_org_name_received_at_idx").on(
      table.organizationId,
      table.name,
      table.receivedAt,
    ),
    // #863 idempotency: one row per (org, user, eventId). Legacy rows
    // (NULL event_id) are outside the constraint — PostgreSQL treats NULLs
    // as distinct in unique indexes by default. Route writes always supply
    // user_id from ctx.actorId, so a NULL-user row can never be produced by
    // the ingestion path (and would not dedupe if one were synthesized).
    uniqueIndex("client_events_org_user_event_id_uidx").on(
      table.organizationId,
      table.userId,
      table.eventId,
    ),
  ],
);

/**
 * Email outbox — a durable PostgreSQL-backed queue for email delivery.
 *
 * The outbox pattern: business transactions only INSERT rows here; the
 * in-process loop plugin (`emailOutboxLoop`) claims due rows and sends
 * them via an `EmailSender`. SMTP delivery happens asynchronously after
 * commit, so delivery failure can never roll back a committed business
 * fact. The required outbox INSERT itself is part of the owning business
 * transaction, and its failure rolls the business fact back with it
 * (ADR-011 §17).
 *
 * Status lifecycle:
 *   pending -> processing -> sent (terminal)
 *                         -> retry_wait -> processing (on next_attempt_at due)
 *                         -> dead (terminal)
 *   processing -> pending (abandoned-lock recovery)
 *
 * `next_attempt_at` is null for first-attempt rows and for terminal (`sent`/
 * `dead`) rows; it is set on retry-scheduled rows using exponential backoff.
 */
export const emailOutbox = pgTable(
  "email_outbox",
  {
    id: id(),
    organizationId: organizationId().references(() => organizations.id),
    type: text("type").$type<EmailType>().notNull(),
    recipientEmail: text("recipient_email").notNull(),
    subject: text("subject").notNull(),
    bodyText: text("body_text").notNull(),
    bodyHtml: text("body_html"),
    status: text("status").$type<EmailOutboxStatus>().notNull(),
    attemptCount: integer("attempt_count").notNull(),
    maxAttempts: integer("max_attempts").notNull(),
    lockedAt: timestamp("locked_at", { withTimezone: true, mode: "date" }),
    lockedBy: text("locked_by"),
    providerMessageId: text("provider_message_id"),
    dedupeKey: text("dedupe_key"),
    lastError: text("last_error"),
    nextAttemptAt: timestamp("next_attempt_at", {
      withTimezone: true,
      mode: "date",
    }),
    sentAt: timestamp("sent_at", {
      withTimezone: true,
      mode: "date",
    }),
    /**
     * Optional link to the Inbox notification that triggered this Email.
     * Identity-flow Emails (staff invitation, password reset) keep this null;
     * operational Emails (result_published -> grade_notification) set it so
     * an Email can be traced back to its Inbox row.
     */
    notificationId: text("notification_id").references(() => notifications.id),
    /**
     * Optional recipient user link, independent of `recipient_email`. Lets a
     * future recipient-scoped query join without resolving through the
     * notification. Nullable for identity-flow Emails with no user binding.
     */
    recipientUserId: text("recipient_user_id").references(() => users.id),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    // Worker's primary query: due pending/retry_wait rows, oldest first, within an org.
    index("email_outbox_org_status_retry_idx").on(
      table.organizationId,
      table.status,
      table.nextAttemptAt,
    ),
    index("email_outbox_org_created_at_idx").on(
      table.organizationId,
      table.createdAt,
    ),
    // Recovery query: abandoned processing rows (locked_at cutoff).
    index("email_outbox_org_status_locked_at_idx").on(
      table.organizationId,
      table.status,
      table.lockedAt,
    ),
    // Dedupe: only one non-null dedupe key per org across the full lifecycle.
    uniqueIndex("email_outbox_org_dedupe_key_unique")
      .on(table.organizationId, table.dedupeKey)
      .where(sql`"dedupe_key" IS NOT NULL`),
    // State machine CHECK constraints (database backstop).
    check(
      "email_outbox_status_check",
      sql`${table.status} IN ('pending','processing','retry_wait','sent','dead')`,
    ),
    check("email_outbox_attempt_count_check", sql`${table.attemptCount} >= 0`),
    check("email_outbox_max_attempts_check", sql`${table.maxAttempts} >= 1`),
    check(
      "email_outbox_processing_must_have_lock",
      sql`
      (${table.status} <> 'processing') OR (${table.lockedAt} IS NOT NULL AND ${table.lockedBy} IS NOT NULL)
    `,
    ),
    check(
      "email_outbox_retry_wait_must_have_next",
      sql`
      (${table.status} <> 'retry_wait') OR (${table.nextAttemptAt} IS NOT NULL)
    `,
    ),
    check(
      "email_outbox_sent_must_have_sent_at",
      sql`
      (${table.status} <> 'sent') OR (${table.sentAt} IS NOT NULL)
    `,
    ),
    check(
      "email_outbox_dead_must_have_error",
      sql`
      (${table.status} <> 'dead') OR (${table.lastError} IS NOT NULL)
    `,
    ),
    check(
      "email_outbox_non_processing_no_lock",
      sql`
      (${table.status} = 'processing') OR (${table.lockedAt} IS NULL AND ${table.lockedBy} IS NULL)
    `,
    ),
  ],
);

/**
 * Worker heartbeats — PostgreSQL-backed liveness for background worker
 * processes. The email worker updates its heartbeat after each
 * successful poll cycle. The API diagnostics surface reads these records
 * to determine worker liveness without process-local shared state, HTTP
 * RPC, or Redis.
 */
export const workerHeartbeats = pgTable(
  "worker_heartbeats",
  {
    id: id(),
    workerName: text("worker_name").notNull(),
    workerInstanceId: text("worker_instance_id").notNull(),
    lastPollAt: timestamp("last_poll_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    lastSuccessAt: timestamp("last_success_at", {
      withTimezone: true,
      mode: "date",
    }),
    lastErrorAt: timestamp("last_error_at", {
      withTimezone: true,
      mode: "date",
    }),
    lastError: text("last_error"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("worker_heartbeats_instance_uk").on(table.workerInstanceId),
    index("worker_heartbeats_name_instance_idx").on(
      table.workerName,
      table.workerInstanceId,
    ),
    index("worker_heartbeats_last_poll_at_idx").on(
      table.workerName,
      table.lastPollAt,
    ),
  ],
);

/**
 * Roles assignable to a user via the role-assignment surface. `System` is
 * excluded (synthetic, non-assignable) and there is no `SuperAdmin` role.
 * This tuple is the executable authority; `AssignableRoleSchema`
 * (@exam/contracts) and the table-level CHECK are its mirrors. ADR-017 D2
 * (amending ADR-010) adds `Maintainer` — the application-side System
 * Operations Owner preset (operational observation only).
 */
export const ASSIGNABLE_ROLES = [
  "Admin",
  "Teacher",
  "Proctor",
  "Grader",
  "Candidate",
  "Maintainer",
] as const;
// NOTE: AssignableRole is also defined in @exam/contracts (AssignableRoleSchema).
// The two are structurally identical by design — db cannot depend on contracts
// (dependency layering), so both stay. Keep them in sync when editing.
export type AssignableRole = (typeof ASSIGNABLE_ROLES)[number];

/**
 * User role assignments. Multi-role: a user may hold several role
 * rows per organization, exactly one of which is the primary active role.
 * `users.role` is kept in sync with the primary active assignment as a
 * COMPATIBILITY cache. The primary-uniqueness rule (≤1 primary active per
 * user/org) is enforced BOTH at the application layer (userRoleAssignmentRepo
 * `assign` / `assignWithinTransaction` / `ensurePrimaryAssignment`
 * transactional demotion) AND by the
 * `user_role_assignments_active_primary_unique` partial unique index, on which
 * the runtime assignment authority also fail-closes. The table-level check
 * constrains `role` to the assignable set as a direct-write guard.
 */
export const userRoleAssignments = pgTable(
  "user_role_assignments",
  {
    id: id(),
    organizationId: organizationId().references(() => organizations.id),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role").notNull().$type<AssignableRole>(),
    isPrimary: boolean("is_primary").notNull().default(false),
    isActive: boolean("is_active").notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("user_role_assignments_org_user_role_unique").on(
      table.organizationId,
      table.userId,
      table.role,
    ),
    // DB-level backstop for the ≤1 active-primary-per-(org,user)
    // invariant. The app layer demotes prior primaries transactionally; this
    // partial unique index makes concurrent-insert corruption reject at the DB
    // (23505) rather than only fail-closed in the resolver.
    uniqueIndex("user_role_assignments_active_primary_unique")
      .on(table.organizationId, table.userId)
      .where(sql`is_primary = true AND is_active = true`),
    check(
      "user_role_assignments_role_check",
      sql`${table.role} IN ('Admin', 'Teacher', 'Proctor', 'Grader', 'Candidate', 'Maintainer')`,
    ),
  ],
);

/**
 * Notification Inbox — the first-class PostgreSQL Inbox surface.
 *
 * The Inbox is the authoritative in-product notification channel. It is
 * scoped per (organization, recipient user) and supports stable list
 * ordering, unread count, mark-read, and idempotent fan-out via a recipient-
 * scoped dedupe key. Email outbox rows link back to a notification via
 * `email_outbox.notification_id`.
 *
 * Written types are exactly the ones with operational wiring in the
 * notification policy/dispatch surface (see `NOTIFICATION_TYPES` in
 * @exam/domain). Every notification is actionable (action_path NOT NULL); a
 * future informational type without a navigation target must introduce an
 * explicit migration + contract change. The schema intentionally does NOT
 * carry severity / resource_type / resource_id / archived_at / invalidated_at
 * columns — they have no reader or writer.
 */
export const notifications = pgTable(
  "notifications",
  {
    id: id(),
    organizationId: organizationId().references(() => organizations.id),
    recipientUserId: text("recipient_user_id")
      .notNull()
      .references(() => users.id),
    type: text("type").notNull().$type<NotificationType>(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    actionPath: text("action_path").notNull(),
    createdAt: createdAt(),
    readAt: timestamp("read_at", { withTimezone: true, mode: "date" }),
    dedupeKey: text("dedupe_key"),
  },
  (table) => [
    // Stable Inbox list order: org + recipient + newest first, id as tiebreak.
    index("notifications_org_recipient_created_at_id_idx").on(
      table.organizationId,
      table.recipientUserId,
      table.createdAt,
      table.id,
    ),
    // Unread count query: org + recipient + read_at (null = unread).
    index("notifications_org_recipient_read_at_idx").on(
      table.organizationId,
      table.recipientUserId,
      table.readAt,
    ),
    // Idempotent fan-out: at most one row per (org, recipient, dedupe_key)
    // across the lifetime of a notification. NULL keys are unrestricted.
    uniqueIndex("notifications_org_recipient_dedupe_key_unique")
      .on(table.organizationId, table.recipientUserId, table.dedupeKey)
      .where(sql`"dedupe_key" IS NOT NULL`),
  ],
);

// ── Exam Incident Tables (ADR-014) ──────────────────────────────────

/**
 * Exam incidents — durable operational case records.
 * ADR-014: orthogonal state dimension alongside Attempt lifecycle.
 */
export const examIncidents = pgTable(
  "exam_incidents",
  {
    id: uuid("id").primaryKey(),
    organizationId: organizationId().references(() => organizations.id),
    examId: text("exam_id")
      .notNull()
      .references(() => exams.id),
    attemptId: text("attempt_id"),
    candidateId: text("candidate_id").references(() => candidateProfiles.id),
    type: text("type").notNull(),
    severity: text("severity").notNull().default("info"),
    status: text("status").notNull().default("open"),
    occurredAt: timestamp("occurred_at", { withTimezone: true, mode: "date" }),
    description: text("description").notNull(),
    resolutionSummary: text("resolution_summary"),
    resolvedAt: timestamp("resolved_at", { withTimezone: true, mode: "date" }),
    resolvedBy: text("resolved_by"),
    reportedBy: text("reported_by").notNull(),
    version: integer("version").notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("exam_incidents_org_id_unique").on(
      table.organizationId,
      table.id,
    ),
    index("exam_incidents_org_attempt_idx").on(
      table.organizationId,
      table.attemptId,
    ),
    index("exam_incidents_org_exam_status_idx").on(
      table.organizationId,
      table.examId,
      table.status,
    ),
    // Org-wide Recovery Queue ordering `(created_at DESC, id DESC)` — the
    // default page and the keyset-cursor page both scan this index
    // (PostgreSQL B-tree supports backward scans).
    index("exam_incidents_org_created_at_id_idx").on(
      table.organizationId,
      table.createdAt,
      table.id,
    ),
    index("exam_incidents_active_status_idx")
      .on(table.organizationId, table.status)
      .where(sql`${table.status} IN ('open', 'investigating')`),
    check(
      "exam_incidents_type_check",
      sql`${table.type} IN ('network_interruption','device_failure','power_failure','candidate_unable_to_continue','suspected_misconduct','operator_error','system_outage','environmental_disruption','other')`,
    ),
    check(
      "exam_incidents_severity_check",
      sql`${table.severity} IN ('info','minor','major','critical')`,
    ),
    check(
      "exam_incidents_status_check",
      sql`${table.status} IN ('open','investigating','resolved','dismissed')`,
    ),
    check(
      "exam_incidents_description_check",
      sql`length(btrim(${table.description})) BETWEEN 1 AND 1000`,
    ),
    check(
      "exam_incidents_resolution_summary_check",
      sql`${table.resolutionSummary} IS NULL OR length(btrim(${table.resolutionSummary})) BETWEEN 1 AND 1000`,
    ),
    check("exam_incidents_version_check", sql`${table.version} >= 1`),
    // Composite FK to exam_attempts when attempt_id is set
    foreignKey({
      columns: [table.organizationId, table.attemptId],
      foreignColumns: [examAttempts.organizationId, examAttempts.id],
      name: "exam_incidents_org_attempt_fk",
    }),
  ],
);

/**
 * Exam incident events — append-only event history.
 * `event_sequence` (BIGINT GENERATED ALWAYS AS IDENTITY) is the sole ordering authority.
 */
export const examIncidentEvents = pgTable(
  "exam_incident_events",
  {
    id: uuid("id").primaryKey(),
    organizationId: organizationId().references(() => organizations.id),
    incidentId: uuid("incident_id").notNull(),
    eventSequence: bigint("event_sequence", {
      mode: "number",
    }).generatedAlwaysAsIdentity(),
    eventType: text("event_type").notNull(),
    commandType: text("command_type").notNull(),
    operationId: uuid("operation_id").notNull(),
    actorId: text("actor_id"),
    beforeVersion: integer("before_version").notNull(),
    afterVersion: integer("after_version").notNull(),
    payload: jsonb("payload").notNull().default({}),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex("exam_incident_events_org_operation_unique").on(
      table.organizationId,
      table.operationId,
    ),
    index("exam_incident_events_incident_sequence_idx").on(
      table.incidentId,
      table.eventSequence,
    ),
    check(
      "exam_incident_events_event_type_check",
      sql`${table.eventType} IN ('incident_created','investigation_started','note_added','severity_changed','incident_resolved','incident_dismissed','action_linked','attempt_linked','interruption_linked')`,
    ),
    check(
      "exam_incident_events_version_check",
      sql`${table.beforeVersion} >= 0 AND ${table.afterVersion} >= 0`,
    ),
    foreignKey({
      columns: [table.organizationId, table.incidentId],
      foreignColumns: [examIncidents.organizationId, examIncidents.id],
      name: "exam_incident_events_incident_fk",
    }),
  ],
);

/**
 * Exam incident actions — links to separately authoritative operator actions.
 * action_type ∈ {time_grant, force_submit} (misconduct_mark deferred).
 */
export const examIncidentActions = pgTable(
  "exam_incident_actions",
  {
    id: uuid("id").primaryKey(),
    organizationId: organizationId().references(() => organizations.id),
    incidentId: uuid("incident_id").notNull(),
    actionType: text("action_type").notNull(),
    actionId: text("action_id").notNull(),
    attemptId: text("attempt_id").notNull(),
    actorId: text("actor_id"),
    linkedAt: timestamp("linked_at", { withTimezone: true, mode: "date" })
      .defaultNow()
      .notNull(),
    operationId: uuid("operation_id").notNull(),
  },
  (table) => [
    uniqueIndex("exam_incident_actions_org_action_unique").on(
      table.organizationId,
      table.actionType,
      table.actionId,
    ),
    // operationId idempotency lookup: (organization_id, operation_id) — the
    // tenant predicate is part of the query, so a bare (operation_id) index
    // would not cover it.
    index("exam_incident_actions_org_operation_idx").on(
      table.organizationId,
      table.operationId,
    ),
    index("exam_incident_actions_incident_idx").on(table.incidentId),
    check(
      "exam_incident_actions_action_type_check",
      sql`${table.actionType} IN ('time_grant', 'force_submit')`,
    ),
    foreignKey({
      columns: [table.organizationId, table.incidentId],
      foreignColumns: [examIncidents.organizationId, examIncidents.id],
      name: "exam_incident_actions_incident_fk",
    }),
    foreignKey({
      columns: [table.organizationId, table.attemptId],
      foreignColumns: [examAttempts.organizationId, examAttempts.id],
      name: "exam_incident_actions_attempt_fk",
    }),
  ],
);

/**
 * Exam incident attempts — affected-attempt membership for exam-wide incidents.
 * Only allowed when incident.attemptId IS NULL (anchor exclusivity).
 */
export const examIncidentAttempts = pgTable(
  "exam_incident_attempts",
  {
    id: uuid("id").primaryKey(),
    organizationId: organizationId().references(() => organizations.id),
    incidentId: uuid("incident_id").notNull(),
    attemptId: text("attempt_id").notNull(),
    relationshipType: text("relationship_type").notNull(),
    linkedAt: timestamp("linked_at", { withTimezone: true, mode: "date" })
      .defaultNow()
      .notNull(),
    linkedBy: text("linked_by").notNull(),
    operationId: uuid("operation_id").notNull(),
  },
  (table) => [
    uniqueIndex("exam_incident_attempts_incident_attempt_unique").on(
      table.incidentId,
      table.attemptId,
    ),
    // operationId idempotency lookup: (organization_id, operation_id) — the
    // tenant predicate is part of the query, so a bare (operation_id) index
    // would not cover it.
    index("exam_incident_attempts_org_operation_idx").on(
      table.organizationId,
      table.operationId,
    ),
    check(
      "exam_incident_attempts_relationship_type_check",
      sql`${table.relationshipType} IN ('affected', 'referenced')`,
    ),
    foreignKey({
      columns: [table.organizationId, table.incidentId],
      foreignColumns: [examIncidents.organizationId, examIncidents.id],
      name: "exam_incident_attempts_incident_fk",
    }),
    foreignKey({
      columns: [table.organizationId, table.attemptId],
      foreignColumns: [examAttempts.organizationId, examAttempts.id],
      name: "exam_incident_attempts_attempt_fk",
    }),
  ],
);

/**
 * Exam incident interruption links — evidence links to interruption episodes.
 * The interruption ledger remains authoritative for compensated time.
 */
export const examIncidentInterruptionLinks = pgTable(
  "exam_incident_interruption_links",
  {
    id: uuid("id").primaryKey(),
    organizationId: organizationId().references(() => organizations.id),
    incidentId: uuid("incident_id").notNull(),
    attemptId: text("attempt_id").notNull(),
    interruptionId: uuid("interruption_id").notNull(),
    linkedAt: timestamp("linked_at", { withTimezone: true, mode: "date" })
      .defaultNow()
      .notNull(),
    linkedBy: text("linked_by").notNull(),
    operationId: uuid("operation_id").notNull(),
  },
  (table) => [
    uniqueIndex(
      "exam_incident_interruption_links_incident_interruption_unique",
    ).on(table.incidentId, table.interruptionId),
    // operationId idempotency lookup: (organization_id, operation_id) — the
    // tenant predicate is part of the query, so a bare (operation_id) index
    // would not cover it.
    index("exam_incident_interruption_links_org_operation_idx").on(
      table.organizationId,
      table.operationId,
    ),
    foreignKey({
      columns: [table.organizationId, table.incidentId],
      foreignColumns: [examIncidents.organizationId, examIncidents.id],
      name: "exam_incident_interruption_links_incident_fk",
    }),
    foreignKey({
      columns: [table.organizationId, table.attemptId, table.interruptionId],
      foreignColumns: [
        attemptInterruptions.organizationId,
        attemptInterruptions.attemptId,
        attemptInterruptions.id,
      ],
      name: "exam_incident_interruption_links_interruption_fk",
    }),
  ],
);

// ── Proctor-to-Exam Assignment Tables (ADR-015) ───────────────────

/**
 * Proctor-to-Exam assignment episodes (ADR-015 §4.1) — current state rows.
 * At most one ACTIVE episode per (organization, exam, proctor) (partial
 * unique); revoked episodes remain as history. No operation_id / reason_code
 * columns on this row — operationId lives on the events table; reasonCode
 * lives only inside the event's canonical_payload (single source of truth).
 */
export const examProctorAssignments = pgTable(
  "exam_proctor_assignments",
  {
    id: id(),
    // organizationId / user FKs are declared as explicit named foreign keys
    // below (the drizzle-generated names exceed PostgreSQL's 63-char
    // identifier limit for this table's longer name).
    organizationId: text("organization_id").notNull(),
    examId: text("exam_id").notNull(),
    proctorUserId: text("proctor_user_id").notNull(),
    status: text("status").notNull().default("active"),
    assignedBy: text("assigned_by").notNull(),
    assignedAt: timestamp("assigned_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    revokedBy: text("revoked_by"),
    revokedAt: timestamp("revoked_at", { withTimezone: true, mode: "date" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    // Composite-FK target for the events table (ADR-015 §4.1).
    uniqueIndex("exam_proctor_assignments_org_id_unique").on(
      table.organizationId,
      table.id,
    ),
    // The one-active-episode arbiter (ADR-015 §7).
    uniqueIndex("exam_proctor_assignments_active_unique")
      .on(table.organizationId, table.examId, table.proctorUserId)
      .where(sql`${table.status} = 'active'`),
    // listExamProctors (ADR-015 §4.1).
    index("exam_proctor_assignments_org_exam_status_idx").on(
      table.organizationId,
      table.examId,
      table.status,
    ),
    // listProctorExams (ADR-015 §4.1).
    index("exam_proctor_assignments_org_proctor_status_idx").on(
      table.organizationId,
      table.proctorUserId,
      table.status,
    ),
    // Revoke-target episode resolution: active if present, else most-recent
    // revoked by (revoked_at DESC, id DESC) (ADR-015 §6).
    index("exam_proctor_assignments_revoke_target_idx").on(
      table.organizationId,
      table.examId,
      table.proctorUserId,
      table.status,
      sql`${table.revokedAt} DESC`,
      sql`${table.id} DESC`,
    ),
    check(
      "exam_proctor_assignments_status_check",
      sql`${table.status} IN ('active', 'revoked')`,
    ),
    check(
      "exam_proctor_assignments_revocation_shape_check",
      sql`
        (
          ${table.status} = 'active'
          AND ${table.revokedAt} IS NULL
          AND ${table.revokedBy} IS NULL
        )
        OR
        (
          ${table.status} = 'revoked'
          AND ${table.revokedAt} IS NOT NULL
          AND ${table.revokedBy} IS NOT NULL
        )
      `,
    ),
    foreignKey({
      columns: [table.organizationId],
      foreignColumns: [organizations.id],
      name: "exam_proctor_assignments_org_fk",
    }),
    foreignKey({
      columns: [table.proctorUserId],
      foreignColumns: [users.id],
      name: "exam_proctor_assignments_proctor_user_fk",
    }),
    foreignKey({
      columns: [table.assignedBy],
      foreignColumns: [users.id],
      name: "exam_proctor_assignments_assigned_by_fk",
    }),
    foreignKey({
      columns: [table.revokedBy],
      foreignColumns: [users.id],
      name: "exam_proctor_assignments_revoked_by_fk",
    }),
    // Composite FK to exams(organization_id, id) — requires the
    // exams_org_id_unique index added above (ADR-015 §4.1 / §15).
    foreignKey({
      columns: [table.organizationId, table.examId],
      foreignColumns: [exams.organizationId, exams.id],
      name: "exam_proctor_assignments_exam_fk",
    }),
  ],
);

/**
 * Teacher-to-Course assignments — the scoped-authority carrier
 * for Teacher@Course. Episode semantics mirror exam_proctor_assignments
 * (monotonic active → revoked, one-active-per-triple partial unique) WITHOUT
 * the operation-receipt machinery: course assignment is an Admin
 * configuration surface with no live-exam race, so deterministic outcome
 * contracts (assign-active → no_change; revoke-missing → 404) replace the
 * idempotent operation replay path.
 *
 * Authority semantics: an ACTIVE row here is necessary but NOT sufficient —
 * the assigned user must also hold an active Teacher role assignment
 * (`user_role_assignments`). The row alone grants zero capabilities.
 */
export const teacherCourseAssignments = pgTable(
  "teacher_course_assignments",
  {
    id: id(),
    // organizationId / user FKs are declared as explicit named foreign keys
    // below (same convention as exam_proctor_assignments).
    organizationId: text("organization_id").notNull(),
    teacherUserId: text("teacher_user_id").notNull(),
    courseId: text("course_id").notNull(),
    status: text("status").notNull().default("active"),
    assignedBy: text("assigned_by").notNull(),
    assignedAt: timestamp("assigned_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    revokedBy: text("revoked_by"),
    revokedAt: timestamp("revoked_at", { withTimezone: true, mode: "date" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    // Composite-FK target for consistency with the episode pattern.
    uniqueIndex("teacher_course_assignments_org_id_unique").on(
      table.organizationId,
      table.id,
    ),
    // The one-active-episode arbiter: at most one active assignment per
    // (organization, teacher, course).
    uniqueIndex("teacher_course_assignments_active_unique")
      .on(table.organizationId, table.teacherUserId, table.courseId)
      .where(sql`${table.status} = 'active'`),
    // listByTeacher (assignment API + scope resolution).
    index("teacher_course_assignments_org_teacher_status_idx").on(
      table.organizationId,
      table.teacherUserId,
      table.status,
    ),
    // listByCourse (reverse assignment surface, if needed).
    index("teacher_course_assignments_org_course_status_idx").on(
      table.organizationId,
      table.courseId,
      table.status,
    ),
    check(
      "teacher_course_assignments_status_check",
      sql`${table.status} IN ('active', 'revoked')`,
    ),
    check(
      "teacher_course_assignments_revocation_shape_check",
      sql`
        (
          ${table.status} = 'active'
          AND ${table.revokedAt} IS NULL
          AND ${table.revokedBy} IS NULL
        )
        OR
        (
          ${table.status} = 'revoked'
          AND ${table.revokedAt} IS NOT NULL
          AND ${table.revokedBy} IS NOT NULL
        )
      `,
    ),
    foreignKey({
      columns: [table.organizationId],
      foreignColumns: [organizations.id],
      name: "teacher_course_assignments_org_fk",
    }),
    foreignKey({
      columns: [table.teacherUserId],
      foreignColumns: [users.id],
      name: "teacher_course_assignments_teacher_user_fk",
    }),
    foreignKey({
      columns: [table.assignedBy],
      foreignColumns: [users.id],
      name: "teacher_course_assignments_assigned_by_fk",
    }),
    foreignKey({
      columns: [table.revokedBy],
      foreignColumns: [users.id],
      name: "teacher_course_assignments_revoked_by_fk",
    }),
    // Composite FK to courses(organization_id, id) — requires the
    // courses_org_id_unique index added above.
    foreignKey({
      columns: [table.organizationId, table.courseId],
      foreignColumns: [courses.organizationId, courses.id],
      name: "teacher_course_assignments_course_fk",
    }),
  ],
);

export const graderExamAssignments = pgTable(
  "grader_exam_assignments",
  {
    id: id(),
    // organizationId / user FKs are declared as explicit named foreign keys
    // below (same convention as teacher_course_assignments).
    organizationId: text("organization_id").notNull(),
    graderUserId: text("grader_user_id").notNull(),
    examId: text("exam_id").notNull(),
    status: text("status").notNull().default("active"),
    assignedBy: text("assigned_by").notNull(),
    assignedAt: timestamp("assigned_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    revokedBy: text("revoked_by"),
    revokedAt: timestamp("revoked_at", { withTimezone: true, mode: "date" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    // Composite-FK target for consistency with the episode pattern.
    uniqueIndex("grader_exam_assignments_org_id_unique").on(
      table.organizationId,
      table.id,
    ),
    // The one-active-episode arbiter: at most one active assignment per
    // (organization, grader, exam).
    uniqueIndex("grader_exam_assignments_active_unique")
      .on(table.organizationId, table.graderUserId, table.examId)
      .where(sql`${table.status} = 'active'`),
    // listByGrader (assignment API + scope resolution).
    index("grader_exam_assignments_org_grader_status_idx").on(
      table.organizationId,
      table.graderUserId,
      table.status,
    ),
    // listByExam (reverse assignment surface, if needed).
    index("grader_exam_assignments_org_exam_status_idx").on(
      table.organizationId,
      table.examId,
      table.status,
    ),
    check(
      "grader_exam_assignments_status_check",
      sql`${table.status} IN ('active', 'revoked')`,
    ),
    check(
      "grader_exam_assignments_revocation_shape_check",
      sql`
        (
          ${table.status} = 'active'
          AND ${table.revokedAt} IS NULL
          AND ${table.revokedBy} IS NULL
        )
        OR
        (
          ${table.status} = 'revoked'
          AND ${table.revokedAt} IS NOT NULL
          AND ${table.revokedBy} IS NOT NULL
        )
      `,
    ),
    foreignKey({
      columns: [table.organizationId],
      foreignColumns: [organizations.id],
      name: "grader_exam_assignments_org_fk",
    }),
    foreignKey({
      columns: [table.graderUserId],
      foreignColumns: [users.id],
      name: "grader_exam_assignments_grader_user_fk",
    }),
    foreignKey({
      columns: [table.assignedBy],
      foreignColumns: [users.id],
      name: "grader_exam_assignments_assigned_by_fk",
    }),
    foreignKey({
      columns: [table.revokedBy],
      foreignColumns: [users.id],
      name: "grader_exam_assignments_revoked_by_fk",
    }),
    // Composite FK to exams(organization_id, id) — exams_org_id_unique
    // already exists.
    foreignKey({
      columns: [table.organizationId, table.examId],
      foreignColumns: [exams.organizationId, exams.id],
      name: "grader_exam_assignments_exam_fk",
    }),
  ],
);

/**
 * Proctor-to-Exam assignment events — append-only command receipts
 * (ADR-015 §4.2). `UNIQUE (organization_id, operation_id)` is the sole
 * idempotency arbiter (NOT audit_logs). `assignment_id` is NOT NULL: every
 * event acquires its episode id in the same transaction that creates or
 * resolves the episode. `actor_id` is NOT NULL — assign/revoke are human
 * Admin commands; there is no anonymous actor path.
 */
export const examProctorAssignmentEvents = pgTable(
  "exam_proctor_assignment_events",
  {
    id: uuid("id").primaryKey(),
    // Explicit named FK below (generated name exceeds PG identifier limit).
    organizationId: text("organization_id").notNull(),
    assignmentId: text("assignment_id").notNull(),
    commandType: text("command_type").notNull(),
    operationId: uuid("operation_id").notNull(),
    canonicalPayload: jsonb("canonical_payload").notNull(),
    outcome: text("outcome").notNull(),
    actorId: text("actor_id").notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    // The idempotency arbiter (ADR-015 §4.2 / §7).
    uniqueIndex("exam_proctor_assignment_events_org_operation_unique").on(
      table.organizationId,
      table.operationId,
    ),
    index("exam_proctor_assignment_events_assignment_idx").on(
      table.organizationId,
      table.assignmentId,
      table.createdAt,
    ),
    check(
      "exam_proctor_assignment_events_command_type_check",
      sql`${table.commandType} IN ('assign', 'revoke')`,
    ),
    check(
      "exam_proctor_assignment_events_outcome_check",
      sql`${table.outcome} IN ('applied', 'no_change')`,
    ),
    foreignKey({
      columns: [table.organizationId],
      foreignColumns: [organizations.id],
      name: "exam_proctor_assignment_events_org_fk",
    }),
    foreignKey({
      columns: [table.actorId],
      foreignColumns: [users.id],
      name: "exam_proctor_assignment_events_actor_fk",
    }),
    foreignKey({
      columns: [table.organizationId, table.assignmentId],
      foreignColumns: [
        examProctorAssignments.organizationId,
        examProctorAssignments.id,
      ],
      name: "exam_proctor_assignment_events_assignment_fk",
    }),
  ],
);

/**
 * Durable attempt command receipt.
 *
 * One shared append-only table for the two dangerous Attempt commands
 * (`force_submit`, `misconduct_mark`), arbitrated by the single
 * `UNIQUE (organization_id, operation_id)` constraint. That constraint is the
 * ONE cross-command idempotency arbiter: a force_submit and a misconduct_mark
 * carrying the same operationId within one organization cannot both insert.
 * operationId scope is PER ORGANIZATION (not per attempt, not per command).
 *
 * `requestPayload` is the canonical input (replay/conflict comparison input);
 * `resultPayload` is the immutable committed fact (returned verbatim on replay
 * — never re-derived from the live attempt). The persistent `outcome` column
 * is restricted to ('applied', 'no_change'); the HTTP layer may surface a
 * third wire disposition `idempotent_replay`, but it is NEVER written here and
 * NEVER mutates an existing receipt.
 *
 * Shape mirrors `exam_proctor_assignment_events` (canonical jsonb + outcome +
 * actor) and the unified-arbiter discipline of `exam_incident_events` (one
 * table, one UNIQUE(org, operation_id), many commandType values).
 */
export const attemptCommandReceipts = pgTable(
  "attempt_command_receipts",
  {
    id: uuid("id").primaryKey(),
    organizationId: text("organization_id").notNull(),
    attemptId: text("attempt_id").notNull(),
    operationId: uuid("operation_id").notNull(),
    commandType: text("command_type").notNull(),
    requestPayload: jsonb("request_payload").notNull(),
    resultPayload: jsonb("result_payload").notNull(),
    outcome: text("outcome").notNull(),
    actorId: text("actor_id").notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    // The idempotency arbiter (ADR-014 §9 / ADR-015 §4.2 / dangerous-command identity audit §4.5).
    uniqueIndex("attempt_command_receipts_org_operation_unique").on(
      table.organizationId,
      table.operationId,
    ),
    // PRIMARY per-attempt history index (audit §6.2 name + id tie-breaker):
    // serves the unfiltered listByAttempt ordering (created_at ASC, id ASC)
    // directly. The command-filtered listByAttempt gets its own index below —
    // a single index cannot cover both orderings (command_type sits between
    // attempt_id and created_at in the B-tree key).
    index("attempt_command_receipts_org_attempt_created_idx").on(
      table.organizationId,
      table.attemptId,
      table.createdAt,
      table.id,
    ),
    // Command-filtered history: (organization_id, attempt_id, command_type)
    // equality prefix + the same (created_at, id) ordering tail.
    index("attempt_command_receipts_org_attempt_command_created_idx").on(
      table.organizationId,
      table.attemptId,
      table.commandType,
      table.createdAt,
      table.id,
    ),
    check(
      "attempt_command_receipts_command_type_check",
      sql`${table.commandType} IN ('force_submit', 'misconduct_mark', 'lease_takeover')`,
    ),
    check(
      "attempt_command_receipts_outcome_check",
      sql`${table.outcome} IN ('applied', 'no_change')`,
    ),
    check(
      "attempt_command_receipts_request_payload_check",
      sql`jsonb_typeof(${table.requestPayload}) = 'object'`,
    ),
    check(
      "attempt_command_receipts_result_payload_check",
      sql`jsonb_typeof(${table.resultPayload}) = 'object'`,
    ),
    foreignKey({
      columns: [table.organizationId, table.attemptId],
      foreignColumns: [examAttempts.organizationId, examAttempts.id],
      name: "attempt_command_receipts_org_attempt_fk",
    }),
    foreignKey({
      columns: [table.organizationId],
      foreignColumns: [organizations.id],
      name: "attempt_command_receipts_org_fk",
    }),
    // Composite org+actor FK → users(organization_id, id) (target index:
    // users_org_id_unique). The identity graph is DB-enforced: an actor from
    // a DIFFERENT organization cannot be recorded on a receipt (overnight
    // hardening — the previous plain users(id) FK only proved existence).
    foreignKey({
      columns: [table.organizationId, table.actorId],
      foreignColumns: [users.organizationId, users.id],
      name: "attempt_command_receipts_actor_fk",
    }),
  ],
);

/**
 * Answer leases (ADR-030 D8, #645) — the post-auth session-holding factor
 * for single-device answering.
 *
 * OWNERSHIP/PROTOCOL:
 *   - `exam_attempts.lease_generation` is the CURRENT generation authority
 *     (it survives `revoke` with no active lease); a lease row records the
 *     generation it was minted at.
 *   - At most ONE active lease per attempt: the partial unique index on
 *     (organization_id, attempt_id) WHERE revoked_at IS NULL AND
 *     superseded_at IS NULL. Replacement supersedes the old row in the same
 *     transaction — the index is the DB arbiter.
 *   - `token_digest` is the hex SHA-256 of a 256-bit one-time token; the raw
 *     token exists only in the holder's HttpOnly + SameSite=Strict cookie (or
 *     an explicit kiosk header). It is never stored, logged, or returned in a
 *     response body/URL.
 *   - The active lease lives as long as the attempt; `expires_at` is a wide
 *     storage-hygiene bound — never a short TTL that could kick an answering
 *     candidate out. The short-TTL object is `attempt_lease_handoffs`.
 *   - Composite (organization_id, attempt_id) FK pins the org anchor.
 */
export const attemptLeases = pgTable(
  "attempt_leases",
  {
    id: uuid("id").primaryKey(),
    organizationId: organizationId(),
    attemptId: text("attempt_id").notNull(),
    generation: integer("generation").notNull(),
    holderKind: text("holder_kind").$type<AttemptLeaseHolderKind>().notNull(),
    holderSessionId: text("holder_session_id").notNull(),
    tokenDigest: text("token_digest").notNull(),
    issuedAt: timestamp("issued_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    expiresAt: timestamp("expires_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true, mode: "date" }),
    supersededAt: timestamp("superseded_at", {
      withTimezone: true,
      mode: "date",
    }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    // The at-most-one-active-lease invariant (partial unique).
    uniqueIndex("attempt_leases_org_attempt_active_unique")
      .on(table.organizationId, table.attemptId)
      .where(sql`${table.revokedAt} IS NULL AND ${table.supersededAt} IS NULL`),
    // One lease row per (attempt, generation): a retried mint cannot produce
    // two rows claiming the same generation.
    uniqueIndex("attempt_leases_org_attempt_generation_unique").on(
      table.organizationId,
      table.attemptId,
      table.generation,
    ),
    // Composite-FK target (claims/handoffs stay org-anchored).
    uniqueIndex("attempt_leases_org_id_unique").on(
      table.organizationId,
      table.id,
    ),
    index("attempt_leases_org_attempt_idx").on(
      table.organizationId,
      table.attemptId,
    ),
    check(
      "attempt_leases_token_digest_check",
      sql`char_length(${table.tokenDigest}) = 64`,
    ),
    check("attempt_leases_generation_check", sql`${table.generation} >= 0`),
    check(
      "attempt_leases_expiry_check",
      sql`${table.expiresAt} >= ${table.issuedAt}`,
    ),
    check(
      "attempt_leases_holder_kind_check",
      sql`${table.holderKind} IN ('account_session', 'admission_session')`,
    ),
    check(
      "attempt_leases_terminal_pair_check",
      sql`NOT (${table.revokedAt} IS NOT NULL AND ${table.supersededAt} IS NOT NULL)`,
    ),
    foreignKey({
      columns: [table.organizationId, table.attemptId],
      foreignColumns: [examAttempts.organizationId, examAttempts.id],
      name: "attempt_leases_org_attempt_fk",
    }),
    foreignKey({
      columns: [table.organizationId],
      foreignColumns: [organizations.id],
      name: "attempt_leases_org_fk",
    }),
  ],
);

/**
 * Operator-facing takeover requests (ADR-030 D8 step 1, #645).
 *
 * The new device calls takeover-request with its OWN authenticated session;
 * the server returns a short-lived request id binding (attempt, target
 * session). The operator console can display/transcribe that id, but the id
 * is NOT a bearer credential: it cannot redeem a handoff, cannot be used as a
 * lease, and confers no permission. The takeover command re-validates
 * capability + ownership independently; the handoff it mints is bound to the
 * SAME target session and is claimable only by that session.
 */
export const attemptLeaseTakeoverRequests = pgTable(
  "attempt_lease_takeover_requests",
  {
    id: uuid("id").primaryKey(),
    organizationId: organizationId(),
    attemptId: text("attempt_id").notNull(),
    targetSessionId: text("target_session_id").notNull(),
    expiresAt: timestamp("expires_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex("attempt_lease_takeover_requests_org_id_unique").on(
      table.organizationId,
      table.id,
    ),
    index("attempt_lease_takeover_requests_org_attempt_idx").on(
      table.organizationId,
      table.attemptId,
      table.createdAt,
      table.id,
    ),
    check(
      "attempt_lease_takeover_requests_expiry_check",
      sql`${table.expiresAt} >= ${table.createdAt}`,
    ),
    foreignKey({
      columns: [table.organizationId, table.attemptId],
      foreignColumns: [examAttempts.organizationId, examAttempts.id],
      name: "attempt_lease_takeover_requests_org_attempt_fk",
    }),
    foreignKey({
      columns: [table.organizationId],
      foreignColumns: [organizations.id],
      name: "attempt_lease_takeover_requests_org_fk",
    }),
  ],
);

/**
 * One-time lease handoffs (ADR-030 D8 step 2/3, #645).
 *
 * Created by the staff takeover transaction in the same commit that advances
 * `exam_attempts.lease_generation`; binds org + attempt + NEW generation +
 * operationId + the takeover request's target session. Short TTL (default
 * 300 s, server clock). The new device's claim CAS-consumes it once
 * (`consumed_at IS NULL AND expires_at > now`); a replay or a different
 * session is refused without consuming. The handoff is never returned to the
 * operator and never carries a token — the new lease token is minted at claim.
 *
 * `(organization_id, operation_id)` is unique: the same operationId cannot
 * mint a second handoff; `(organization_id, attempt_id, generation)` is
 * unique: one handoff per generation (the generation CAS already enforces at
 * most one advance; this is the DB backstop).
 */
export const attemptLeaseHandoffs = pgTable(
  "attempt_lease_handoffs",
  {
    id: uuid("id").primaryKey(),
    organizationId: organizationId(),
    attemptId: text("attempt_id").notNull(),
    requestId: uuid("request_id").notNull(),
    generation: integer("generation").notNull(),
    operationId: uuid("operation_id").notNull(),
    targetSessionId: text("target_session_id").notNull(),
    expiresAt: timestamp("expires_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true, mode: "date" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("attempt_lease_handoffs_org_operation_unique").on(
      table.organizationId,
      table.operationId,
    ),
    uniqueIndex("attempt_lease_handoffs_org_attempt_generation_unique").on(
      table.organizationId,
      table.attemptId,
      table.generation,
    ),
    index("attempt_lease_handoffs_org_attempt_request_idx").on(
      table.organizationId,
      table.attemptId,
      table.requestId,
    ),
    check(
      "attempt_lease_handoffs_generation_check",
      sql`${table.generation} >= 0`,
    ),
    foreignKey({
      columns: [table.organizationId, table.attemptId],
      foreignColumns: [examAttempts.organizationId, examAttempts.id],
      name: "attempt_lease_handoffs_org_attempt_fk",
    }),
    foreignKey({
      columns: [table.organizationId, table.requestId],
      foreignColumns: [
        attemptLeaseTakeoverRequests.organizationId,
        attemptLeaseTakeoverRequests.id,
      ],
      name: "attempt_lease_handoffs_request_fk",
    }),
    foreignKey({
      columns: [table.organizationId],
      foreignColumns: [organizations.id],
      name: "attempt_lease_handoffs_org_fk",
    }),
  ],
);

/**
 * SaveAnswer replay receipts (#669) — the idempotency state of the
 * answer save protocol, one immutable row per accepted
 * (attempt, question, clientSeq) replay key.
 *
 * INVARIANT (frozen replay semantics, rich-content-semantic-contract §12):
 * during the mutable lifetime of an Attempt an accepted clientSeq MUST NOT
 * silently become unknown. There is deliberately NO retention bound: no TTL,
 * no LRU, no window eviction. Rows survive past the attempt's terminal state;
 * removal happens only through the attempt cascade (no independent GC).
 *
 * Identity representation: `answer_identity` holds the sha256 hex of the
 * deterministic serialization of the D1-accepted canonical answer. It is the
 * storage representation of canonical identity, not its semantic definition
 * (structural identity after normalization stays the Rich authority).
 * Pre-D2 rows backfilled from the JSONB receipt history carry the legacy
 * payload in `legacy_answer` instead (bounded compatibility source; identity
 * is derived at read time and never written back) — exactly one of the two
 * representations is present per row (CHECK).
 *
 * The composite PK is the protocol invariant "one replay key → at most one
 * accepted canonical identity", enforced in the database, and doubles as the
 * O(1) replay-lookup index (org+attempt equality prefix).
 */
export const examAnswerSaveReceipts = pgTable(
  "exam_answer_save_receipts",
  {
    organizationId: text("organization_id").notNull(),
    attemptId: text("attempt_id").notNull(),
    questionId: text("question_id").notNull(),
    clientSeq: integer("client_seq").notNull(),
    answerIdentity: text("answer_identity"),
    legacyAnswer: jsonb("legacy_answer"),
    acceptedVersion: integer("accepted_version").notNull(),
    savedAt: timestamp("saved_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.organizationId,
        table.attemptId,
        table.questionId,
        table.clientSeq,
      ],
      name: "exam_answer_save_receipts_pk",
    }),
    check(
      "exam_answer_save_receipts_client_seq_check",
      sql`${table.clientSeq} >= 0`,
    ),
    check(
      "exam_answer_save_receipts_identity_repr_check",
      sql`(${table.answerIdentity} IS NOT NULL AND ${table.legacyAnswer} IS NULL)
        OR (${table.answerIdentity} IS NULL AND ${table.legacyAnswer} IS NOT NULL)`,
    ),
    // Receipts are protocol metadata of their attempt, not independent
    // evidence: they follow the attempt row's lifetime (cascade on delete),
    // unlike attempt_command_receipts which are audit-grade (no action).
    foreignKey({
      columns: [table.organizationId, table.attemptId],
      foreignColumns: [examAttempts.organizationId, examAttempts.id],
      name: "exam_answer_save_receipts_org_attempt_fk",
    }).onDelete("cascade"),
  ],
);

/**
 * Durable exam admission membership (requireQueue runtime).
 *
 * PROCESS MEMORY IS NOT PRODUCT STATE: admission authority lives only in this
 * table, never in process-local state. Each row is one admission membership;
 * lifecycle facts are timestamps, never a stored status enum:
 *
 *   waiting   = admitted_at IS NULL (not released by the batch schedule)
 *   admitted  = admitted_at NOT NULL AND consumed_at IS NULL
 *   consumed  = consumed_at NOT NULL (attempt started; consumed_attempt_id set)
 *   canceled  = terminal session.revoke outcome: the unconsumed membership is
 *               MOVED to `exam_admission_terminations` (same id, same
 *               organization/exam/candidate; ADR-030 D3 S2) and is never
 *               admitted or consumed afterwards.
 *
 * admitted_at is the MATERIALIZED admission fact — written once by the CAS in
 * reconcileAdmission on the candidate's first authoritative interaction after
 * their eligibility boundary, NOT the theoretical release instant:
 * disconnected candidates legitimately keep admitted_at NULL until they poll
 * or start; nothing may interpret it as an SLA/ordering/deadline authority.
 *
 * INVARIANT: at most one NON-CONSUMED membership per (organization, exam,
 * candidate) — the partial unique index carries it at the DB, not in
 * application code. The predicate is exactly `consumed_at IS NULL`: the
 * previous release (v0.0.17) infers this arbiter with its own
 * `ON CONFLICT ... WHERE consumed_at IS NULL`, so the R1 rollback window
 * requires this index shape (0053; pinned by
 * migrations/0053-r1-admission-write-compatibility.test.ts). Canceled rows
 * live in the archive table, so a re-join (retake flow, or re-queuing after a
 * revoked session) always inserts a fresh row.
 *
 * QUEUE ADMISSION IS NOT TIME AUTHORITY: joined_at is an ordering key and
 * the batch anchor; nothing in this table derives or alters exam/attempt
 * timing (deadlines stay engine-owned).
 */
export const examAdmissions = pgTable(
  "exam_admissions",
  {
    id: id(),
    organizationId: organizationId().references(() => organizations.id),
    examId: text("exam_id")
      .notNull()
      .references(() => exams.id),
    candidateId: text("candidate_id")
      .notNull()
      .references(() => candidateProfiles.id),
    joinedAt: timestamp("joined_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    admittedAt: timestamp("admitted_at", { withTimezone: true, mode: "date" }),
    consumedAt: timestamp("consumed_at", { withTimezone: true, mode: "date" }),
    consumedAttemptId: text("consumed_attempt_id"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    // One NON-CONSUMED membership per candidate and exam. The predicate is
    // the v0.0.17-compatible arbiter (see the table doclet): do not add
    // `canceled_at` here — canceled rows are archived, and a stronger
    // predicate breaks the previous release's ON CONFLICT inference (42P10).
    uniqueIndex("exam_admissions_org_exam_candidate_active_unique")
      .on(table.organizationId, table.examId, table.candidateId)
      .where(sql`consumed_at IS NULL`),
    // Position/anchor math: active rows of an exam in durable join order.
    index("exam_admissions_org_exam_joined_idx")
      .on(table.organizationId, table.examId, table.joinedAt, table.id)
      .where(sql`consumed_at IS NULL`),
    // Operator visibility listing (all rows, join order).
    index("exam_admissions_org_exam_created_idx").on(
      table.organizationId,
      table.examId,
      table.joinedAt,
      table.id,
    ),
    // Consume pairs consumed_at with the attempt it started (DB-enforced
    // pair so a consumed row always resolves to attempt truth).
    check(
      "exam_admissions_consumed_pair_check",
      sql`
        (${table.consumedAt} IS NULL AND ${table.consumedAttemptId} IS NULL)
        OR
        (${table.consumedAt} IS NOT NULL AND ${table.consumedAttemptId} IS NOT NULL)
      `,
    ),
    check(
      "exam_admissions_admitted_before_consumed_check",
      sql`${table.consumedAt} IS NULL OR ${table.admittedAt} IS NOT NULL`,
    ),
    foreignKey({
      columns: [table.organizationId, table.consumedAttemptId],
      foreignColumns: [examAttempts.organizationId, examAttempts.id],
      name: "exam_admissions_org_attempt_fk",
    }),
  ],
);

/**
 * Terminal admission history (ADR-030 D3 "主动撤销" S2, #645).
 *
 * `session.revoke` moves the candidate's unconsumed `exam_admissions` row here
 * in the SAME transaction (`exam_admission_terminations` keeps the admission
 * id). A terminated membership is never admitted, never consumed, and never
 * blocks a later re-join; it is still the row the revoke audit's
 * `terminatedAdmissionId` points at, and the operator admission listing
 * unions it back in as `status = canceled`.
 *
 * WHY a separate table: the live table's partial unique arbiter must stay
 * exactly `WHERE consumed_at IS NULL` so the previous release's
 * `ON CONFLICT` inference keeps working during the R1 rollback window, and a
 * canceled row would otherwise occupy that one-active-membership slot. The
 * archive preserves the row (id, queue facts, termination instant) without a
 * second status column or a second uniqueness domain.
 */
export const examAdmissionTerminations = pgTable(
  "exam_admission_terminations",
  {
    id: id(),
    organizationId: organizationId().references(() => organizations.id),
    examId: text("exam_id")
      .notNull()
      .references(() => exams.id),
    candidateId: text("candidate_id")
      .notNull()
      .references(() => candidateProfiles.id),
    joinedAt: timestamp("joined_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    admittedAt: timestamp("admitted_at", { withTimezone: true, mode: "date" }),
    canceledAt: timestamp("canceled_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    index("exam_admission_terminations_org_exam_joined_idx").on(
      table.organizationId,
      table.examId,
      table.joinedAt,
      table.id,
    ),
  ],
);

/**
 * One exam's roster entry (ADR-030 D3 / D7 step 5, #645).
 *
 * `(organization_id, exam_id, registration_key)` UNIQUE is the dedup
 * authority for unbound profiles (D2): `candidate_profiles_org_user_unique`
 * cannot dedup `(org, NULL)` rows, so the registration key owns it. The
 * normalized key is a LOCATOR (admission selector), never a secret or proof.
 * `snapshot` is the Q10-a frozen enrollment snapshot — the minimal fields
 * explaining this admission, write-once at registration; no later command
 * may rewrite it (key correction is the only update path).
 *
 * Status lifecycle: registered → claimed (S4-c materialization backfills
 * `candidate_profileId` in the same transaction) → revoked (terminal). The
 * CHECKs pin the pairs: revoked ⇔ revokedAt; registered forbids a profile id
 * (a second materialization path would be the only way to produce one);
 * claimed requires one.
 */
export const examRosterEntries = pgTable(
  "exam_roster_entries",
  {
    id: id(),
    organizationId: organizationId().references(() => organizations.id),
    examId: text("exam_id")
      .notNull()
      .references(() => exams.id),
    registrationKey: text("registration_key").notNull(),
    snapshot: jsonb("snapshot").$type<Record<string, unknown>>().notNull(),
    candidateProfileId: text("candidate_profile_id").references(
      () => candidateProfiles.id,
    ),
    status: text("status")
      .$type<"registered" | "claimed" | "revoked">()
      .notNull()
      .default("registered"),
    revokedAt: timestamp("revoked_at", {
      withTimezone: true,
      mode: "date",
    }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("exam_roster_entries_org_exam_key_unique").on(
      table.organizationId,
      table.examId,
      table.registrationKey,
    ),
    index("exam_roster_entries_org_exam_created_idx").on(
      table.organizationId,
      table.examId,
      table.createdAt,
      table.id,
    ),
    index("exam_roster_entries_org_profile_idx").on(
      table.organizationId,
      table.candidateProfileId,
    ),
    check(
      "exam_roster_entries_status_check",
      sql`${table.status} IN ('registered', 'claimed', 'revoked')`,
    ),
    check(
      "exam_roster_entries_revoked_pair_check",
      sql`(${table.status} = 'revoked') = (${table.revokedAt} IS NOT NULL)`,
    ),
    check(
      "exam_roster_entries_registered_no_profile_check",
      sql`${table.status} <> 'registered' OR ${table.candidateProfileId} IS NULL`,
    ),
    check(
      "exam_roster_entries_claimed_profile_check",
      sql`${table.status} <> 'claimed' OR ${table.candidateProfileId} IS NOT NULL`,
    ),
  ],
);

/**
 * Single-exam high-entropy admission credential (ADR-030 D3, Q2-a: SHA-256
 * digest only — the plaintext token exists solely in its one-time delivery;
 * never persisted, logged, or audited). Consumption is the single-statement
 * CAS in `admissionCredentialRepo.consumeByTokenDigest`; revocation blocks
 * NEW redemption only (C2 dichotomy: it never touches sessions/attempts).
 *
 * `(organization_id, operation_id)` UNIQUE makes issue idempotent by command
 * identity: a retried operation returns the existing credential instead of
 * minting a second token.
 */
export const admissionCredentials = pgTable(
  "admission_credentials",
  {
    id: id(),
    organizationId: organizationId().references(() => organizations.id),
    examId: text("exam_id")
      .notNull()
      .references(() => exams.id),
    // Nullable: a NULL roster entry IS the provisional ticket (D2.2); the
    // kind is derived, never stored as a discriminator column.
    rosterEntryId: text("roster_entry_id").references(
      () => examRosterEntries.id,
    ),
    tokenDigest: text("token_digest").notNull(),
    issuedAt: timestamp("issued_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    expiresAt: timestamp("expires_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    consumedAt: timestamp("consumed_at", {
      withTimezone: true,
      mode: "date",
    }),
    revokedAt: timestamp("revoked_at", {
      withTimezone: true,
      mode: "date",
    }),
    issuedBy: text("issued_by")
      .notNull()
      .references(() => users.id),
    operationId: text("operation_id").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("admission_credentials_org_operation_unique").on(
      table.organizationId,
      table.operationId,
    ),
    // Org-anchored composite-FK target (the users/exams/exam_attempts
    // *_org_id_unique convention): admission_sessions references its
    // issuing credential through (organization_id, id).
    uniqueIndex("admission_credentials_org_id_unique").on(
      table.organizationId,
      table.id,
    ),
    index("admission_credentials_token_digest_idx").on(table.tokenDigest),
    index("admission_credentials_org_exam_idx").on(
      table.organizationId,
      table.examId,
      table.rosterEntryId,
    ),
    check(
      "admission_credentials_token_digest_check",
      sql`char_length(${table.tokenDigest}) = 64`,
    ),
    check(
      "admission_credentials_expiry_check",
      sql`${table.expiresAt} >= ${table.issuedAt}`,
    ),
  ],
);

/**
 * External admission issuer (ADR-031 D3.1, #645): one row per upstream system
 * allowed to mint LaunchGrants. Only public material is stored — the private
 * key never leaves the issuer; the HS256 account-JWT secret is unrelated and
 * must never be read by any federation path.
 *
 * PROTOCOL (D3.1): `issuerKey` (= the token `iss`) is UNIQUE across the whole
 * deployment and deliberately NOT composite with the organization — the
 * public launch endpoint must resolve the issuer row before any organization
 * anchor exists, so one iss cannot have two readings. `algorithm` is the
 * server-side closed set; tokens can only match it. `allowJit` is E1's first
 * authorization gate (default off). `resultApiKeyDigest` and
 * `webhookEndpointUrl` exist from day one but stay unconsumed until the
 * external-result slice lands.
 */
export const externalIssuers = pgTable(
  "external_issuers",
  {
    id: id(),
    organizationId: organizationId().references(() => organizations.id),
    issuerKey: text("issuer_key").notNull(),
    displayName: text("display_name").notNull(),
    algorithm: text("algorithm").$type<"RS256" | "ES256">().notNull(),
    publicKey: text("public_key").notNull(),
    keyFingerprint: text("key_fingerprint").notNull(),
    // Overlap window (D3.4): off by default — nullable columns.
    previousPublicKey: text("previous_public_key"),
    previousKeyExpiresAt: timestamp("previous_key_expires_at", {
      withTimezone: true,
      mode: "date",
    }),
    status: text("status").$type<"enabled" | "disabled">().notNull(),
    disabledAt: timestamp("disabled_at", {
      withTimezone: true,
      mode: "date",
    }),
    disabledBy: text("disabled_by"),
    // Fingerprint at disable time; re-enabling requires a rotated key (D3.4).
    disabledKeyFingerprint: text("disabled_key_fingerprint"),
    allowJit: boolean("allow_jit").notNull().default(false),
    resultApiKeyDigest: text("result_api_key_digest"),
    webhookEndpointUrl: text("webhook_endpoint_url"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    // Deployment-wide iss uniqueness (D3.1): the launch endpoint has no org
    // anchor before the issuer row is resolved.
    uniqueIndex("external_issuers_issuer_key_unique").on(table.issuerKey),
    uniqueIndex("external_issuers_org_id_unique").on(
      table.organizationId,
      table.id,
    ),
    // One digest must not hang on two issuers; absent digests are unbounded.
    uniqueIndex("external_issuers_result_api_key_digest_unique")
      .on(table.resultApiKeyDigest)
      .where(sql`${table.resultApiKeyDigest} IS NOT NULL`),
    check(
      "external_issuers_algorithm_check",
      sql`${table.algorithm} IN ('RS256', 'ES256')`,
    ),
    check(
      "external_issuers_status_check",
      sql`${table.status} IN ('enabled', 'disabled')`,
    ),
  ],
);

/**
 * External identity binding (ADR-031 D5.1, #645): issuer + externalSubject →
 * candidate profile. The binding lookup always carries issuer_id — issuer A's
 * subject must never hit issuer B's binding.
 *
 * INVARIANT (two partial UNIQUE indexes, D5.1): while active, one external
 * identity maps to at most ONE candidate, and one candidate holds at most one
 * external identity PER ISSUER (a second issuer's namespace is independent).
 * `createdBy` records the staff actor for staff bindings and stays NULL for
 * JIT bindings; the JIT basis lives in the same-transaction
 * integration.jit.provision audit row, not here.
 */
export const externalIdentityBindings = pgTable(
  "external_identity_bindings",
  {
    id: id(),
    organizationId: organizationId().references(() => organizations.id),
    issuerId: text("issuer_id").notNull(),
    externalSubject: text("external_subject").notNull(),
    candidateProfileId: text("candidate_profile_id").notNull(),
    status: text("status").$type<"active" | "revoked">().notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true, mode: "date" }),
    revokedBy: text("revoked_by"),
    origin: text("origin").$type<"staff" | "jit">().notNull(),
    // The staff actor for origin='staff'; NULL for JIT-created bindings.
    createdBy: text("created_by"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("external_identity_bindings_org_id_unique").on(
      table.organizationId,
      table.id,
    ),
    uniqueIndex("external_identity_bindings_org_issuer_subject_active_unique")
      .on(table.organizationId, table.issuerId, table.externalSubject)
      .where(sql`${table.status} = 'active'`),
    uniqueIndex("external_identity_bindings_org_issuer_profile_active_unique")
      .on(table.organizationId, table.issuerId, table.candidateProfileId)
      .where(sql`${table.status} = 'active'`),
    foreignKey({
      columns: [table.organizationId, table.issuerId],
      foreignColumns: [externalIssuers.organizationId, externalIssuers.id],
      name: "external_identity_bindings_issuer_fk",
    }),
    foreignKey({
      columns: [table.organizationId, table.candidateProfileId],
      foreignColumns: [candidateProfiles.organizationId, candidateProfiles.id],
      name: "external_identity_bindings_candidate_profile_fk",
    }),
    check(
      "external_identity_bindings_origin_check",
      sql`${table.origin} IN ('staff', 'jit')`,
    ),
    check(
      "external_identity_bindings_status_check",
      sql`${table.status} IN ('active', 'revoked')`,
    ),
    check(
      "external_identity_bindings_subject_length_check",
      sql`char_length(${table.externalSubject}) BETWEEN 1 AND 255`,
    ),
  ],
);

/**
 * Two-step privileged identity rebinding request (ADR-031 D5.1, #645):
 * one staff member requests BOUND(A) → BOUND(B), a different account reviews
 * it. All three references are org-composite FKs; at most one pending request
 * per binding keeps the review single-slot.
 */
export const externalIdentityRebindRequests = pgTable(
  "external_identity_rebind_requests",
  {
    id: id(),
    organizationId: organizationId().references(() => organizations.id),
    identityBindingId: text("identity_binding_id").notNull(),
    fromCandidateProfileId: text("from_candidate_profile_id").notNull(),
    toCandidateProfileId: text("to_candidate_profile_id").notNull(),
    requestedBy: text("requested_by").notNull(),
    requestedAt: timestamp("requested_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    status: text("status")
      .$type<"pending" | "approved" | "cancelled" | "expired">()
      .notNull(),
    approvedBy: text("approved_by"),
    approvedAt: timestamp("approved_at", {
      withTimezone: true,
      mode: "date",
    }),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" })
      .notNull()
      .default(sql`now() + interval '15 minutes'`),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("external_identity_rebind_requests_org_id_unique").on(
      table.organizationId,
      table.id,
    ),
    uniqueIndex("external_identity_rebind_requests_org_binding_pending_unique")
      .on(table.organizationId, table.identityBindingId)
      .where(sql`${table.status} = 'pending'`),
    foreignKey({
      columns: [table.organizationId, table.identityBindingId],
      foreignColumns: [
        externalIdentityBindings.organizationId,
        externalIdentityBindings.id,
      ],
      name: "external_identity_rebind_requests_binding_fk",
    }),
    foreignKey({
      columns: [table.organizationId, table.fromCandidateProfileId],
      foreignColumns: [candidateProfiles.organizationId, candidateProfiles.id],
      name: "external_identity_rebind_requests_from_candidate_fk",
    }),
    foreignKey({
      columns: [table.organizationId, table.toCandidateProfileId],
      foreignColumns: [candidateProfiles.organizationId, candidateProfiles.id],
      name: "external_identity_rebind_requests_to_candidate_fk",
    }),
    check(
      "external_identity_rebind_requests_status_check",
      sql`${table.status} IN ('pending', 'approved', 'cancelled', 'expired')`,
    ),
    check(
      "external_identity_rebind_requests_from_to_check",
      sql`${table.fromCandidateProfileId} <> ${table.toCandidateProfileId}`,
    ),
  ],
);

/**
 * External exam binding (ADR-031 D5.2, #645): issuer + externalExamKey →
 * exam. The binding only SELECTS the exam; it never redefines the exam's
 * lifecycle, policy, snapshot, timing or grading, and no federated command
 * may write the exams row. `allowJitEnrollment` is E1's second authorization
 * gate (default off; both issuer-level allowJit AND this flag enable JIT).
 */
export const externalExamBindings = pgTable(
  "external_exam_bindings",
  {
    id: id(),
    organizationId: organizationId().references(() => organizations.id),
    issuerId: text("issuer_id").notNull(),
    externalExamKey: text("external_exam_key").notNull(),
    examId: text("exam_id").notNull(),
    allowJitEnrollment: boolean("allow_jit_enrollment")
      .notNull()
      .default(false),
    status: text("status").$type<"active" | "revoked">().notNull(),
    createdBy: text("created_by"),
    revokedAt: timestamp("revoked_at", { withTimezone: true, mode: "date" }),
    revokedBy: text("revoked_by"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("external_exam_bindings_org_id_unique").on(
      table.organizationId,
      table.id,
    ),
    uniqueIndex("external_exam_bindings_org_issuer_key_active_unique")
      .on(table.organizationId, table.issuerId, table.externalExamKey)
      .where(sql`${table.status} = 'active'`),
    uniqueIndex("external_exam_bindings_org_issuer_exam_active_unique")
      .on(table.organizationId, table.issuerId, table.examId)
      .where(sql`${table.status} = 'active'`),
    foreignKey({
      columns: [table.organizationId, table.issuerId],
      foreignColumns: [externalIssuers.organizationId, externalIssuers.id],
      name: "external_exam_bindings_issuer_fk",
    }),
    // Org-composite exam FK — the database premise of the D5.2 draft-delete
    // protection (deletion fails with a mapped FK error while referenced).
    foreignKey({
      columns: [table.organizationId, table.examId],
      foreignColumns: [exams.organizationId, exams.id],
      name: "external_exam_bindings_exam_fk",
    }),
    check(
      "external_exam_bindings_status_check",
      sql`${table.status} IN ('active', 'revoked')`,
    ),
    check(
      "external_exam_bindings_key_length_check",
      sql`char_length(${table.externalExamKey}) BETWEEN 1 AND 200`,
    ),
  ],
);

/**
 * LaunchGrant evidence row (ADR-031 D7, #645): the replay-control authority.
 * UNIQUE (issuer_id, jti) arbitrates replay atomically at the database — the
 * second launch with the same jti loses there, not in code.
 *
 * OWNERSHIP/PROTOCOL: rows are insert-only evidence ("who was authorized to
 * enter this exam, when") — never updated, never deleted. There is NO
 * session_id: the admission session points back at the grant, so the two
 * tables are not mutually foreign-keyed. candidateProfileId is nullable AT
 * INSERT and is pinned within the launch transaction (the JIT exception —
 * the profile may be created in the same transaction). Time columns follow
 * the P5 ruling: iat/expiresAt mirror the token's own iat/exp claims,
 * consumedAt is the server receive time; expiry/freshness are judged at
 * verification time (D4.1), never from derived values stored here.
 */
export const launchGrants = pgTable(
  "launch_grants",
  {
    id: id(),
    organizationId: organizationId().references(() => organizations.id),
    issuerId: text("issuer_id").notNull(),
    jti: text("jti").notNull(),
    externalSubject: text("external_subject").notNull(),
    externalExamKey: text("external_exam_key").notNull(),
    examId: text("exam_id").notNull(),
    candidateProfileId: text("candidate_profile_id"),
    iat: timestamp("iat", { withTimezone: true, mode: "date" }).notNull(),
    expiresAt: timestamp("expires_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    consumedAt: timestamp("consumed_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("launch_grants_org_id_unique").on(
      table.organizationId,
      table.id,
    ),
    uniqueIndex("launch_grants_issuer_jti_unique").on(
      table.issuerId,
      table.jti,
    ),
    // Org-composite exam FK — the launch_grants half of the D5.2
    // draft-delete protection (deletion fails with a mapped FK error while
    // an exam is referenced by a grant).
    foreignKey({
      columns: [table.organizationId, table.examId],
      foreignColumns: [exams.organizationId, exams.id],
      name: "launch_grants_exam_fk",
    }),
  ],
);

/**
 * Status closed set for the external-result delivery outbox (ADR-031
 * D8.4). Mirrors the email outbox's five delivery states plus `cancelled`,
 * the terminal disposition for a revoked authorization basis
 * ('exam_binding_revoked' | 'identity_binding_unbound').
 */
export type ExternalResultOutboxStatus =
  | "pending"
  | "processing"
  | "retry_wait"
  | "sent"
  | "dead"
  | "cancelled";

/**
 * External-result delivery outbox (ADR-031 D8.4, #645): one row per
 * delivery of a candidate result to an external issuer. The state machine
 * and constraints mirror `email_outbox`; the database is the only delivery
 * authority (no Redis/MQ involvement).
 *
 * INVARIANT: the delivery identity is the six-column UNIQUE key
 * (organizationId, issuerId, externalExamKey, externalSubject, attemptNo,
 * resultVersion) — D8.3 rules out a separate hash/idempotency key — and
 * `id` doubles as the deliveryId (the Webhook JWS jti). `payload` is the
 * canonical projection snapshot (D8.2), frozen at enqueue time and never
 * rewritten: retries and requeues send the same payload and deliveryId.
 *
 * `cancelled` rows always carry a `cancelReason`
 * ('exam_binding_revoked' | 'identity_binding_unbound') and never hold a
 * lock (CHECK backstops); `due` becoming true again re-arms them to
 * `pending` on the same unique key without changing payload or deliveryId
 * (D8.4). There is no attempt_id column: the row references the attempt
 * only through the frozen external identity members (D8.2 keeps internal
 * UUIDs out of the projection).
 */
export const externalResultOutbox = pgTable(
  "external_result_outbox",
  {
    id: id(),
    organizationId: organizationId().references(() => organizations.id),
    issuerId: text("issuer_id")
      .notNull()
      .references(() => externalIssuers.id),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    externalSubject: text("external_subject").notNull(),
    externalExamKey: text("external_exam_key").notNull(),
    attemptNo: integer("attempt_no").notNull(),
    resultVersion: integer("result_version").notNull(),
    status: text("status").$type<ExternalResultOutboxStatus>().notNull(),
    attemptCount: integer("attempt_count").notNull(),
    maxAttempts: integer("max_attempts").notNull(),
    lockedAt: timestamp("locked_at", { withTimezone: true, mode: "date" }),
    lockedBy: text("locked_by"),
    nextAttemptAt: timestamp("next_attempt_at", {
      withTimezone: true,
      mode: "date",
    }),
    sentAt: timestamp("sent_at", {
      withTimezone: true,
      mode: "date",
    }),
    lastStatusCode: integer("last_status_code"),
    lastError: text("last_error"),
    cancelReason: text("cancel_reason"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    // Worker's primary query: due pending/retry_wait rows, oldest first,
    // within an org (email_outbox claim shape).
    index("external_result_outbox_org_status_retry_idx").on(
      table.organizationId,
      table.status,
      table.nextAttemptAt,
    ),
    // Recovery query: abandoned processing rows (locked_at cutoff).
    index("external_result_outbox_org_status_locked_at_idx").on(
      table.organizationId,
      table.status,
      table.lockedAt,
    ),
    // Per-issuer in-flight count for the D8.4 claim-side concurrency cap:
    // the claim query counts processing rows per issuer through this partial
    // index (a filtered count, not a per-issuer lock).
    index("external_result_outbox_issuer_processing_idx")
      .on(table.issuerId)
      .where(sql`"status" = 'processing'`),
    // The delivery identity (D8.3/D8.4): one delivery per (org, issuer,
    // exam key, subject, attempt, result version). Unlike the 0056
    // federation tables this table has NO (organization_id, id) unique
    // index — D13-7 lists no org-composite foreign key targeting it.
    uniqueIndex("external_result_outbox_delivery_identity_unique").on(
      table.organizationId,
      table.issuerId,
      table.externalExamKey,
      table.externalSubject,
      table.attemptNo,
      table.resultVersion,
    ),
    // State machine CHECK constraints (database backstop, email_outbox
    // shapes plus the D8.4 cancelled disposition).
    check(
      "external_result_outbox_status_check",
      sql`${table.status} IN ('pending','processing','retry_wait','sent','dead','cancelled')`,
    ),
    check(
      "external_result_outbox_attempt_count_check",
      sql`${table.attemptCount} >= 0`,
    ),
    check(
      "external_result_outbox_max_attempts_check",
      sql`${table.maxAttempts} >= 1`,
    ),
    check(
      "external_result_outbox_processing_must_have_lock",
      sql`
      (${table.status} <> 'processing') OR (${table.lockedAt} IS NOT NULL AND ${table.lockedBy} IS NOT NULL)
    `,
    ),
    check(
      "external_result_outbox_retry_wait_must_have_next",
      sql`
      (${table.status} <> 'retry_wait') OR (${table.nextAttemptAt} IS NOT NULL)
    `,
    ),
    check(
      "external_result_outbox_sent_must_have_sent_at",
      sql`
      (${table.status} <> 'sent') OR (${table.sentAt} IS NOT NULL)
    `,
    ),
    check(
      "external_result_outbox_dead_must_have_error",
      sql`
      (${table.status} <> 'dead') OR (${table.lastError} IS NOT NULL)
    `,
    ),
    check(
      "external_result_outbox_non_processing_no_lock",
      sql`
      (${table.status} = 'processing') OR (${table.lockedAt} IS NULL AND ${table.lockedBy} IS NULL)
    `,
    ),
    check(
      "external_result_outbox_cancelled_must_have_reason",
      sql`
      (${table.status} <> 'cancelled') OR (${table.cancelReason} IS NOT NULL)
    `,
    ),
    check(
      "external_result_outbox_cancel_reason_check",
      sql`${table.cancelReason} IN ('exam_binding_revoked', 'identity_binding_unbound')`,
    ),
  ],
);

/**
 * Pre-attempt admission session (ADR-030 D3): created in the same
 * transaction as the credential's CAS consumption at redemption — it is the
 * ONLY record carrying authorization between "credential redeemed" and
 * "attempt started" (bound_attempt_id is backfilled atomically by start).
 *
 * With ADR-031 D1 the row carries exactly ONE grant origin, enforced by
 * `admission_sessions_grant_origin` (three exclusive branches): roster
 * (roster + credential), provisional (credential only) or federated
 * (launch_grant_id only). The federated single-active-session partial unique
 * index is the database backstop behind the profile-row serialization (D7).
 *
 * OWNERSHIP/PROTOCOL: the session token is delivered ONLY as HttpOnly +
 * SameSite=Strict cookie (redemption route, later slice) — never URL, query,
 * or body. `expiresAt` covers the exam window plus the late-admission
 * buffer; natural expiry affects NEW redemption only and never removes an
 * already-admitted candidate (D3, #645 acceptance 12/15). Revocation is a
 * separate explicit command (admission.session.revoke).
 */
export const admissionSessions = pgTable(
  "admission_sessions",
  {
    id: id(),
    organizationId: organizationId().references(() => organizations.id),
    examId: text("exam_id")
      .notNull()
      .references(() => exams.id),
    // Nullable (D1): a provisional session has no roster row, while
    // created_by_credential_id stays set — the grant_origin CHECK below
    // keeps a zero-origin session structurally impossible.
    rosterEntryId: text("roster_entry_id").references(
      () => examRosterEntries.id,
    ),
    candidateProfileId: text("candidate_profile_id")
      .notNull()
      .references(() => candidateProfiles.id),
    tokenDigest: text("token_digest").notNull(),
    issuedAt: timestamp("issued_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    expiresAt: timestamp("expires_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    revokedAt: timestamp("revoked_at", {
      withTimezone: true,
      mode: "date",
    }),
    boundAttemptId: text("bound_attempt_id"),
    // Nullable (D1): the credential origin of roster/provisional sessions;
    // a federated session carries launch_grant_id instead.
    createdByCredentialId: text("created_by_credential_id"),
    // Nullable (D1): the federated origin — org-composite FK to launch_grants.
    launchGrantId: text("launch_grant_id"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    index("admission_sessions_token_digest_idx").on(table.tokenDigest),
    // Composite-FK target for recovery requests (previous/new session ids
    // pinned to the same organization).
    uniqueIndex("admission_sessions_org_id_unique").on(
      table.organizationId,
      table.id,
    ),
    index("admission_sessions_org_exam_idx").on(
      table.organizationId,
      table.examId,
      table.issuedAt,
      table.id,
    ),
    // D2.7 step 1: "the latest session this credential created". The
    // credential remains the recovery selector for provisional sessions.
    index("admission_sessions_credential_issued_idx").on(
      table.organizationId,
      table.createdByCredentialId,
      table.issuedAt.desc(),
      table.id.desc(),
    ),
    // D7/D13-3: at most one live federated session per (org, exam, profile);
    // the profile row lock serializes concurrent launches, this index is the
    // database backstop.
    uniqueIndex("admission_sessions_org_exam_profile_grant_active_unique")
      .on(table.organizationId, table.examId, table.candidateProfileId)
      .where(
        sql`${table.launchGrantId} IS NOT NULL AND ${table.revokedAt} IS NULL`,
      ),
    foreignKey({
      columns: [table.organizationId, table.createdByCredentialId],
      foreignColumns: [
        admissionCredentials.organizationId,
        admissionCredentials.id,
      ],
      name: "admission_sessions_credential_fk",
    }),
    // D1: the federated origin points at the same organization's grant.
    foreignKey({
      columns: [table.organizationId, table.launchGrantId],
      foreignColumns: [launchGrants.organizationId, launchGrants.id],
      name: "admission_sessions_launch_grant_fk",
    }),
    foreignKey({
      columns: [table.organizationId, table.boundAttemptId],
      foreignColumns: [examAttempts.organizationId, examAttempts.id],
      name: "admission_sessions_org_attempt_fk",
    }),
    check(
      "admission_sessions_token_digest_check",
      sql`char_length(${table.tokenDigest}) = 64`,
    ),
    check(
      "admission_sessions_expiry_check",
      sql`${table.expiresAt} >= ${table.issuedAt}`,
    ),
    // D1 three-branch grant origin — exactly one of: roster (roster +
    // credential), provisional (credential only), federated (grant only).
    check(
      "admission_sessions_grant_origin",
      sql`(${table.rosterEntryId} IS NOT NULL AND ${table.createdByCredentialId} IS NOT NULL AND ${table.launchGrantId} IS NULL) OR (${table.rosterEntryId} IS NULL AND ${table.createdByCredentialId} IS NOT NULL AND ${table.launchGrantId} IS NULL) OR (${table.rosterEntryId} IS NULL AND ${table.createdByCredentialId} IS NULL AND ${table.launchGrantId} IS NOT NULL)`,
    ),
  ],
);

/**
 * Admission-session recovery requests (ADR-030 D3 reissue delivery, #645).
 *
 * The new device submits the exam + roster registration selector
 * (unauthenticated); the server stores a short-lived request bound to the
 * device's HttpOnly `recovery-device` cookie digest and returns a NON-bearer
 * request id for the operator. Staff approval (`admission.session.reissue`)
 * revokes the previous session and marks the request approved; the new device
 * then claims it with the recovery cookie, creating the NEW admission session
 * (and receiving its token by cookie only).
 *
 * INVARIANTS:
 *   - `device_token_digest` is SHA-256 of a 256-bit token; the raw value lives
 *     only in the recovery-device cookie. No token/digest is ever returned to
 *     the operator console. Nullable since ADR-031 D7.1: a federated handoff
 *     proposal leaves it empty until the candidate's new device initiates and
 *     writes the digest back (the 64-char CHECK passes NULL through).
 *   - `handoff_code_digest` (D7.1) stores ONLY the SHA-256 hex digest of the
 *     one-time handoff code (UNIQUE); the raw code never persists. NULL for
 *     the roster/provisional shapes.
 *   - `requested_by` (D7.1) records the staff proposer of a federated handoff;
 *     NULL for device-initiated roster/provisional requests.
 *   - `approved_at`/`approved_by` are paired; `consumed_at` implies approval
 *     and `new_session_id`; `new_session_id` implies consumption.
 *   - `previous_session_id` / `new_session_id` composite-FK to the SAME
 *     organization's admission sessions.
 *   - The request row is a delivery carrier only; all authorization remains
 *     in the admission session + answer lease.
 */
export const admissionSessionRecoveryRequests = pgTable(
  "admission_session_recovery_requests",
  {
    id: uuid("id").primaryKey(),
    organizationId: organizationId(),
    examId: text("exam_id")
      .notNull()
      .references(() => exams.id),
    // Nullable (D1): a provisional request binds candidate + previous
    // session and leaves the roster locator empty; a federated proposal may
    // leave all three empty until D7.1 binds them. The CHECKs below enforce
    // the null pattern, not a cross-table credential kind.
    rosterEntryId: text("roster_entry_id").references(
      () => examRosterEntries.id,
    ),
    candidateProfileId: text("candidate_profile_id").references(
      () => candidateProfiles.id,
    ),
    previousSessionId: text("previous_session_id"),
    // Nullable (D7.1/D13-4): empty for a federated handoff proposal, written
    // back when the candidate's new device initiates.
    deviceTokenDigest: text("device_token_digest"),
    // D7.1: the staff proposer of a federated handoff; NULL for the
    // device-initiated roster/provisional shapes.
    requestedBy: text("requested_by"),
    // D7.1: SHA-256 hex digest of the one-time handoff code only (UNIQUE —
    // see admission_session_recovery_requests_handoff_code_digest_unique);
    // the raw code never persists. NULL outside the federated handoff shape.
    handoffCodeDigest: text("handoff_code_digest"),
    expiresAt: timestamp("expires_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    approvedAt: timestamp("approved_at", { withTimezone: true, mode: "date" }),
    approvedBy: text("approved_by"),
    consumedAt: timestamp("consumed_at", { withTimezone: true, mode: "date" }),
    newSessionId: text("new_session_id"),
    // D2.7 step 2: the operator's stated basis for the replacement. Nullable
    // because roster approvals predate the column and are not backfilled.
    verificationBasis: text("verification_basis"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    index("admission_session_recovery_org_exam_idx").on(
      table.organizationId,
      table.examId,
      table.createdAt,
      table.id,
    ),
    // D7.1: the one-time handoff code exists only as its digest; UNIQUE keeps
    // one code from addressing two request rows. (PostgreSQL UNIQUE tolerates
    // the NULLs of the roster/provisional shapes.)
    uniqueIndex(
      "admission_session_recovery_requests_handoff_code_digest_unique",
    ).on(table.handoffCodeDigest),
    check(
      "admission_session_recovery_device_digest_check",
      sql`char_length(${table.deviceTokenDigest}) = 64`,
    ),
    check(
      "admission_session_recovery_expiry_check",
      sql`${table.expiresAt} >= ${table.createdAt}`,
    ),
    check(
      "admission_session_recovery_approval_pair_check",
      sql`(${table.approvedAt} IS NULL) = (${table.approvedBy} IS NULL)`,
    ),
    check(
      "admission_session_recovery_consumed_check",
      sql`${table.consumedAt} IS NULL OR (${table.approvedAt} IS NOT NULL AND ${table.newSessionId} IS NOT NULL)`,
    ),
    check(
      "admission_session_recovery_new_session_check",
      sql`${table.newSessionId} IS NULL OR ${table.consumedAt} IS NOT NULL`,
    ),
    // D1 locator null-pattern CHECKs (columns already present before 0055).
    check(
      "admission_session_recovery_roster_locator_check",
      sql`${table.rosterEntryId} IS NULL OR (${table.candidateProfileId} IS NOT NULL AND ${table.previousSessionId} IS NOT NULL)`,
    ),
    check(
      "admission_session_recovery_locator_pair_check",
      sql`(${table.candidateProfileId} IS NULL) = (${table.previousSessionId} IS NULL)`,
    ),
    check(
      "admission_session_recovery_approved_locator_check",
      sql`${table.approvedAt} IS NULL OR ${table.previousSessionId} IS NOT NULL`,
    ),
    foreignKey({
      columns: [table.organizationId, table.previousSessionId],
      foreignColumns: [admissionSessions.organizationId, admissionSessions.id],
      name: "admission_session_recovery_previous_session_fk",
    }),
    foreignKey({
      columns: [table.organizationId, table.newSessionId],
      foreignColumns: [admissionSessions.organizationId, admissionSessions.id],
      name: "admission_session_recovery_new_session_fk",
    }),
    // Plain users(id) FK (NOT the composite users_org_id_unique index): the
    // approver is an operator fact already anchored by this row's org and the
    // exam-scoped route/audit, while 0028's guarded rollback must stay able to
    // drop its own users_org_id_unique index without a newer FK dependency.
    foreignKey({
      columns: [table.approvedBy],
      foreignColumns: [users.id],
      name: "admission_session_recovery_approved_by_fk",
    }),
    foreignKey({
      columns: [table.organizationId],
      foreignColumns: [organizations.id],
      name: "admission_session_recovery_org_fk",
    }),
  ],
);

/** Aggregated schema object exporting all tables for Drizzle configuration. */
/**
 * Staff invitations — pending-membership facts for email-invited staff.
 *
 * The invited person has NO user row until acceptance succeeds; this table IS
 * the pending state. `users.is_active` is therefore never overloaded with
 * "invitation pending". Lifecycle columns are nullable timestamps;
 * `StaffInvitationStatus` (computed, @exam/domain/identity) is never stored.
 *
 * INVARIANT: one OPEN invitation per (organization, email) — enforced by the
 * partial unique index; re-inviting supersedes (revokes) the open row in the
 * same transaction that inserts the new one. Emails are stored normalized to
 * lower case (CHECK backstop) so dedupe is case-insensitive at the DB.
 * `token_hash` is the hex SHA-256 of the raw token; the raw token exists only
 * in the delivered email body. Role is restricted to the staff subset of the
 * assignable set — candidates have their own creation flow.
 */
export const staffInvitations = pgTable(
  "staff_invitations",
  {
    id: id(),
    organizationId: organizationId().references(() => organizations.id),
    email: text("email").notNull(),
    role: text("role").notNull().$type<Exclude<AssignableRole, "Candidate">>(),
    tokenHash: text("token_hash").notNull(),
    expiresAt: timestamp("expires_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true, mode: "date" }),
    revokedAt: timestamp("revoked_at", { withTimezone: true, mode: "date" }),
    createdBy: text("created_by")
      .notNull()
      .references(() => users.id),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("staff_invitations_token_hash_unique").on(table.tokenHash),
    uniqueIndex("staff_invitations_org_email_open_unique")
      .on(table.organizationId, table.email)
      .where(sql`consumed_at IS NULL AND revoked_at IS NULL`),
    index("staff_invitations_org_created_at_idx").on(
      table.organizationId,
      table.createdAt,
      table.id,
    ),
    check(
      "staff_invitations_email_normalized_check",
      sql`${table.email} = lower(${table.email})`,
    ),
    check(
      "staff_invitations_role_check",
      sql`${table.role} IN ('Admin', 'Teacher', 'Proctor', 'Grader', 'Maintainer')`,
    ),
    check(
      "staff_invitations_token_hash_shape_check",
      sql`char_length(${table.tokenHash}) = 64`,
    ),
    check(
      "staff_invitations_consumed_not_revoked_check",
      sql`NOT (${table.consumedAt} IS NOT NULL AND ${table.revokedAt} IS NOT NULL)`,
    ),
  ],
);

/**
 * Password-reset tokens — single-use, expiring email-reset tokens for
 * an EXISTING user. At most one unconsumed token per user exists (partial
 * unique index); issuing a new token consumes the previous open token in the
 * same transaction (newest-token-wins). Consumption additionally requires the
 * user to still be active and in the same organization (enforced by the
 * consume statement's EXISTS guard, fail-closed on deactivation).
 * `token_hash` is the hex SHA-256 of the raw token; the raw token exists only
 * in the delivered email body.
 */
export const passwordResetTokens = pgTable(
  "password_reset_tokens",
  {
    id: id(),
    organizationId: organizationId().references(() => organizations.id),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    expiresAt: timestamp("expires_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true, mode: "date" }),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex("password_reset_tokens_token_hash_unique").on(table.tokenHash),
    uniqueIndex("password_reset_tokens_user_open_unique")
      .on(table.userId)
      .where(sql`consumed_at IS NULL`),
    index("password_reset_tokens_user_created_at_idx").on(
      table.userId,
      table.createdAt,
    ),
    check(
      "password_reset_tokens_token_hash_shape_check",
      sql`char_length(${table.tokenHash}) = 64`,
    ),
  ],
);

export const schema = {
  organizations,
  organizationSettings,
  candidateFields,
  users,
  candidateProfiles,
  userRoleAssignments,
  courses,
  questions,
  exams,
  examEnrollments,
  examAttempts,
  attemptInterruptions,
  attemptTimeAdjustments,
  attemptInterruptionEvents,
  attemptGradingEntries,
  auditLogs,
  clientEvents,
  importJobLogs,
  emailOutbox,
  notifications,
  examIncidents,
  examIncidentEvents,
  examIncidentActions,
  examIncidentAttempts,
  examIncidentInterruptionLinks,
  examProctorAssignments,
  examProctorAssignmentEvents,
  teacherCourseAssignments,
  graderExamAssignments,
  attemptCommandReceipts,
  attemptLeases,
  attemptLeaseTakeoverRequests,
  attemptLeaseHandoffs,
  examAnswerSaveReceipts,
  examAdmissions,
  examAdmissionTerminations,
  examRosterEntries,
  admissionCredentials,
  externalIssuers,
  externalIdentityBindings,
  externalIdentityRebindRequests,
  externalExamBindings,
  launchGrants,
  externalResultOutbox,
  admissionSessions,
  admissionSessionRecoveryRequests,
  staffInvitations,
  passwordResetTokens,
};
