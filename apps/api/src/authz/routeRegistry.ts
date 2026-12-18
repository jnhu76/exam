/**
 * Route permission registry.
 *
 * Declarative `route → permission → scope → audit` mapping for every route
 * gated by `requireCapability(...)` / a resource-aware capability gate
 * (`requireScopedCapability` / `requireScoreCapability` /
 * `requireCandidateContext` / `requireExamEligibility` / `requireOwnAttempt`).
 * Source of truth: ADR §Route → Permission → Scope → Audit Registry.
 *
 * TEST-ONLY METADATA: no production code reads this registry. It is checked by
 * `routeRegistryConformance*.test.ts` / `proctorAccessConformance.test.ts`,
 * which compare the declared mapping against the live Fastify `onRoute`
 * capture. Paths use the per-route definition path (not the runtime plugin
 * prefix) — that is the canonical source Fastify registers against.
 *
 * `SingleResourceSpec | ListResourceSpec` declares the ADR §3.3 list-filter
 * shape; no consumer reads `filterSpec` yet.
 */
import {
  Permission,
  Scope,
  type PermissionKey,
  type ScopeType,
  type AuditActionKey,
  type ResolverKey,
  type ResourceType,
} from "@exam/authz";

/** Where a resource id is sourced from on the request. */
export type IdSource = "params" | "body" | "query" | "ctx" | "none";

/** Single-resource spec: one concrete resource id per request. */
export interface SingleResourceSpec {
  type: "single";
  resourceType: ResourceType;
  idSource: IdSource;
  idKey?: string;
}

/** List-resource spec (ADR §3.3): a list route that must filter to scope. */
export interface ListResourceSpec {
  type: "list";
  listOf: ResourceType;
  /** Reserved for future list filters; no resolver implements them yet. */
  filterSpec?: string;
}

export type ResourceSpec = SingleResourceSpec | ListResourceSpec;

export type HttpMethod = "GET" | "POST" | "PATCH" | "DELETE" | "PUT";

export type LegacyGate = "Admin" | "Candidate" | "Admin+Candidate" | "public";

/**
 * Principal domain a route accepts (ADR-030 D9.3, 2026-12-11 correction;
 * ADR-031 D8.6 :1712-1714 / D13 :2062-2066 adds `integration`).
 *
 * - `account`: `auth-token` only. A presented `admission-session` is treated
 *   as unauthenticated (the runtime boundary is `authenticateAccount`).
 * - `candidate_runtime`: an account with a candidate profile OR a roster
 *   admission session, converged to `CandidateActor`.
 * - `session_lifecycle`: `/auth/me` and `/auth/logout` only — both cookie
 *   families, without constructing a `CandidateActor`.
 * - `public`: no authentication boundary.
 * - `integration`: the external Pull surface only — `GET /integration/results`
 *   authenticates the ISSUER by its Bearer API key digest
 *   (`authenticateIntegrationIssuer`), no Cookie of either family is read and
 *   no `CandidateActor` or account context is produced.
 *
 * This is declarative metadata for consistency tests; the mounted boundary is
 * the runtime authority.
 */
export type PrincipalScope =
  | "account"
  | "candidate_runtime"
  | "session_lifecycle"
  | "public"
  | "integration";

/**
 * Route-specific eligibility denial policy for exam-eligibility routes.
 *
 * - `resource_not_found`: missing profile/enrollment → 404 (anti-enumeration).
 * - `permission_denied`: missing profile/enrollment → 403.
 */
export type EligibilityDenialMode = "resource_not_found" | "permission_denied";

/**
 * Exact runtime authorization strategy for Candidate runtime routes.
 *
 * Maps 1:1 to the {@link AuthzMetadata} kinds the actual Fastify decorators
 * attach. The registry declares this so a runtime conformance test can compare
 * the onRoute capture against the documented strategy without duplicating the
 * expected values in the test.
 *
 * Three strategies exist:
 *   - `candidate_context`: preset-only gate, no resolver, no resource param.
 *   - `exam_eligibility`: exam+enrollment chain resolution via examId param.
 *   - `own_attempt`: attempt ownership resolution via id/attemptId param.
 */
export type CandidateRuntimeAuthzStrategy =
  | { kind: "candidate_context" }
  | {
      kind: "exam_eligibility";
      resourceIdKey: "examId";
      eligibilityDenialMode: "resource_not_found" | "permission_denied";
    }
  | {
      kind: "own_attempt";
      resourceIdKey: "id" | "attemptId";
    };

/**
 * Proctor route-access policy (ADR-015 §8, frozen 5-valued).
 *
 * - `assignment_scoped` — resource resolver + scoped capability + active
 *   Proctor-to-Exam assignment required.
 * - `assignment_filtered_collection` — collection; Proctor sees only the
 *   active-assignment-filtered set (backend query, never UI filtering).
 * - `admin_only` — permission NOT in the Proctor preset; Proctor-unreachable.
 * - `deferred` — future policy profile; Proctor-unreachable at runtime.
 * - `not_applicable` — no Proctor-specific rule.
 */
export type ProctorAccessValue =
  | "assignment_scoped"
  | "assignment_filtered_collection"
  | "admin_only"
  | "deferred"
  | "not_applicable";

export interface RoutePermissionRegistryEntry {
  method: HttpMethod;
  /** Per-route definition path (canonical; plugin prefix applied at runtime). */
  path: string;
  /**
   * Pre-migration role gate retained only for migration traceability.
   * It is not the current runtime authorization authority.
   */
  legacyGate: LegacyGate;
  /** The capability this route's runtime gate requires. */
  permission: PermissionKey;
  /** The scope the capability check resolves against. */
  scope: ScopeType;
  /** The resolver key that reduces the resource to the scope. */
  resolver: ResolverKey;
  /**
   * Exact runtime authorization strategy for Candidate runtime routes.
   * Present only on candidate runtime entries; absent on Admin routes.
   * The runtime conformance test compares this field against the actual
   * Fastify onRoute metadata to detect strategy drift.
   */
  runtimeAuthz?: CandidateRuntimeAuthzStrategy;
  /** Optional resource spec (id source / list filter). */
  resource?: ResourceSpec;
  /**
   * Single unambiguous audit action emitted by this route. Conditional routes
   * that can emit different actions intentionally omit this advisory field.
   */
  auditAction?: AuditActionKey;
  /** Whether the route touches a sensitive resource (extra audit/scrutiny). */
  sensitive: boolean;
  /**
   * Proctor route-access policy (ADR-015 §8). REQUIRED on every entry — never
   * inferred at runtime from permission membership. The conformance test
   * enumerates EVERY registry entry.
   */
  proctorAccess: ProctorAccessValue;
  /** Principal domain this route accepts (ADR-030 D9.3). */
  principalScope: "account" | "candidate_runtime";
  /** ADR migration stage that will enforce this entry. */
  migrationStage: number;
}

/** Stable registry key. */
export function registryKeyFor(
  e: Pick<RoutePermissionRegistryEntry, "method" | "path">,
): string {
  return `${e.method} ${e.path}`;
}

// ───────────────────────── Registry (ADR §8) ─────────────────────────

export const ROUTE_PERMISSION_REGISTRY: readonly RoutePermissionRegistryEntry[] =
  [
    // ── auth (mostly public/self) ──
    {
      // ADR-017 D7: the email test is a SIDE-EFFECTING action; it is
      // gated by its own capability (system.email.test), never by a view
      // capability. Audited under `system.email.test` (best-effort, masked
      // recipient).
      method: "POST",
      path: "/email/test",
      legacyGate: "Admin",
      permission: Permission.SystemEmailTest,
      scope: Scope.System,
      resolver: "system",
      auditAction: "system.email.test",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },

    // ── Candidate runtime (own-scope) ──
    {
      method: "GET",
      path: "/candidate/exams",
      legacyGate: "Candidate",
      permission: Permission.ExamTake,
      scope: Scope.OwnAttempt,
      resolver: "organization",
      runtimeAuthz: { kind: "candidate_context" },
      sensitive: false,
      proctorAccess: "not_applicable",
      principalScope: "candidate_runtime",
      migrationStage: 7,
    },
    {
      method: "GET",
      path: "/candidate/exams/:examId",
      legacyGate: "Candidate",
      permission: Permission.ExamTake,
      scope: Scope.OwnAttempt,
      resolver: "exam",
      runtimeAuthz: {
        kind: "exam_eligibility",
        resourceIdKey: "examId",
        eligibilityDenialMode: "resource_not_found",
      },
      sensitive: false,
      proctorAccess: "not_applicable",
      principalScope: "candidate_runtime",
      migrationStage: 7,
    },
    {
      method: "POST",
      path: "/attempts/:examId/queue",
      legacyGate: "Candidate",
      permission: Permission.AttemptStart,
      scope: Scope.OwnAttempt,
      resolver: "exam",
      runtimeAuthz: {
        kind: "exam_eligibility",
        resourceIdKey: "examId",
        eligibilityDenialMode: "resource_not_found",
      },
      sensitive: false,
      proctorAccess: "not_applicable",
      principalScope: "candidate_runtime",
      migrationStage: 7,
    },
    {
      method: "POST",
      path: "/attempts/:examId/start",
      legacyGate: "Candidate",
      permission: Permission.AttemptStart,
      scope: Scope.OwnAttempt,
      resolver: "exam",
      runtimeAuthz: {
        kind: "exam_eligibility",
        resourceIdKey: "examId",
        eligibilityDenialMode: "permission_denied",
      },
      sensitive: false,
      proctorAccess: "not_applicable",
      principalScope: "candidate_runtime",
      migrationStage: 7,
    },
    {
      method: "GET",
      path: "/attempts/:id",
      legacyGate: "Candidate",
      permission: Permission.AttemptViewOwn,
      scope: Scope.OwnAttempt,
      resolver: "attempt",
      runtimeAuthz: {
        kind: "own_attempt",
        resourceIdKey: "id",
      },
      sensitive: false,
      proctorAccess: "not_applicable",
      principalScope: "candidate_runtime",
      migrationStage: 7,
    },
    {
      // P4-1 §G.2 drift closure: the CandidateTakeSnapshot unified endpoint
      // (P0/L0 authority). Same own_attempt semantic as GET /attempts/:id.
      method: "GET",
      path: "/candidate/attempts/:attemptId/take",
      legacyGate: "Candidate",
      permission: Permission.AttemptViewOwn,
      scope: Scope.OwnAttempt,
      resolver: "attempt",
      runtimeAuthz: {
        kind: "own_attempt",
        resourceIdKey: "attemptId",
      },
      sensitive: false,
      proctorAccess: "not_applicable",
      principalScope: "candidate_runtime",
      migrationStage: 7,
    },
    {
      method: "POST",
      path: "/attempts/:attemptId/answers/:questionId",
      legacyGate: "Candidate",
      permission: Permission.AttemptAnswerSave,
      scope: Scope.OwnAttempt,
      resolver: "attempt",
      runtimeAuthz: {
        kind: "own_attempt",
        resourceIdKey: "attemptId",
      },
      sensitive: false,
      proctorAccess: "not_applicable",
      principalScope: "candidate_runtime",
      migrationStage: 7,
    },
    {
      method: "POST",
      path: "/attempts/:attemptId/submit",
      legacyGate: "Candidate",
      permission: Permission.AttemptSubmit,
      scope: Scope.OwnAttempt,
      resolver: "attempt",
      runtimeAuthz: {
        kind: "own_attempt",
        resourceIdKey: "attemptId",
      },
      auditAction: "attempt.submit",
      sensitive: false,
      proctorAccess: "not_applicable",
      principalScope: "candidate_runtime",
      migrationStage: 7,
    },
    {
      method: "POST",
      path: "/attempts/:attemptId/heartbeat",
      legacyGate: "Candidate",
      permission: Permission.AttemptHeartbeatSend,
      scope: Scope.OwnAttempt,
      resolver: "attempt",
      runtimeAuthz: {
        kind: "own_attempt",
        resourceIdKey: "attemptId",
      },
      sensitive: false,
      proctorAccess: "not_applicable",
      principalScope: "candidate_runtime",
      migrationStage: 7,
    },
    {
      // ADR-030 D8 (#645): the NEW device asks for a short-lived,
      // non-bearer request id binding (attempt, its own session). Own-attempt
      // ownership only — no staff permission and no capability beyond the
      // existing candidate runtime gate.
      method: "POST",
      path: "/attempts/:attemptId/lease/takeover-request",
      legacyGate: "Candidate",
      permission: Permission.AttemptStart,
      scope: Scope.OwnAttempt,
      resolver: "attempt",
      runtimeAuthz: {
        kind: "own_attempt",
        resourceIdKey: "attemptId",
      },
      sensitive: false,
      proctorAccess: "not_applicable",
      principalScope: "candidate_runtime",
      migrationStage: 7,
    },
    {
      // ADR-030 D8 step 3 (#645): the new device CAS-consumes its one-time
      // handoff and receives the new lease (cookie-only). Own-attempt
      // ownership; the handoff's session binding is the additional proof.
      method: "POST",
      path: "/attempts/:attemptId/lease/claim",
      legacyGate: "Candidate",
      permission: Permission.AttemptStart,
      scope: Scope.OwnAttempt,
      resolver: "attempt",
      runtimeAuthz: {
        kind: "own_attempt",
        resourceIdKey: "attemptId",
      },
      sensitive: false,
      proctorAccess: "not_applicable",
      principalScope: "candidate_runtime",
      migrationStage: 7,
    },
    {
      method: "POST",
      path: "/attempts/:attemptId/restore",
      legacyGate: "Candidate",
      permission: Permission.AttemptRestore,
      scope: Scope.OwnAttempt,
      resolver: "attempt",
      runtimeAuthz: {
        kind: "own_attempt",
        resourceIdKey: "attemptId",
      },
      sensitive: false,
      proctorAccess: "not_applicable",
      principalScope: "candidate_runtime",
      migrationStage: 7,
    },
    {
      method: "GET",
      path: "/scores/attempts/:attemptId",
      legacyGate: "Admin+Candidate",
      permission: Permission.ScoreOwnView,
      scope: Scope.OwnScore,
      resolver: "score",
      sensitive: false,
      proctorAccess: "not_applicable",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      // Authorized all-view attempt result (EXSEM-017 contract split): the
      // full representation incl. frozen standardAnswer. Same score resolver
      // arbitration as the candidate surface; the handler additionally
      // requires the all-view outcome (ScoreOwnView-only principals → 403).
      method: "GET",
      path: "/admin/attempts/:attemptId/result",
      legacyGate: "Admin",
      permission: Permission.ScoreAllView,
      scope: Scope.Attempt,
      resolver: "score",
      sensitive: false,
      proctorAccess: "not_applicable",
      principalScope: "account",
      migrationStage: 7,
    },

    // ── Questions (course scope) ──
    {
      method: "GET",
      path: "/questions",
      legacyGate: "Admin",
      permission: Permission.QuestionView,
      scope: Scope.Organization,
      resolver: "organization",
      resource: { type: "list", listOf: "question" },
      sensitive: false,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "GET",
      path: "/questions/:id",
      legacyGate: "Admin",
      permission: Permission.QuestionView,
      scope: Scope.Course,
      resolver: "question",
      sensitive: false,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "POST",
      path: "/questions",
      legacyGate: "Admin",
      permission: Permission.QuestionCreate,
      scope: Scope.Course,
      resolver: "course",
      resource: {
        type: "single",
        resourceType: "course",
        idSource: "body",
        idKey: "courseId",
      },
      sensitive: false,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "PATCH",
      path: "/questions/:id",
      legacyGate: "Admin",
      permission: Permission.QuestionUpdate,
      scope: Scope.Course,
      resolver: "question",
      sensitive: false,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "DELETE",
      path: "/questions/:id",
      legacyGate: "Admin",
      permission: Permission.QuestionDelete,
      scope: Scope.Course,
      resolver: "question",
      sensitive: false,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "POST",
      path: "/questions/import",
      legacyGate: "Admin",
      permission: Permission.QuestionImport,
      scope: Scope.Course,
      resolver: "course",
      resource: {
        type: "single",
        resourceType: "course",
        idSource: "body",
        idKey: "courseId",
      },
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },

    // ── Candidates (organization scope) ──
    {
      method: "GET",
      path: "/candidates",
      legacyGate: "Admin",
      permission: Permission.CandidateView,
      scope: Scope.Organization,
      resolver: "organization",
      resource: { type: "list", listOf: "candidate" },
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "POST",
      path: "/candidates",
      legacyGate: "Admin",
      permission: Permission.CandidateCreate,
      scope: Scope.Organization,
      resolver: "organization",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "PATCH",
      path: "/candidates/:id",
      legacyGate: "Admin",
      permission: Permission.CandidateUpdate,
      scope: Scope.Candidate,
      resolver: "candidate",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "POST",
      path: "/candidates/import",
      legacyGate: "Admin",
      permission: Permission.CandidateImport,
      scope: Scope.Organization,
      resolver: "organization",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },

    // ── Scores (admin all-scope) ──
    {
      method: "GET",
      path: "/exams/:id/scores",
      legacyGate: "Admin",
      permission: Permission.ScoreAllView,
      scope: Scope.Exam,
      resolver: "exam",
      resource: { type: "list", listOf: "score" },
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 7,
    },

    // ── Attempt admin / proctor (sensitive, attempt scope) — ADR §8 special mappings ──
    {
      method: "POST",
      path: "/admin/attempts/:attemptId/misconduct",
      legacyGate: "Admin",
      permission: Permission.AttemptMisconductMark,
      scope: Scope.Attempt,
      resolver: "attempt",
      auditAction: "attempt.misconductFlagged",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      method: "POST",
      path: "/admin/attempts/:attemptId/force-submit",
      legacyGate: "Admin",
      permission: Permission.AttemptForceSubmit,
      scope: Scope.Attempt,
      resolver: "attempt",
      auditAction: "attempt.forceSubmit",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      // ADR-030 D8 (#645): authorized device takeover — `mode: handoff`
      // advances the generation and mints a one-time handoff; `mode: revoke`
      // advances it and revokes the current lease. Both write their own audit
      // action, so the registry deliberately omits a single auditAction.
      // Admin-only + attempt scope (scoped Admin; Q12/C3): Proctor never
      // receives the permission.
      method: "POST",
      path: "/attempts/:attemptId/lease/takeover",
      legacyGate: "Admin",
      permission: Permission.AttemptDeviceTakeover,
      scope: Scope.Attempt,
      resolver: "attempt",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      method: "POST",
      path: "/admin/attempts/:attemptId/time-grants",
      legacyGate: "Admin",
      permission: Permission.AttemptTimeGrant,
      scope: Scope.Attempt,
      resolver: "attempt",
      auditAction: "attempt.timeGrant",
      sensitive: true,
      proctorAccess: "deferred",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      method: "GET",
      path: "/admin/attempts/:attemptId/timeline",
      legacyGate: "Admin",
      permission: Permission.AttemptTimelineView,
      scope: Scope.Attempt,
      resolver: "attempt",
      sensitive: true,
      proctorAccess: "assignment_scoped",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      // #866: read-only metadata projection; same capability boundary as the
      // timeline it complements.
      method: "GET",
      path: "/admin/attempts/:attemptId/answer-save-receipt-summary",
      legacyGate: "Admin",
      permission: Permission.AttemptTimelineView,
      scope: Scope.Attempt,
      resolver: "attempt",
      sensitive: true,
      proctorAccess: "assignment_scoped",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      method: "GET",
      path: "/admin/attempts/:attemptId/export",
      legacyGate: "Admin",
      permission: Permission.AttemptExport,
      scope: Scope.Attempt,
      resolver: "attempt",
      auditAction: "attempt.exported",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      method: "GET",
      path: "/admin/attempts/:attemptId/export/csv",
      legacyGate: "Admin",
      permission: Permission.AttemptExport,
      scope: Scope.Attempt,
      resolver: "attempt",
      auditAction: "attempt.exported",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 7,
    },

    // ── Proctor monitoring (exam/attempt scope) ──
    {
      method: "GET",
      path: "/admin/proctor/exams",
      legacyGate: "Admin",
      permission: Permission.ExamRoomView,
      scope: Scope.Organization,
      resolver: "organization",
      resource: {
        type: "list",
        listOf: "exam",
        filterSpec: "proctor-discoverable-exams",
      },
      sensitive: true,
      proctorAccess: "assignment_filtered_collection",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      method: "GET",
      path: "/admin/exams/:examId/proctor/attempts",
      legacyGate: "Admin",
      permission: Permission.ExamRoomView,
      scope: Scope.Exam,
      resolver: "exam",
      resource: { type: "list", listOf: "attempt" },
      sensitive: true,
      proctorAccess: "assignment_scoped",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      method: "GET",
      path: "/admin/attempts/:attemptId/proctor-events",
      legacyGate: "Admin",
      permission: Permission.AttemptTimelineView,
      scope: Scope.Attempt,
      resolver: "attempt",
      sensitive: true,
      proctorAccess: "assignment_scoped",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      // P4-1 §G.3 drift closure: the proctor-incident write is already
      // requireCapability-gated at runtime and records a distinct canonical
      // incident observation rather than changing attempt misconduct state.
      method: "POST",
      path: "/admin/attempts/:attemptId/proctor-incident",
      legacyGate: "Admin",
      permission: Permission.AttemptMisconductMark,
      scope: Scope.Attempt,
      resolver: "attempt",
      auditAction: "proctor.incident_marked",
      sensitive: true,
      // J4-I1B (ADR-015 §16): legacy audit-only marker; the grant is removed
      // from the Proctor preset, so the route is effectively Admin-only.
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 7,
    },

    // ── Grading (exam/attempt scope) — ADR §8 special mappings ──
    {
      method: "GET",
      path: "/admin/grading-queue",
      legacyGate: "Admin",
      permission: Permission.GradingQueueView,
      scope: Scope.Exam,
      resolver: "exam",
      resource: { type: "list", listOf: "attempt" },
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      method: "GET",
      path: "/admin/attempts/:attemptId/grading-details",
      legacyGate: "Admin",
      permission: Permission.GradingDetailView,
      scope: Scope.Attempt,
      resolver: "attempt",
      auditAction: "grading.detail_viewed",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      method: "POST",
      path: "/admin/attempts/:attemptId/grade-question",
      legacyGate: "Admin",
      permission: Permission.GradingScoreWrite,
      scope: Scope.Attempt,
      resolver: "attempt",
      auditAction: "grading.score_entered",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 7,
    },

    // ── Users (organization scope) ──
    {
      method: "GET",
      path: "/users",
      legacyGate: "Admin",
      permission: Permission.UserView,
      scope: Scope.Organization,
      resolver: "organization",
      resource: { type: "list", listOf: "user" },
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "POST",
      path: "/users",
      legacyGate: "Admin",
      permission: Permission.UserCreate,
      scope: Scope.Organization,
      resolver: "organization",
      auditAction: "user.create",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "PATCH",
      path: "/users/:id",
      legacyGate: "Admin",
      permission: Permission.UserUpdate,
      scope: Scope.Organization,
      resolver: "user",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "POST",
      path: "/users/:id/reset-password",
      legacyGate: "Admin",
      permission: Permission.UserPasswordReset,
      scope: Scope.Organization,
      resolver: "user",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "DELETE",
      path: "/users/:id",
      legacyGate: "Admin",
      permission: Permission.UserDelete,
      scope: Scope.Organization,
      resolver: "user",
      auditAction: "user.delete",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },

    // ── Exports ──
    {
      method: "GET",
      path: "/exams/:id/export/scores",
      legacyGate: "Admin",
      permission: Permission.ScoreExport,
      scope: Scope.Exam,
      resolver: "exam",
      auditAction: "export_scores",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 7,
    },

    // ── Courses ──
    {
      method: "GET",
      path: "/courses",
      legacyGate: "Admin",
      permission: Permission.CourseView,
      scope: Scope.Organization,
      resolver: "organization",
      resource: { type: "list", listOf: "course" },
      sensitive: false,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "GET",
      path: "/courses/:id",
      legacyGate: "Admin",
      permission: Permission.CourseView,
      scope: Scope.Course,
      resolver: "course",
      sensitive: false,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "POST",
      path: "/courses",
      legacyGate: "Admin",
      permission: Permission.CourseCreate,
      scope: Scope.Organization,
      resolver: "organization",
      auditAction: "course.create",
      sensitive: false,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "PATCH",
      path: "/courses/:id",
      legacyGate: "Admin",
      permission: Permission.CourseUpdate,
      scope: Scope.Course,
      resolver: "course",
      auditAction: "course.update",
      sensitive: false,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "DELETE",
      path: "/courses/:id",
      legacyGate: "Admin",
      permission: Permission.CourseDelete,
      scope: Scope.Course,
      resolver: "course",
      auditAction: "course.delete",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },

    // ── Import logs / audit logs / settings / system ──
    {
      method: "GET",
      path: "/admin/import-logs",
      legacyGate: "Admin",
      permission: Permission.AuditLogView,
      scope: Scope.Organization,
      resolver: "organization",
      sensitive: false,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "GET",
      path: "/admin/settings",
      legacyGate: "Admin",
      permission: Permission.SettingsView,
      scope: Scope.Organization,
      resolver: "organization",
      sensitive: false,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "GET",
      path: "/admin/settings/branding",
      legacyGate: "Admin",
      permission: Permission.SettingsView,
      scope: Scope.Organization,
      resolver: "organization",
      sensitive: false,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "PATCH",
      path: "/admin/settings/branding",
      legacyGate: "Admin",
      permission: Permission.SettingsUpdate,
      scope: Scope.Organization,
      resolver: "organization",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "GET",
      path: "/admin/audit-logs",
      legacyGate: "Admin",
      permission: Permission.AuditLogView,
      scope: Scope.Organization,
      resolver: "organization",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "GET",
      path: "/system/health",
      legacyGate: "Admin",
      permission: Permission.SystemHealthView,
      scope: Scope.System,
      resolver: "system",
      sensitive: false,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      // The dashboard is the BUSINESS summary surface (question/exam/
      // candidate/attempt aggregates) — Admin-only business observation. The
      // Maintainer preset does not hold it.
      method: "GET",
      path: "/system/dashboard",
      legacyGate: "Admin",
      permission: Permission.SystemBusinessSummaryView,
      scope: Scope.System,
      resolver: "system",
      sensitive: false,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      // ADR-017 D8: the diagnostics route gate is the operational
      // SystemDiagnosticsView capability; the business-integrity block inside
      // the response is projected server-side by the actor's
      // system.business_integrity.view capability (Admin-only). The registry
      // records the route gate; the field-level projection is enforced in the
      // handler (routes/system.ts).
      method: "GET",
      path: "/system/diagnostics",
      legacyGate: "Admin",
      permission: Permission.SystemDiagnosticsView,
      scope: Scope.System,
      resolver: "system",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },

    // ── Exam lifecycle ──
    {
      method: "GET",
      path: "/exams",
      legacyGate: "Admin",
      permission: Permission.ExamView,
      scope: Scope.Organization,
      resolver: "organization",
      resource: { type: "list", listOf: "exam" },
      sensitive: false,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "GET",
      path: "/exams/:id",
      legacyGate: "Admin",
      permission: Permission.ExamView,
      scope: Scope.Exam,
      resolver: "exam",
      sensitive: false,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "POST",
      path: "/exams",
      legacyGate: "Admin",
      permission: Permission.ExamCreate,
      scope: Scope.Course,
      resolver: "course",
      resource: {
        type: "single",
        resourceType: "course",
        idSource: "body",
        idKey: "courseId",
      },
      auditAction: "exam.create",
      sensitive: false,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "PATCH",
      path: "/exams/:id",
      legacyGate: "Admin",
      permission: Permission.ExamUpdate,
      scope: Scope.Exam,
      resolver: "exam",
      sensitive: false,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "POST",
      path: "/exams/:id/publish",
      legacyGate: "Admin",
      permission: Permission.ExamPublish,
      scope: Scope.Exam,
      resolver: "exam",
      auditAction: "exam.publish",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      method: "POST",
      path: "/exams/:id/close",
      legacyGate: "Admin",
      permission: Permission.ExamClose,
      scope: Scope.Exam,
      resolver: "exam",
      auditAction: "exam.close",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      method: "POST",
      path: "/exams/:id/unpublish",
      legacyGate: "Admin",
      permission: Permission.ExamUnpublish,
      scope: Scope.Exam,
      resolver: "exam",
      auditAction: "exam.unpublish",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "POST",
      path: "/exams/:id/extend",
      legacyGate: "Admin",
      permission: Permission.ExamExtend,
      scope: Scope.Exam,
      resolver: "exam",
      auditAction: "exam.extend",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "POST",
      path: "/exams/:id/cancel",
      legacyGate: "Admin",
      permission: Permission.ExamCancel,
      scope: Scope.Exam,
      resolver: "exam",
      auditAction: "exam.cancel",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "POST",
      path: "/exams/:id/archive",
      legacyGate: "Admin",
      permission: Permission.ExamArchive,
      scope: Scope.Exam,
      resolver: "exam",
      auditAction: "exam.archive",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "POST",
      path: "/exams/:id/publish-results",
      legacyGate: "Admin",
      permission: Permission.ExamResultPublish,
      scope: Scope.Exam,
      resolver: "exam",
      auditAction: "exam.publish_results",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      method: "DELETE",
      path: "/exams/:id",
      legacyGate: "Admin",
      permission: Permission.ExamDelete,
      scope: Scope.Exam,
      resolver: "exam",
      auditAction: "exam.delete",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "GET",
      path: "/exams/:examId/enrollments",
      legacyGate: "Admin",
      permission: Permission.ExamEnrollmentManage,
      scope: Scope.Exam,
      resolver: "exam",
      resource: { type: "list", listOf: "enrollment" },
      sensitive: false,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "POST",
      path: "/exams/:examId/enrollments",
      legacyGate: "Admin",
      permission: Permission.ExamEnrollmentManage,
      scope: Scope.Exam,
      resolver: "exam",
      sensitive: false,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "DELETE",
      path: "/exams/:examId/enrollments/:enrollmentId",
      legacyGate: "Admin",
      permission: Permission.ExamEnrollmentManage,
      scope: Scope.Exam,
      // Issue #286: the runtime gate anchors on the path's examId (durable
      // exam scope) — enrollment↔exam consistency is enforced in-transaction.
      resolver: "exam",
      sensitive: false,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "GET",
      path: "/admin/exams/:examId/admissions",
      legacyGate: "Admin",
      permission: Permission.ExamView,
      scope: Scope.Exam,
      resolver: "exam",
      resource: { type: "list", listOf: "candidate" },
      sensitive: false,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 8,
    },
    {
      method: "GET",
      path: "/admin/exams/:examId/candidates/status",
      legacyGate: "Admin",
      permission: Permission.ExamEnrollmentManage,
      scope: Scope.Exam,
      resolver: "exam",
      resource: { type: "list", listOf: "candidate" },
      sensitive: false,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },

    // ── Candidate fields ──
    {
      method: "GET",
      path: "/candidate-fields",
      legacyGate: "Admin",
      permission: Permission.CandidateFieldView,
      scope: Scope.Organization,
      resolver: "organization",
      resource: { type: "list", listOf: "candidate" },
      sensitive: false,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "POST",
      path: "/candidate-fields",
      legacyGate: "Admin",
      permission: Permission.CandidateFieldCreate,
      scope: Scope.Organization,
      resolver: "organization",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "PATCH",
      path: "/candidate-fields/:id",
      legacyGate: "Admin",
      permission: Permission.CandidateFieldUpdate,
      scope: Scope.Organization,
      resolver: "organization",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "DELETE",
      path: "/candidate-fields/:id",
      legacyGate: "Admin",
      permission: Permission.CandidateFieldDelete,
      scope: Scope.Organization,
      resolver: "organization",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      // P4-1 §G.1 drift closure: the import-template download is an
      // Admin-gated read of the candidate-field schema (Organization scope).
      method: "GET",
      path: "/candidate-fields/template",
      legacyGate: "Admin",
      permission: Permission.CandidateFieldView,
      scope: Scope.Organization,
      resolver: "organization",
      sensitive: false,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    // ── Role assignments — admin capability surface ──
    {
      method: "GET",
      path: "/roles/assignable",
      legacyGate: "Admin",
      permission: Permission.UserRoleAssign,
      scope: Scope.Organization,
      resolver: "organization",
      sensitive: false,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 8,
    },
    {
      method: "GET",
      path: "/users/:id/role-assignments",
      legacyGate: "Admin",
      permission: Permission.UserView,
      scope: Scope.Organization,
      resolver: "user",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 8,
    },
    {
      method: "POST",
      path: "/users/:id/role-assignments",
      legacyGate: "Admin",
      permission: Permission.UserRoleAssign,
      scope: Scope.Organization,
      resolver: "user",
      auditAction: "user.role_changed",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 8,
    },
    {
      method: "PATCH",
      path: "/role-assignments/:assignmentId",
      legacyGate: "Admin",
      permission: Permission.UserRoleAssign,
      scope: Scope.Organization,
      resolver: "organization",
      auditAction: "user.role_changed",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 8,
    },
    {
      method: "DELETE",
      path: "/role-assignments/:assignmentId",
      legacyGate: "Admin",
      permission: Permission.UserRoleAssign,
      scope: Scope.Organization,
      resolver: "organization",
      auditAction: "user.role_changed",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 8,
    },

    // ── Proctor-to-Exam assignments (ADR-015 §16, J4-I1C) — Admin-only ──
    {
      method: "POST",
      path: "/admin/exams/:examId/proctors",
      legacyGate: "Admin",
      permission: Permission.ExamProctorAssignmentManage,
      scope: Scope.Exam,
      resolver: "exam",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 8,
    },
    {
      method: "GET",
      path: "/admin/exams/:examId/proctors",
      legacyGate: "Admin",
      permission: Permission.ExamProctorAssignmentView,
      scope: Scope.Exam,
      resolver: "exam",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 8,
    },
    {
      method: "POST",
      path: "/admin/exams/:examId/proctors/:proctorUserId/revoke",
      legacyGate: "Admin",
      permission: Permission.ExamProctorAssignmentManage,
      scope: Scope.Exam,
      resolver: "exam",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 8,
    },

    // ── Teacher-to-Course assignments (issue #286) — Admin-only ──
    // Admin config surface: the carrier row grants ZERO capabilities and the
    // permissions below are never in the Teacher preset, so these routes stay
    // flat `requireCapability` (Organization scope, user resolver).
    {
      method: "POST",
      path: "/admin/users/:userId/course-assignments",
      legacyGate: "Admin",
      permission: Permission.CourseTeacherAssignmentManage,
      scope: Scope.Organization,
      resolver: "user",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 8,
    },
    {
      method: "GET",
      path: "/admin/users/:userId/course-assignments",
      legacyGate: "Admin",
      permission: Permission.CourseTeacherAssignmentView,
      scope: Scope.Organization,
      resolver: "user",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 8,
    },
    {
      method: "POST",
      path: "/admin/users/:userId/course-assignments/:courseId/revoke",
      legacyGate: "Admin",
      permission: Permission.CourseTeacherAssignmentManage,
      scope: Scope.Organization,
      resolver: "user",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 8,
    },

    // ── Grader-to-Exam assignments (issue #296) — Admin-only ──
    // Admin config surface: the carrier row grants ZERO capabilities and the
    // permissions below are never in the Grader preset, so these routes stay
    // flat `requireCapability` (Organization scope, user resolver).
    {
      method: "POST",
      path: "/admin/users/:userId/exam-assignments",
      legacyGate: "Admin",
      permission: Permission.ExamGraderAssignmentManage,
      scope: Scope.Organization,
      resolver: "user",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 8,
    },
    {
      method: "GET",
      path: "/admin/users/:userId/exam-assignments",
      legacyGate: "Admin",
      permission: Permission.ExamGraderAssignmentView,
      scope: Scope.Organization,
      resolver: "user",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 8,
    },
    {
      method: "POST",
      path: "/admin/users/:userId/exam-assignments/:examId/revoke",
      legacyGate: "Admin",
      permission: Permission.ExamGraderAssignmentManage,
      scope: Scope.Organization,
      resolver: "user",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 8,
    },

    // ── Exam incidents (ADR-014 routes) ──
    {
      method: "POST",
      path: "/admin/exams/:examId/incidents",
      legacyGate: "Admin",
      permission: Permission.IncidentCreate,
      scope: Scope.Exam,
      resolver: "exam",
      sensitive: true,
      proctorAccess: "assignment_scoped",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      method: "GET",
      path: "/admin/exams/:examId/incidents",
      legacyGate: "Admin",
      permission: Permission.IncidentView,
      scope: Scope.Exam,
      resolver: "exam",
      resource: { type: "list", listOf: "incident" },
      sensitive: true,
      proctorAccess: "assignment_scoped",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      method: "GET",
      path: "/admin/incidents/:incidentId",
      legacyGate: "Admin",
      permission: Permission.IncidentView,
      scope: Scope.Exam,
      resolver: "incident",
      sensitive: true,
      proctorAccess: "assignment_scoped",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      method: "POST",
      path: "/admin/incidents/:incidentId/investigate",
      legacyGate: "Admin",
      permission: Permission.IncidentInvestigate,
      scope: Scope.Exam,
      resolver: "incident",
      sensitive: true,
      proctorAccess: "assignment_scoped",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      method: "POST",
      path: "/admin/incidents/:incidentId/notes",
      legacyGate: "Admin",
      permission: Permission.IncidentInvestigate,
      scope: Scope.Exam,
      resolver: "incident",
      sensitive: true,
      proctorAccess: "assignment_scoped",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      method: "POST",
      path: "/admin/incidents/:incidentId/severity",
      legacyGate: "Admin",
      permission: Permission.IncidentInvestigate,
      scope: Scope.Exam,
      resolver: "incident",
      sensitive: true,
      proctorAccess: "assignment_scoped",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      method: "POST",
      path: "/admin/incidents/:incidentId/resolve",
      legacyGate: "Admin",
      permission: Permission.IncidentResolve,
      scope: Scope.Exam,
      resolver: "incident",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      method: "POST",
      path: "/admin/incidents/:incidentId/dismiss",
      legacyGate: "Admin",
      permission: Permission.IncidentResolve,
      scope: Scope.Exam,
      resolver: "incident",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      method: "POST",
      path: "/admin/incidents/:incidentId/actions",
      legacyGate: "Admin",
      permission: Permission.IncidentInvestigate,
      scope: Scope.Exam,
      resolver: "incident",
      sensitive: true,
      proctorAccess: "assignment_scoped",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      method: "POST",
      path: "/admin/incidents/:incidentId/attempts",
      legacyGate: "Admin",
      permission: Permission.IncidentInvestigate,
      scope: Scope.Exam,
      resolver: "incident",
      sensitive: true,
      proctorAccess: "assignment_scoped",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      method: "POST",
      path: "/admin/incidents/:incidentId/interruptions",
      legacyGate: "Admin",
      permission: Permission.IncidentInvestigate,
      scope: Scope.Exam,
      resolver: "incident",
      sensitive: true,
      proctorAccess: "assignment_scoped",
      principalScope: "account",
      migrationStage: 7,
    },

    // ── Admin Recovery Center (contract §5.4 / §6.3) ──
    // Admin-only organization-wide recovery queue + aggregate incident detail.
    // `IncidentRecoveryView` is granted ONLY to Admin (catalog.ts / presets.ts);
    // a Proctor with `incident.view` + active assignment is STILL denied
    // (proctorAccess: admin_only — the Recovery queue is not the runtime
    // incident surface, contract §15 adjudication). BOTH surfaces use the flat
    // `requireCapability` gate as the runtime authority; the repo owns all
    // fail-closed scope validation (org boundary + relationship graph) and
    // surfaces broken parent chains as 503 AUTHZ_UNAVAILABLE (queue + detail).
    {
      method: "GET",
      path: "/admin/recovery/incidents",
      legacyGate: "Admin",
      permission: Permission.IncidentRecoveryView,
      scope: Scope.Organization,
      resolver: "organization",
      resource: { type: "list", listOf: "incident" },
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 8,
    },
    {
      method: "GET",
      path: "/admin/recovery/incidents/:incidentId",
      legacyGate: "Admin",
      permission: Permission.IncidentRecoveryView,
      scope: Scope.Organization,
      resolver: "organization",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 8,
    },
    {
      method: "GET",
      path: "/admin/recovery/attempts/:attemptId",
      legacyGate: "Admin",
      permission: Permission.IncidentRecoveryView,
      scope: Scope.Organization,
      resolver: "organization",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 8,
    },
    {
      method: "GET",
      path: "/admin/recovery/exams/:examId",
      legacyGate: "Admin",
      permission: Permission.IncidentRecoveryView,
      scope: Scope.Organization,
      resolver: "organization",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 8,
    },

    // ── Proctor Recovery Center — Proctor Operations projections ──
    // Worklist: the narrow Proctor-OPERATIONS projection, consumed by BOTH
    // caller authorities — an Admin short-circuits to org-wide (compatibility
    // superset), a Proctor's collection filter is server-derived
    // (assignedProctorUserId from ctx) exactly like /admin/proctor/exams.
    // incident.view IS in the Proctor preset, so admin_only is structurally
    // impossible here (conformance). The response reports the effective
    // collectionScope so the UI never re-derives the policy (#606).
    {
      method: "GET",
      path: "/admin/proctor/incidents",
      legacyGate: "Admin",
      permission: Permission.IncidentView,
      scope: Scope.Organization,
      resolver: "organization",
      resource: {
        type: "list",
        listOf: "incident",
        filterSpec: "proctor-assigned-incidents",
      },
      sensitive: true,
      proctorAccess: "assignment_filtered_collection",
      principalScope: "account",
      migrationStage: 8,
    },
    // Narrow incident detail (row + events/notes + link metadata + summaries
    // within Proctor read authority). The incident resolver + assignment gate
    // give the canonical 404 for unassigned/foreign/nonexistent incidents;
    // allowedActions is capability-intersected, so a Proctor never sees
    // resolve/dismiss while an Admin caller legitimately does — rendering that
    // authority on the Proctor Operations surface is a product-surface rule
    // (#606), independent of this wire fact.
    {
      method: "GET",
      path: "/admin/incidents/:incidentId/detail",
      legacyGate: "Admin",
      permission: Permission.IncidentView,
      scope: Scope.Exam,
      resolver: "incident",
      sensitive: true,
      proctorAccess: "assignment_scoped",
      principalScope: "account",
      migrationStage: 8,
    },

    // ── Roster admission staff commands (ADR-030 D3, #645; first-round
    //    Admin-only; exam-scoped through the exam resolver). New-commitment
    //    routes (register, credential issue) are additionally guarded by the
    //    deployment product ceiling (admission.roster); corrections and
    //    revocations stay reachable when the ceiling has roster admission
    //    disabled (R2 keeps the shutdown path open).
    // Reverse enablement order (Q4-d): enable roster admission on an
    // already-published paper, judging the FROZEN snapshot. The candidate-
    // facing redemption endpoint is UNAUTHENTICATED by design (the
    // credential IS the proof; ADR-030 D3) — its legacy gate is public and
    // it carries no capability (the token's CAS is the authority).
    {
      // ADR-030 D6 (#645): AdmissionConsole read model — roster entries with
      // their current credential/session summaries.
      method: "GET",
      path: "/exams/:examId/roster",
      legacyGate: "Admin",
      permission: Permission.ExamRosterManage,
      scope: Scope.Exam,
      resolver: "exam",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      // ADR-030 D6 (#645): outbound credential state (never token/digest).
      method: "GET",
      path: "/exams/:examId/admission-credentials",
      legacyGate: "Admin",
      permission: Permission.ExamAdmissionCredentialRevoke,
      scope: Scope.Exam,
      resolver: "exam",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      // ADR-030 D6 (#645) / ADR-031 D2.7: admission-session state (never
      // token/digest). The read surface has its own read-only grant so the
      // list does not require the revoke command permission.
      method: "GET",
      path: "/exams/:examId/admission-sessions",
      legacyGate: "Admin",
      permission: Permission.ExamAdmissionSessionView,
      scope: Scope.Exam,
      resolver: "exam",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      // ADR-030 D6 (#645): active-lease read model; exposes
      // lease_generation as the authoritative expectedGeneration.
      method: "GET",
      path: "/exams/:examId/attempt-leases",
      legacyGate: "Admin",
      permission: Permission.AttemptDeviceTakeover,
      scope: Scope.Exam,
      resolver: "exam",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      // ADR-030 D3/D4 (#645): staff approval half of the session-reissue
      // delivery. It revokes the old session and marks the pending request
      // approved; it never creates a session or returns/sets a token.
      method: "POST",
      path: "/exams/:examId/admission-sessions/recovery-requests/:requestId/approve",
      legacyGate: "Admin",
      permission: Permission.ExamAdmissionSessionReissue,
      scope: Scope.Exam,
      resolver: "exam",
      auditAction: "admission.session.reissue",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      // ADR-031 D7.1 :1456-1462 (#645): the PROPOSE half of the federated
      // offline recovery handoff. It pins the console-selected federated
      // session, mints the one-time handoff code (persisted as its digest
      // only) and records the proposer; the plaintext goes to the operator
      // once and no session is touched.
      method: "POST",
      path: "/exams/:examId/admission-sessions/recovery-handoffs",
      legacyGate: "Admin",
      permission: Permission.ExamAdmissionSessionReissue,
      scope: Scope.Exam,
      resolver: "exam",
      auditAction: "admission.session.recover.propose",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      // ADR-031 D7.1 :1467-1476 (#645): the REVIEW half — a DIFFERENT
      // account re-judges the kill switches under the unified lock order,
      // revokes the candidate's sessions and approves the request; it never
      // mints or returns a token.
      method: "POST",
      path: "/exams/:examId/admission-sessions/recovery-requests/:requestId/confirm",
      legacyGate: "Admin",
      permission: Permission.ExamAdmissionSessionReissueApprove,
      scope: Scope.Exam,
      resolver: "exam",
      auditAction: "admission.session.recover.approve",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      method: "POST",
      path: "/exams/:examId/roster-admission/enable",
      legacyGate: "Admin",
      permission: Permission.ExamRosterManage,
      scope: Scope.Exam,
      resolver: "exam",
      auditAction: "exam.update",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "POST",
      path: "/exams/:examId/roster",
      legacyGate: "Admin",
      permission: Permission.ExamRosterManage,
      scope: Scope.Exam,
      resolver: "exam",
      auditAction: "admission.roster.register",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "PATCH",
      path: "/exams/:examId/roster/:entryId",
      legacyGate: "Admin",
      permission: Permission.ExamRosterManage,
      scope: Scope.Exam,
      resolver: "exam",
      auditAction: "admission.roster.update",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "DELETE",
      path: "/exams/:examId/roster/:entryId",
      legacyGate: "Admin",
      permission: Permission.ExamRosterManage,
      scope: Scope.Exam,
      resolver: "exam",
      auditAction: "admission.roster.revoke",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "POST",
      path: "/exams/:examId/admission-credentials",
      legacyGate: "Admin",
      permission: Permission.ExamAdmissionCredentialIssue,
      scope: Scope.Exam,
      resolver: "exam",
      auditAction: "admission.credential.issue",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "DELETE",
      path: "/exams/:examId/admission-credentials/:credentialId",
      legacyGate: "Admin",
      permission: Permission.ExamAdmissionCredentialRevoke,
      scope: Scope.Exam,
      resolver: "exam",
      auditAction: "admission.credential.revoke",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "DELETE",
      path: "/exams/:examId/admission-sessions/:sessionId",
      legacyGate: "Admin",
      permission: Permission.ExamAdmissionSessionRevoke,
      scope: Scope.Exam,
      resolver: "exam",
      auditAction: "admission.session.revoke",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },

    // ── Candidate binding commands (ADR-030 D2, #645; first-round
    //    Admin-only; candidate-scoped through the candidate resolver — the
    //    resolver registration is the D7 step-4 authorization vocabulary
    //    this slice ships). NOT gated by the product capability ceiling:
    //    binding is candidate identity management, not a roster-admission
    //    commitment.
    {
      method: "POST",
      path: "/candidates/:id/binding/bind",
      legacyGate: "Admin",
      permission: Permission.CandidateBindingBind,
      scope: Scope.Candidate,
      resolver: "candidate",
      auditAction: "candidate.binding.bind",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "POST",
      path: "/candidates/:id/binding/claim",
      legacyGate: "Admin",
      permission: Permission.CandidateBindingBind,
      scope: Scope.Candidate,
      resolver: "candidate",
      auditAction: "candidate.binding.claim",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "POST",
      path: "/candidates/:id/binding/unbind",
      legacyGate: "Admin",
      permission: Permission.CandidateBindingUnbind,
      scope: Scope.Candidate,
      resolver: "candidate",
      auditAction: "candidate.binding.unbind",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },
    {
      method: "POST",
      path: "/candidates/:id/binding/rebind",
      legacyGate: "Admin",
      permission: Permission.CandidateBindingRebind,
      scope: Scope.Candidate,
      resolver: "candidate",
      auditAction: "candidate.binding.rebind",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 6,
    },

    // ── Integration admin surface (ADR-031 D3.2/D5/D12, #645 PR-4 C4.5):
    //    the operator commands for the federated integration. Organization-
    //    scoped commands are flat capability gates; the candidate-scoped
    //    identity commands resolve through the candidate resolver. The two
    //    rebind review routes declare the Candidate scope of D3.2 but their
    //    URL resource is the request ROW — the from/to candidates are
    //    resolved and checked in-handler (server-resolved reviewer,
    //    D3.2 :901-903). Creating/enabling an issuer and creating an exam
    //    binding are the ceiling-gated new commitments; provisioning a
    //    federated candidate is Admin-gated and audited, intentionally
    //    not ceiling-gated (D3.2 :911-915). The read-only deployment
    //    surface carries NO audit action (只读无审计, D3.2 :896).
    {
      method: "POST",
      path: "/integration/issuers",
      legacyGate: "Admin",
      permission: Permission.IntegrationIssuerManage,
      scope: Scope.Organization,
      resolver: "organization",
      auditAction: "integration.issuer.create",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      method: "PATCH",
      path: "/integration/issuers/:issuerId",
      legacyGate: "Admin",
      permission: Permission.IntegrationIssuerManage,
      scope: Scope.Organization,
      resolver: "organization",
      auditAction: "integration.issuer.update",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      method: "PUT",
      path: "/integration/issuers/:issuerId/jit",
      legacyGate: "Admin",
      permission: Permission.IntegrationJitGrantManage,
      scope: Scope.Organization,
      resolver: "organization",
      auditAction: "integration.issuer.update",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      // D3.3 kill switch: same-transaction batch revocation of the issuer's
      // sessions; the audit row carries the revoked count + disabled
      // fingerprint. Not ceiling-gated (disabling is not a new commitment).
      method: "POST",
      path: "/integration/issuers/:issuerId/disable",
      legacyGate: "Admin",
      permission: Permission.IntegrationIssuerManage,
      scope: Scope.Organization,
      resolver: "organization",
      auditAction: "integration.issuer.disable",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      // D3.4 :959-963: rotation + expectedKeyFingerprint confirmation gate
      // lives in the command; refusal is a 409. Not ceiling-gated.
      method: "POST",
      path: "/integration/issuers/:issuerId/enable",
      legacyGate: "Admin",
      permission: Permission.IntegrationIssuerManage,
      scope: Scope.Organization,
      resolver: "organization",
      auditAction: "integration.issuer.enable",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      // D3.4 :944-958: permission-split trust-root command
      // (IntegrationIssuerKeyManage); audit carries before/after fingerprints
      // and the overlap window, never key material.
      method: "POST",
      path: "/integration/issuers/:issuerId/key-rotate",
      legacyGate: "Admin",
      permission: Permission.IntegrationIssuerKeyManage,
      scope: Scope.Organization,
      resolver: "organization",
      auditAction: "integration.issuer.key_rotate",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      method: "GET",
      path: "/integration/deployment",
      legacyGate: "Admin",
      permission: Permission.IntegrationIssuerManage,
      scope: Scope.Organization,
      resolver: "organization",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      method: "POST",
      path: "/integration/issuers/:issuerId/exam-bindings",
      legacyGate: "Admin",
      permission: Permission.IntegrationExamBindingManage,
      scope: Scope.Organization,
      resolver: "organization",
      auditAction: "integration.exam_binding.create",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      method: "PATCH",
      path: "/integration/exam-bindings/:bindingId",
      legacyGate: "Admin",
      permission: Permission.IntegrationExamBindingManage,
      scope: Scope.Organization,
      resolver: "organization",
      auditAction: "integration.exam_binding.update",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      method: "DELETE",
      path: "/integration/exam-bindings/:bindingId",
      legacyGate: "Admin",
      permission: Permission.IntegrationExamBindingManage,
      scope: Scope.Organization,
      resolver: "organization",
      auditAction: "integration.exam_binding.revoke",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      method: "POST",
      path: "/integration/candidates/provision",
      legacyGate: "Admin",
      permission: Permission.IntegrationFederatedCandidateProvision,
      scope: Scope.Organization,
      resolver: "organization",
      auditAction: "integration.candidate.provision",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      method: "POST",
      path: "/candidates/:id/external-identities",
      legacyGate: "Admin",
      permission: Permission.IntegrationIdentityBindingBind,
      scope: Scope.Candidate,
      resolver: "candidate",
      auditAction: "integration.identity_binding.bind",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      method: "POST",
      path: "/candidates/:id/external-identities/:bindingId/unbind",
      legacyGate: "Admin",
      permission: Permission.IntegrationIdentityBindingUnbind,
      scope: Scope.Candidate,
      resolver: "candidate",
      auditAction: "integration.identity_binding.unbind",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      method: "POST",
      path: "/candidates/:id/external-identities/rebind-requests",
      legacyGate: "Admin",
      permission: Permission.IntegrationIdentityBindingRebindRequest,
      scope: Scope.Candidate,
      resolver: "candidate",
      auditAction: "integration.identity_binding.rebind.request",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      method: "POST",
      path: "/integration/identity-binding-rebind-requests/:requestId/approve",
      legacyGate: "Admin",
      permission: Permission.IntegrationIdentityBindingRebindApprove,
      scope: Scope.Candidate,
      resolver: "candidate",
      auditAction: "integration.identity_binding.rebind.approve",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      method: "POST",
      path: "/integration/identity-binding-rebind-requests/:requestId/cancel",
      legacyGate: "Admin",
      permission: Permission.IntegrationIdentityBindingRebindRequest,
      scope: Scope.Candidate,
      resolver: "candidate",
      auditAction: "integration.identity_binding.rebind.cancel",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      // C5.8 external-result admin commands (D3.2 :886/:895). Pull-key
      // rotation: the plaintext is returned ONCE and only the SHA-256 digest
      // is stored (D8.6); the audit carries the rotation time, never key
      // material (D12 :1942). Not ceiling-gated (D3.2 :912-915 R2 list).
      method: "POST",
      path: "/integration/issuers/:issuerId/pull-key-rotate",
      legacyGate: "Admin",
      permission: Permission.IntegrationPullKeyManage,
      scope: Scope.Organization,
      resolver: "organization",
      auditAction: "integration.pull_key.rotate",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      // Delivery diagnostics (D8.4 :1643-1644): dead letters are visible to
      // the operator console so they can be triaged and requeued. 只读无审计 —
      // no audit action, same as the deployment info surface above.
      method: "GET",
      path: "/integration/result-deliveries",
      legacyGate: "Admin",
      permission: Permission.IntegrationResultDeliveryView,
      scope: Scope.Organization,
      resolver: "organization",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 7,
    },
    {
      // Dead-letter requeue (D8.4 :1645-1646): resets a dead delivery to
      // pending; the audit records the operator and the delivery charge
      // (D12 :1949). Not ceiling-gated (R2).
      method: "POST",
      path: "/integration/result-deliveries/:deliveryId/requeue",
      legacyGate: "Admin",
      permission: Permission.IntegrationResultDeliveryRequeue,
      scope: Scope.Organization,
      resolver: "organization",
      auditAction: "integration.result_delivery.requeue",
      sensitive: true,
      proctorAccess: "admin_only",
      principalScope: "account",
      migrationStage: 7,
    },
  ];

/**
 * Principal-domain declarations for the non-capability surface (ADR-030
 * D9.3; ADR-031 D8.6 :1712-1714 / D13 :2062-2066 adds the integration face):
 * the public admission entries, the two session-lifecycle routes and the
 * external Pull surface.
 *
 * These routes carry no capability declaration — that is the point. The
 * public redemption/recovery entries authenticate the CREDENTIAL, and
 * `/auth/me` + `/auth/logout` resolve a session principal without a
 * `CandidateActor`; `GET /integration/results` authenticates the ISSUER by
 * its Bearer API key digest — a non-Cookie, non-account principal, so its
 * own principal scope. The runtime boundaries remain the authority; this
 * table makes the declared principal domain explicit for consistency tests
 * (only `candidate_runtime` and `session_lifecycle` may accept an
 * `admission-session` cookie; the integration face reads no cookie at all).
 */
export interface SessionSurfaceRoute {
  method: HttpMethod;
  /** Full API-relative path (module grouping included). */
  path: string;
  principalScope: "public" | "session_lifecycle" | "integration";
}

export const SESSION_SURFACE_ROUTES: readonly SessionSurfaceRoute[] = [
  {
    method: "POST",
    path: "/admission-sessions/redeem",
    principalScope: "public",
  },
  {
    method: "POST",
    path: "/admission-sessions/recovery-request",
    principalScope: "public",
  },
  {
    method: "POST",
    path: "/admission-sessions/recovery-claim",
    principalScope: "public",
  },
  {
    // ADR-031 D7 :1252 / D13 :2048-2053 (#645): the federated LaunchGrant
    // redemption authenticates the one-time grant, exactly like the
    // credential entries — no capability declaration.
    method: "POST",
    path: "/federation/launch",
    principalScope: "public",
  },
  { method: "GET", path: "/auth/me", principalScope: "session_lifecycle" },
  { method: "POST", path: "/auth/logout", principalScope: "session_lifecycle" },
  {
    // ADR-031 D8.6 :1712-1714 / D13 :2062-2066 (#645 C5.9): the Pull surface
    // authenticates the ISSUER (Bearer API key digest, no Cookie) via the
    // mounted `authenticateIntegrationIssuer` boundary — declared here like
    // the credential entries, never in ROUTE_PERMISSION_REGISTRY: it has no
    // capability gate, and a registry entry would fake one (D8.6 :1714).
    method: "GET",
    path: "/integration/results",
    principalScope: "integration",
  },
];
