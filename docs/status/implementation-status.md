# Implementation Status

> Answers only: **what is implemented now**, **what is partially implemented**,
> and **what is currently limited**. For future work, see the GitHub Issues
> index [`docs/roadmap/post-mvp-issues.md`](../roadmap/post-mvp-issues.md). For
> the phase scope authority, see
> [`docs/roadmap/phase-roadmap.md`](../roadmap/phase-roadmap.md).

## Phase 1 — Minimal Deliverable Exam System: ✅ COMPLETE

Single-tenant, Admin + Candidate reliable exam loop:

- Internal default organization (single organization; `organizationId` data boundary).
- Admin bootstrap + local admin reset-password script.
- CandidateField configuration, Candidate creation + CSV import.
- Course creation, Question CSV import.
- Exam creation (`timed_window` / `deadline` / `untimed` paths), publish, Candidate enrollment/assignment.
- Candidate login (no organization slug), start exam, Answer Save Protocol,
  Submit Attempt, Auto grading.
- Result visible to Admin and Candidate; Result CSV export.
- Minimal AuditLog, structured pino logs, requestId, health endpoint, stable
  machine-readable error codes.
- E2E material journeys (happy path, resume) run as **blocking CI** (all
  shards pass on every PR).
- Docker Compose / health / basic deployment notes.

## Phase 2 — Exam Operation: ✅ GATE ITEMS IMPLEMENTED

Core exam loop items are implemented and verified. `deadline` / `untimed`
timing modes are implemented (#291 Phase A, PR #388). Durable admission-queue
gating is implemented (#292: durable `admittedAt`, fail-closed start gate,
atomic membership consume, restart-safe). The remaining item is the
`timed_sync` timing mode (semantics frozen in
`docs/contracts/timed-sync-semantics.md`; product activation deferred to the
B2 decision — the #292 admission runtime it would build on exists).

### Implemented

- ✅ Exam lifecycle: `draft → published → open → closed → archived` (+ `canceled`);
  all transitions via command functions.
- ✅ Disrupted attempt recovery (backend: heartbeat scanner writes `disrupted`
  on timeout; restore via the composed `restoreInterruptedAttempt` command —
  the candidate restore endpoint `POST /attempts/:attemptId/restore` is live
  and calls that command; the legacy `restoreAttempt` function/command is
  removed from production code and guarded by a structural test; REC-I3 Web
  direct-entry restore flow). REC-I4-I1 implements the ADR-013 Domain and
  PostgreSQL persistence foundation, including strict policy/snapshot defaults,
  durable interruption identity, append-only event/adjustment ledgers,
  conservative backfill, and tenant-scoped repositories. REC-I4-I2 (Engine
  Policy Seam) completes the runtime: atomic scanner disruption with episode
  creation, pure policy evaluator (strict/bounded_grace/operator_incident),
  lifecycle-only restore helper, composed restore command with deadline
  reconciliation, and a
  phased fail-closed migration (0022) with status/pointer CHECK constraint.
  REC-I4-I3A (Contract & Authoring Surface) freezes the public contract:
  candidate restore returns the `RestoreAttemptResponseSchema` (lifecycle +
  candidate-safe compensation summary; no internal evidence/ledger leak), Exam
  create/update expose the interruption policy authoring fields with ADR-013
  cross-field validation and draft-only mutation, attempt policy snapshots are
  confirmed immutable post-creation, and structural regression tests prevent
  legacy `restoreAttempt` / `disconnectedDuration` reintroduction.
  REC-I4-I3B1 (Operator Grant Engine Seam) implements the `grantAttemptTime()`
  engine command for operator-initiated time grants with `operationId`-keyed
  idempotency, ADR-013's frozen lock/reconcile order, and the append-only
  adjustment ledger. REC-I4-I3B2 closes the Admin product path:
  `Permission.AttemptTimeGrant`, the Attempt-scoped
  `POST /admin/attempts/:attemptId/time-grants` route, atomic compliance audit,
  PostgreSQL operation-ID race recovery, and Dashboard retry/cross-tab
  coordination. At J1 closeout the Proctor time-grant path was deferred pending
  M11 resource scope; that scope has since landed (J4-I1 CLOSED, 2026-08-02,
  PR #250), and under ADR-015 §13 the time grant stays **Admin-only** — Proctor
  has no grant path (the minimum Proctor activation covers Incident
  view/create/investigate only).
- ✅ Proctor intervention workflow (polling dashboard).
- ✅ Force submit (`POST /admin/attempts/:id/force-submit`,
  `requireCapability(AttemptForceSubmit)`).
- ✅ Admin operator time grant (`POST /admin/attempts/:id/time-grants`,
  `requireScopedCapability(AttemptTimeGrant, Attempt)`); under ADR-015 §13 it
  remains **Admin-only** even after M11 resource-scope delivery, so Proctor has
  no time-grant path.
- ✅ Misconduct marking (`POST /admin/attempts/:id/misconduct` +
  `/proctor-incident`, `requireCapability(AttemptMisconductMark)`).
- ✅ Proctor monitoring: visibility, polling (5s), event timeline, incident logging.
- ✅ Retake policy (enum + enrollment logic) + score strategy (highest/latest/first).
- ✅ Exam operation timeline + attempt timeline.
- ✅ Import/export job logs + larger result export (CSV scores + attempt JSON/CSV).
- ✅ Exam operation audit coverage.
- ✅ Diagnostics page (DB / Redis / scanner health).
- ✅ Manual grading queue and detail page (admin route + repo infrastructure;
  plain-text subjective-answer runtime, candidate-answer detail, and result
  flow closed in PRs #237/#238, 2026-07-31; rich content plus rich
  `text_response` answering subsequently shipped under ADR-019 and is now
  accepted/current).
- ✅ Result publishing modes (immediate / after_grading / manual).
- ✅ Client telemetry pipeline (logger → buffer → batch POST → sanitize → DB).
- ✅ Candidate/admin permission boundary enforced on every route.
- ✅ Durable admission queue (#292): `requireQueue` exams join a durable,
  restart-safe queue; admission is a durable server fact consumed atomically
  at attempt start; candidate queue panel + operator views derive from the
  durable rows.

### Deferred (Phase 2+ hardening)

- `timed_sync` timing mode (semantics frozen; `deadline` and `untimed` are
  implemented; the #292 admission runtime exists — the remaining gate is the
  B2 product-activation decision).

## Phase 3 — Collaboration, Permissions, Account Lifecycle: 🟡 PARTIALLY IMPLEMENTED

### Implemented (authorization infrastructure)

The authorization **infrastructure** is live (not "not started"):

- ✅ Capability-based authorization (`requireCapability`,
  `requireScopedCapability`, `requireOwnAttempt`, `requireExamEligibility`,
  `requireCandidateContext`).
- ✅ Permission catalog + role presets.
- ✅ Assignment-backed runtime authority (`loadAssignmentAuthority`,
  multi-role union, last-admin invariant, fail-closed contract).
- ✅ Candidate/admin permission boundary.
- ✅ Exam protocol foundation: `text_response` question type, `submitted_answers`
  physical column, submit freeze (SubmittedAnswersSnapshot), CandidateTakeSnapshot
  endpoint, deadline reconciliation, rubric two-layer storage, materialized
  grading workset (`attempt_grading_entries`), canonical terminal grading
  authority (`finalizeTerminalGrading`).
- ✅ Plain-text `text_response` product loop (CLOSED 2026-07-31, PRs #237/#238):
  authoring with rubric + optional reference answer, searchable accessible
  course selection, publish validation + frozen question snapshot, candidate
  metadata isolation, candidate multiline answering + submission, real Grading
  Queue UI discovery, manual grading + final result, and post-publish live-edit
  snapshot-freeze proof. Rich-text/WYSIWYG content and rich `text_response`
  answering subsequently shipped under ADR-019 and are now accepted/current;
  the generic ADR-008 final-answer submit barrier (answer-type-independent) is
  historical: **#302** is closed not planned / superseded, and normal-submit
  correctness is owned by the pre-submit flush plus the server-side locked
  submit/freeze path. The separate Exam 2.0 confirmation-barrier work
  (#1173, OPEN) is tracked independently; #302 does not settle it.
- ✅ Candidate answering runtime (P0 CLOSED): all MVP question types render,
  save/restore/submit; `deriveTakeExamView` pure function + transient reducer.
- ✅ Manual grading closeout (P1 CLOSED): grader views frozen submitted answers,
  scores subjective items, completes grading → `graded + fully_graded`.
- ✅ Email outbox + SMTP backend foundation (outbox table, 3 senders, retry
  policy, notification service, `POST /api/email/test`). See Known limitations.
- ✅ Email delivery runtime (P5-0 CLOSED, 2026-07-25, PR #210): resident worker
  with `FOR UPDATE SKIP LOCKED` claim, lock ownership, heartbeat, abandoned-lock
  recovery, and backlog/liveness diagnostics.
- ✅ ADR-011 accepted as the Notification and Email delivery architecture
  authority (two-channel Inbox + asynchronous Email outbox, resident worker,
  atomic business transaction, validated `PUBLIC_WEB_ORIGIN` / `actionPath`).
- ✅ Identity lifecycle (#297): staff invitation + Email password reset +
  account lifecycle hardening. Staff invitations are single-use, expiring,
  revocable token rows (`staff_invitations`, one OPEN invitation per
  org+email); the user account is created only at acceptance (no
  `is_active=false` "pending" overload). Email password reset uses per-user
  single-use tokens (`password_reset_tokens`, newest-token-wins, ≤1 open per
  user by partial unique index) with per-IP route limits and a per-account
  cooldown; request/consume responses are uniform (anti-enumeration). Raw
  tokens are 256-bit CSPRNG, only their SHA-256 hashes are stored, and they
  appear solely in the delivered email body (never in audit payloads, logs,
  or later API responses; the invitation acceptance URL is returned once to
  the inviting Admin so email-disabled deployments remain usable per ADR-011
  §12). Every identity mutation commits (authoritative state + audit fact +
  outbox row) in one transaction; SMTP failure only produces retryable
  outbox rows. Deactivation advances `auth_epoch` and burns outstanding
  reset tokens, so pre-deactivation JWTs/tokens cannot outlive a
  deactivate/reactivate cycle. Admin UI: UsersPage invitations panel;
  public UI: /invite/accept, /forgot-password, /reset-password.

See [`docs/architecture/authorization.md`](../architecture/authorization.md)
for the model details and
[`docs/adr/ADR-011-notification-and-email-delivery.md`](../adr/ADR-011-notification-and-email-delivery.md)
for the notification/email architecture.

### Not implemented (Phase 3 product work)

See [`docs/roadmap/post-mvp-issues.md`](../roadmap/post-mvp-issues.md) — the
GitHub Issues index (each item links to its Issue):

- Scoped staff role bundles **as product roles**: the M11
  resource-relationship slices are implemented (Proctor→Exam ADR-015;
  Teacher→Course #286 / PR #347; Grader→Exam #296 — scoped assignment
  carriers, Admin assignment APIs + UsersPage dialogs, per-request scope
  enforcement).


The remaining Phase 3 product work is sequenced as a hard module execution
order with real dependencies (not narrative sequence):

```text
P4 (RBAC MVP role switch) ✅ CLOSED
  → P5-0 (Email delivery runtime hardening) ✅ CLOSED (2026-07-25, PR #210)
  → P3 (result publishing closeout) ✅ CLOSED (2026-07-25, PR #211)
  → P5-N1 (Notification Inbox + result-published Email integration) ✅ CLOSED (2026-07-25, PR #213)
  → P6 (MVP ready closeout) ✅ CLOSED (2026-07-26, PR #215)
```

| Job  | True dependency                                | What it adds                                                                                      |
| ---- | ---------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| P4   | Authorization infrastructure implemented        | Final Admin/Teacher/Candidate product-role model on MVP routes. **CLOSED** (2026-07-24, tested commit `b4dc1d6`); see [`docs/archive/audits/P4-R1-FINAL-INDEPENDENT-REAUDIT-AND-CLOSEOUT.md`](../archive/audits/P4-R1-FINAL-INDEPENDENT-REAUDIT-AND-CLOSEOUT.md). |
| P5-0 | ADR-011 accepted; P4 closed in execution order (no semantic dependency on P3) | Resident, observable Email worker: lock/heartbeat/diagnostics; rename to `EmailDeliveryService`. **CLOSED** (2026-07-25, PR #210). |
| P3   | P4 closed                                       | Result-publishing closeout under the final role model + leak tests; stable transaction boundary for P5-N1. **CLOSED** (P3-R0 audit + P3-R1 test-only closeout: M8 Teacher publish API, M9 Teacher all-view result, M12 Teacher browser E2E, M13 concurrent idempotency). See [`docs/archive/audits/P3-R0-FINAL-ROLE-RESULT-PUBLISHING-REALITY-AUDIT.md`](../archive/audits/P3-R0-FINAL-ROLE-RESULT-PUBLISHING-REALITY-AUDIT.md), [`docs/archive/audits/P3-R1-FINAL-ROLE-RESULT-PUBLISHING-TEST-CLOSEOUT.md`](../archive/audits/P3-R1-FINAL-ROLE-RESULT-PUBLISHING-TEST-CLOSEOUT.md). |
| P5-N1| P4 + P5-0 + P3 closed                           | First operational notification: `result_published` Inbox + optional Email, atomically. **CLOSED** (2026-07-25, PR #213 merged; final review corrective merged in the same PR). See [`docs/archive/roadmap/P5-N1-notification-inbox-result-published-job-v2.md`](../archive/roadmap/P5-N1-notification-inbox-result-published-job-v2.md) and [`docs/archive/audits/P5-N1-I3-CLOSEOUT.md`](../archive/audits/P5-N1-I3-CLOSEOUT.md). |
| P6   | Preceding MVP blockers closed                   | MVP ready closeout. **CLOSED — implemented MVP subset release-ready** (2026-07-26, PR #215 merged; independent closeout PASS). See [`docs/archive/audits/P6-MVP-READY-REALITY-AUDIT.md`](../archive/audits/P6-MVP-READY-REALITY-AUDIT.md). |

**P6 release readiness:** the supported LAN/on-premise, single-organization
MVP deployment now has:

- production-safe required configuration;
- clean database migration and first-Admin bootstrap;
- app + PostgreSQL default Compose topology (Redis optional) — email outbox
  delivery runs as an in-process application loop (#320 CONVERGE); there is
  no separate email-worker service;
- serialized production migrations;
- bootstrap-pending state in the in-process email delivery loop lifecycle;
- PostgreSQL Inbox and Email outbox;
- delivery-loop heartbeat and diagnostics;
- clean production Docker build.

The ordering principle: define permissions first (P4), then harden the Email
base (P5-0), then close out result publishing (P3), then attach the first
notification onto the now-stable result-publication transaction (P5-N1).

- P2-1 Exam Authoring UI Flow has been removed from the active Phase 3 plan by
  scope decision.
- Staff invitation, Email password reset, and account lifecycle are
  implemented (#297 — see *Identity lifecycle* below). Production Email
  bodies render through pure zh-CN renderer functions sharing one content
  contract; the dead `EmailDeliveryService` enqueue abstraction and the
  placeholder `EmailType` values are deleted (#300 — closed as a convergence;
  no template engine / no backend i18n runtime by design, see ADR-011 §24).
- Second operational notification `exam_assigned` is live (#299 first slice
  under #402, ADR-011 §25): each new candidate enrollment commits atomically
  with its Inbox row and — when the candidate user has an email — one
  `exam_notification` outbox row; the action path is the authorized candidate
  exam list (`/exam/list`). Further events (schedule change, cancellation,
  grading assignment, announcements) remain deferred pending separate
  evidence.
- Plain-text `text_response` authoring UI flow and result loop are CLOSED
  (PRs #237/#238, 2026-07-31). Rich-text/WYSIWYG content and rich
  `text_response` answering subsequently shipped under ADR-019 and are now
  accepted/current. In this answer/content family there is no remaining
  submit-barrier follow-up: the generic ADR-008 Option-D barrier (**#302**) is
  closed not planned / superseded; normal-submit correctness is owned by the
  pre-submit flush plus the server-side locked submit/freeze path. The
  separate Exam 2.0 confirmation-barrier work (#1173, OPEN) is tracked
  independently.

## Product capability composition (#678 / ADR-022): 🟡 PHASE 3 PARTIAL — STATIC MINIMAL CEILING + STARTUP PREFLIGHT DELIVERED

Phase 1 is implemented: the closed Standard catalog and pure fail-closed
resolver in `packages/domain/src/productCapabilities.ts`, one server
composition root in `apps/api/src/product/compositionRoot.ts`, and the
read-only projection on the public `GET /api/system/public-config` response
(`PublicConfigResponseSchema` in `packages/contracts/src/system.ts`).

Phase 2 is partially implemented for the question write boundary: question
create/update derive their required capabilities from the final merged
material (`packages/domain/src/questionCapabilityDerivation.ts`) and are
rejected at the authoritative seam before the repository write
(`apps/api/src/product/questionWriteCapabilityGuard.ts` consumed by
`apps/api/src/routes/question.ts`); question import reuses the same ceiling
derivation per row — import final material is Plain by construction, judged
on preview and confirm alike, and a row beyond the deployment ceiling joins
the existing per-row error contract without being created; the resolver now
accepts bounded subsets of Standard with in-catalog dependency validation
(`question.text_response` requires `grading.manual`). No copy/duplicate
question route exists.

The exam publish seam is gated at the freeze boundary: `publishExam`
(`packages/exam-engine/src/examCommands.ts`) takes the caller-resolved
`ResolvedProductConfiguration` as a REQUIRED parameter, derives the required
capabilities of the rows re-read inside the publish transaction through the
shared derivation authority, and rejects unadmitted capabilities as a typed
validation error BEFORE the snapshot is materialized — a rejected publish
writes no exam row, and retained EXSEM-004 residue cannot bypass
re-acceptance on republish. The publish route consults the canonical
composition root per call (`apps/api/src/routes/exam.ts`). Draft
orchestration points (exam create / `questionIds` PATCH) are deliberately
ungated: a draft is not a commitment, and every channel (historical draft,
template prefill, direct API call, republish) converges on the publish
freeze gate. The demo/bootstrap seed fixture writes published exams
directly; it stays inside the always-resolved full Standard root and its
materials are plain objective, so it never exceeds the production ceiling
(EXSEM-020 freeze/completeness rules still apply to it).

Phase 3 is partially implemented on the server side: the static deployment
ceiling is selected by the `PRODUCT_PRESET` settings leaf (`standard`
default / `minimal`, `apps/api/src/config/settings.ts`, projected as
`product.preset` in `AppRuntimeConfig`), mapped to its canonical
configuration and resolved through the ONE domain resolver at the
composition root (single memoized instance; `resetResolvedProductConfigurationForTest`
is the only test seam). The resolver accepts the `minimal` preset with its
canonical `minimal` presentation (`MINIMAL_PRODUCT_CONFIGURATION`:
single_choice, true_false, Plain text_response + basic manual grading,
account admission, result publication — ADR-022 §10). `server.ts` resolves
the ceiling before any route or loop starts and runs the pre-switch
outstanding-obligation preflight (`apps/api/src/product/deploymentSwitchPreflight.ts`):
the six accepted obligation classes (published-awaiting-start,
open-eligible-without-attempt, queued/resumable, pending manual grading,
finalized-awaiting-publication, historical results) are enumerated from
persisted facts; a ceiling that would cut a concrete obligation refuses
startup naming the objects. Every known class currently derives an EMPTY
fulfillment requirement (kernel fulfillment per §4.1; Rich decoder/renderer
retained per §7), so Standard→bounded-subset and Standard→Minimal switches
are allowed — the rule table in `deploymentSwitchPreflight.ts` is the single
place where a future capability-gated fulfillment registers a requirement.
The web presentation layer is delivered: `ProductProjectionContext`
(`apps/web/src/contexts/ProductProjectionContext.tsx` +
`apps/web/src/lib/productProjection.ts`) consumes the public-config
projection fail-closed; question authoring prunes NEW-commitment types and
Rich slots through the single domain mapping `capabilityForQuestionType`;
nav items carry an optional `productCapability` (only the
`operator.monitoring` observation surface uses it — obligation faces stay
visible under every ceiling); the candidate queue stays driven by the
per-exam frozen `requireQueue` policy, independent of the projection.
Phase 3 browser-level acceptance is delivered: the E2E runner passes
`PRODUCT_PRESET` through to the API servers, and
`apps/e2e/e2e/minimal-objective.spec.ts` (projection pruning + ceiling write
rejection + five-objective journey) and
`apps/e2e/e2e/minimal-plain-manual.spec.ts` (Plain 简答 → grading workbench
→ manual publication → result flip) run green under a Minimal-booted
deployment; `capabilitySwitchPairing.test.ts` pairs ONE legacy Rich+简答
exam with a mid-lifecycle ceiling switch (full chain + new-commitment
rejection + real-time authorization); the Standard regression trio
(candidate-happy-path / rich-content / refresh-during-exam) stays
behavior-equivalent. Phase 4 (persisted configuration/CAS/draining) remains
open, and Phase 2 stays open for any further new-commitment seams a later
step identifies.

`enabled` means the deployment may make a **new** commitment. It does not
grant actor Permissions, enable a per-exam policy, or prove that an obligation
exists (pending manual grading, recovery, incidents, historical Rich content).

| Capability | Canonical owner | Current support / verification | Future boundary |
| --- | --- | --- | --- |
| `question.single_choice` | `QuestionType.SingleChoice` (`packages/domain/src/enums.ts`); wire enum in `QuestionSchema` | Implemented; exact-match `gradeQuestion`; catalog oracle | — |
| `question.multiple_choice` | `QuestionType.MultipleChoice`; `gradeQuestion` set comparison | Implemented; partial-scoring rule; catalog oracle | — |
| `question.true_false` | `QuestionType.TrueFalse`; `gradeQuestion` exact match | Implemented; catalog oracle | — |
| `question.fill_blank` | `QuestionType.FillBlank`; string matcher | Implemented; Plain-only, rich prompt rejected by `CreateQuestionRequestSchema`; catalog oracle | Structured fill_blank is a separate future issue |
| `question.text_response` | `QuestionType.TextResponse`; manual workset | Implemented; `isManualGradedQuestion` / `requiresManualGrading` oracle | Manual completion is intrinsic to this type, not separately disableable |
| `content.prompt.rich` | `Question.contentDocument` / `QuestionSnapshot.contentDocument` | Implemented; `classifyPersistedQuestionContent`; rich create-contract oracle | Math/Table/Code are content facets, not new types |
| `content.option.rich` | `Option.contentDocument` / `OptionSnapshot.contentDocument` | Implemented; rich option write rule; rich create-contract oracle | Same |
| `answer.text.rich` | `answerMode="rich"` for `text_response`; `validateAnswerForQuestion` | Implemented; `classifyPersistedRichAnswer`; answerMode contract oracle | Historical Rich answers remain readable if the capability is disabled |
| `grading.manual` | `isManualGradedQuestion` / `requiresManualGrading`; manual queue/completion | Implemented; predicate oracle | Structured rubric / multi-grader are separate capabilities |
| `admission.account` | Auth + Candidate Profile + Enrollment; `examEligibilityCapability` | Implemented; existing eligibility route tests | Federated launch and external result delivery shipped as the separate `admission.federated` / `integration.external_result` capabilities |
| `admission.queue` | Durable admission queue; per-exam `controlFlags.requireQueue` (`attempts.candidate.ts`) | Implemented; existing admission durability tests | Deployment capability does not force a queue |
| `admission.roster` | Roster entry/credential/session commands (`apps/api/src/routes/admissionRoster.ts`, `admissionRedemption.ts`); per-exam `controlFlags.requireRosterAdmission` | Implemented; registration/materialization, credential issue+redeem, session revoke, enable clearance; roster/dual-principal route tests | Federated launch and external result delivery shipped as the separate `admission.federated` / `integration.external_result` capabilities |
| `admission.provisional` | Derived credential/session kind (`roster_entry_id` null; ADR-031 SI6); provisional branch of `apps/api/src/routes/admissionRedemption.ts` | Implemented; provisional ticket issue/revoke, redemption, unbound identity, enable clearance, console reads; provisional admission tests | Federated launch and external result delivery shipped as the separate `admission.federated` / `integration.external_result` capabilities |
| `admission.federated` | Federated launch and the D7.1 offline recovery handoff (`apps/api/src/routes/federation.ts`, `admissionRecovery.ts`, `admissionRoster.ts`; LaunchGrant verification funnel in `apps/api/src/lib/federation/`) | Implemented; launch redemption with issuer/exam-binding/identity-binding re-checks, D7.1 propose/initiate/confirm/claim handoff, federated R2 withdrawal rehearsal, lock-order matrix; browser main-path journey on the admission pilot lane (`apps/e2e/e2e/federated-launch.spec.ts`). FEDERATED_LAUNCH envelope measured on real PostgreSQL (`federated-launch-envelope.test.ts`): no Argon2/password path, no outbound network call, exactly one asymmetric verification normally and at most two inside the key-overlap window, launch transaction bounded to the declared row classes | External result delivery shipped as `integration.external_result`, which depends on this capability when appended (ADR-031 D11.1) |
| `attempt.single_device` | Per-exam `controlFlags.requireSingleActiveDevice`; answer lease (`apps/api/src/lib/attemptLease.ts`, `packages/db/src/repository/attemptLeaseRepo.ts`) | Implemented; lease mint/bind/takeover E2E and route tests | — |
| `result.publication` | `publishResults`, `candidateResultVisibility`, publication mode (`scores.ts`) | Implemented; existing publication/visibility tests | External result delivery shipped as `integration.external_result`; its enqueue and read gates reuse this publication/visibility authority (ADR-031 D8.3) |
| `operator.monitoring` | Proctor monitoring routes gated by `Permission.ExamRoomView`; incident/recovery surfaces | Implemented; existing proctor/monitoring tests | Camera/AI proctoring is not supported |
| `integration.external_result` | Result convergence scan, webhook delivery loop and Pull API (`apps/api/src/lib/externalResult/`, `apps/api/src/plugins/externalResultLoop.ts`, `apps/api/src/routes/integrationResults.ts`; `externalResultOutboxRepo`); result-signing public key / algorithm / kid of the deployment integration read face (`integrationAdmin.ts`) | Implemented; real-PostgreSQL outbox/scan/repo tests (`externalResultOutboxRepo.test.ts`, `externalResultQueryRepo.test.ts`, `convergenceScan.test.ts`), local HTTP witness delivery tests (`externalResultLoop.test.ts`, `externalResultWebhookClient.test.ts`), Pull API tests (`integrationResults.test.ts`); `EXTERNAL_RESULT_ISOLATION` static guard in `config/architecture-policy.mjs` | `resultVersion` increments only under a future result-correction capability (EXSEM-009: no post-terminal re-grading; corrections are new delivery rows, never rewritten payloads); ceiling only gates new commitments: Pull reads, revocation and disabling are unaffected, and Pull is independent of the webhook; appending requires `admission.federated` (ADR-031 D11.1) |

The catalog-to-production drift oracles live in
`apps/api/src/product/capabilityEvidence.test.ts`; this table's row set and
order mirror `SUPPORTED_PRODUCT_CAPABILITIES` under the order-equality oracle
in `apps/api/src/product/implementationStatusCapabilityTable.test.ts`; the
HTTP projection is locked by `apps/api/src/routes/system.test.ts`.

## Phase 4 — Platformization and Integration: ⬜ NOT STARTED

Pass-to-proceed API, service tokens / API keys, webhooks, optional multiTenant,
SuperAdmin, tenant hierarchy/switcher, organizationSlug login, cross-tenant
audit, external log shipping. All Phase 4; none started — Issue-tracked
(#309–#313).

## Known limitations

- **Operational Control Plane (P7-E) is COMPLETE — on master** (merged via
  PR #282, 2026-08-12; E2A/E2B/E2C/E3 implemented; see
  [`docs/archive/audits/P7-E-OPERATIONAL-CONTROL-PLANE-CLOSEOUT.md`](../archive/audits/P7-E-OPERATIONAL-CONTROL-PLANE-CLOSEOUT.md)).
  **Disposition update (2026-10-24, converged 2026-10-25):**
  [ADR-023](../adr/ADR-023-remove-backup-evidence-subsystem.md) **declines
  and orders the removal of the backup-evidence subsystem** — the E2B
  ledger/read routes/evidence CLI, the E2C backup-posture and
  restore-readiness views, and the E3 operational-policy intent mechanism
  (ADR-023 amends ADR-017 to rev 5 and supersedes ADR-018 in part for this
  scope). **The removal is complete on master**: PR-A #814 (`91dc6ad6`,
  ADR), PR-B #815 (`bdc59b3c`, product code: routes, DTOs, the four
  permission keys, the evidence CLI, the Operations-page sections) and
  PR-C #816 (`cc318dd5`, the forward-only DROP migration `0045` with the
  evidence-preservation DO gate) are all merged. The applied migrations
  0031–0034 and the journal stay untouched. The Maintainer preset is
  re-baselined to exactly `system.health.view` +
  `system.diagnostics.view`; host backup/restore via
  `scripts/db-backup.sh` is retained unchanged, and the surviving operator
  obligations (recurring scratch-restore drills, the ADR-023 §2.7 upgrade
  gate) live in the deployment runbook. The E2B/E2C/E3 descriptions below
  are the pre-removal as-built record.
  The post-P7-E RBAC role-reality remediation (PR #284, 2026-08-13) further
  corrected the Admin authority + Maintainer observability boundary; ADR-017
  rev 4 + ADR-018 were accepted by the P7 final program closeout. See the
  **P7-F final readiness closeout**
  ([`docs/archive/audits/P7-F-FINAL-SYSTEM-READINESS-CLOSEOUT.md`](../archive/audits/P7-F-FINAL-SYSTEM-READINESS-CLOSEOUT.md))
  for the release-gate history and the **final program closeout**
  ([`docs/archive/audits/P7-FINAL-PROGRAM-CLOSEOUT.md`](../archive/audits/P7-FINAL-PROGRAM-CLOSEOUT.md))
  for the final gate matrix. **P7 is CLOSED (2026-08-14).** The RTO +
  retention mechanism (P7-CLOSE, PR #290: typed nullable RTO authority 30s..48h
  measured via automated restore-drill evidence, retention evidence ledger +
  readiness endpoint — execution stays host-only per
  ADR-017 D4) is implemented; **Gate P7-3 is PASS as the Product / Software
  Readiness Gate**: the deterministic clean-volume restore drill executed
  2026-08-14 records its measured duration (18 000 ms) as automated drill
  evidence, and the product's own ops-policy projection evaluated it against
  the declared RTO (3600 s) as **SATISFIED**, with the post-restore invariant
  suite green. Deployment Readiness (real scheduled retention +
  production-volume restore acceptance) is an explicit deployment-site runbook
  obligation (runbook §17; `scripts/db-backup.sh`).
  *(ADR-023, 2026-10-24: the product-side half of this mechanism — the typed
  RTO authority, the drill/retention evidence ledgers, and the readiness
  projections — is removed by ADR-023 (code in PR-B, tables in PR-C); the
  historical P7-3 PASS verdict stays as history. The deployment-site
  obligation in the preceding sentence is unaffected and remains the
  surviving backup/restore authority.)*
  ADR-017 revision 4 and ADR-018 are **ACCEPTED** (the PR #314 merge is the
  human acceptance event — an AI-written verdict alone is not acceptance).
  Deferred capabilities are
  Issue-tracked (index: [`docs/roadmap/post-mvp-issues.md`](../roadmap/post-mvp-issues.md)).
  - **E2A — Operational RBAC Boundary**: Maintainer is the **sixth** assignable
    human role (the **seventh** role preset counting the synthetic,
    non-assignable System — ADR-017 D2), preset holds ONLY `system.health.view` +
    `system.diagnostics.view` (the three E2B/E3 read views it held between
    P7-E and the ADR-023 PR-B removal are gone), zero business
    permissions. **Admin ↔ Maintainer mutual exclusion (D14)** enforced
    server-side transactionally under the org advisory lock on every
    assignment path (create/activate/promote/replace/seed), with write-skew
    concurrency tests. `POST /email/test` split off the diagnostics view into
    `system.email.test` (D7) with audit. Diagnostics domain split (D8):
    business-integrity block projected server-side by
    `system.business_integrity.view` (Admin-only) — Maintainer never receives
    it. Business dashboard gated Admin-only (`system.business_summary.view`).
  - **E2B — Backup Evidence Ledger** *(removed by ADR-023 — code in PR-B,
    tables in PR-C; description below is the pre-removal as-built record)*:
    typed `backup_runs` /
    `backup_run_events` / `restore_drill_runs` (NOT a generic event/settings
    store). SUCCESS requires artifact + readable + verification + durable
    commit (DB CHECK + partial-unique at most-one-success-per-operation);
    crash/idempotency/duplicate semantics tested. Operator evidence CLI
    (`backup-evidence.js`) records the operator's own `scripts/db-backup.sh`
    (`pg_dump -Fc` / `pg_restore`) outcomes at natural checkpoints
    (start / complete / fail / cold-import); restore drills recorded
    (automated vs operator-declared). Read-only
    `GET /system/backups` + `GET /system/restore-readiness` (Admin +
    Maintainer).
  - **E2C — Operations views** *(backup-posture and restore-readiness
    sections removed by ADR-023 in PR-B; health/diagnostics views remain)*:
    `/admin/operations` (health, backup posture,
    restore readiness, operational diagnostics; truthful NO EVIDENCE / NOT
    VERIFIED / warning states), capability-gated navigation (no dead business
    nav for Maintainer; direct business routes 403), E2E coverage.
  - **E3 — Operational Policy Intent** *(removed by ADR-023 — code in PR-B,
    table in PR-C; description below is the pre-removal as-built record)*:
    typed `backup_operational_policy`
    (safe ranges, CAS version, required reason, atomic audit); Admin sole
    intent owner (`system.ops.policy.manage`), Maintainer read-only
    (`system.ops.policy.view`); DESIRED vs OBSERVED vs STATUS projection
    (RPO SATISFIED/NOT_SATISFIED/UNKNOWN/NOT_CONFIGURED; retention truthfully
    NOT_ENFORCED; drill cadence with automated vs declared source). Intent
    never binds infrastructure.
  - **Decision gates (E3)**: `backup.trigger`, `backup.schedule.manage`,
    `backup.retention.manage`, `service.restart` → **DEFERRED (NO-GO)** with
    explicit rationale (host cron/scripts remain execution authority; see
    [`docs/archive/audits/P7-E3-DECISION-GATES.md`](../archive/audits/P7-E3-DECISION-GATES.md)).
    *(ADR-023, 2026-10-24: the three `backup.*` gates are upgraded from
    deferred to **declined** — the subsystem they would have gated no longer
    exists as a future surface; `service.restart` keeps this NO-GO record
    and its ADR-017 D5 future-gate disposition unchanged.)*
    Email worker/runtime settings stay env + restart-required (no confirmed
    online-edit requirement).
  - **E0 residue**: `DEADLINE_SCAN_INTERVAL_MS` canonical-loader bypass
    fixed; env-example gaps, unused `redisdata` volume, and test-script port
    defaults fixed; remaining E0 findings reconciled (FIXED / SUPERSEDED /
    ACCEPTED) in the closeout audit.
- **Interruption time compensation**: REC-I3 implements candidate direct-entry
  restore. REC-I4-I1 implemented the persistence foundation (ADR-013 `strict`
  default, explicit bounded caps, operator attribution, episode identity,
  append-only adjustment ledger). REC-I4-I2 (Engine Policy Seam) delivers
  runtime compliance: restore goes through the composed
  `restoreInterruptedAttempt` command (the legacy `restoreAttempt`
  function/command is no longer used in production; the candidate restore
  endpoint `POST /attempts/:attemptId/restore` remains live), and the heartbeat
  scanner, deadline scanner, and
  candidate/admin submit paths all thread a `SubmitInterruptionResolution` so
  every `disrupted → submitted` terminalization appends a `terminalized` event
  with a context-specific reason code. REC-I4-I3A (Contract & Authoring
  Surface) freezes the public contract: candidate restore returns
  `RestoreAttemptResponseSchema` (lifecycle + candidate-safe compensation
  summary; no internal evidence/ledger leak), Exam create/update expose the
  interruption policy authoring fields with ADR-013 cross-field validation and
  draft-only mutation, and attempt policy snapshots are confirmed immutable
  post-creation. REC-I4-I3B1 (Operator Grant Engine Seam) implements the
  `grantAttemptTime()` command: the ledger insert and deadline update through
  transaction-bound repositories, with `operationId`-keyed idempotency and
  ADR-013's frozen lock/reconcile order. REC-I4-I3B2 closes the Admin
  operator time-grant route, permission, audit transaction, and Dashboard
  product path. The exam incident authority (ADR-014 ACCEPTED) is now
  implemented for the Admin surface by J3
  (`REC-I6-I1-INCIDENT-PERSISTENCE-COMMANDS`) — **J3 is CLOSED on master**
  via PR #242 (merge commit `5b653c13`, 2026-08-01; see
  [`docs/archive/audits/REC-I6-I1-INCIDENT-RUNTIME-CLOSEOUT.md`](../archive/audits/REC-I6-I1-INCIDENT-RUNTIME-CLOSEOUT.md)).
  The Admin Incident runtime is implemented: five additive tables
  (migration `0023`), domain types/errors, repositories, nine canonical
  write commands, Admin-only permissions, API routes, audit actions, and
  the `grantAttemptTime()` optional `incidentId` operator path. The Admin
  Incident authority path is live. The Proctor Incident **backend** authority
  is **implemented for assigned Exams** by J4-I1 (CLOSED, 2026-08-02): an
  actively-assigned Proctor can `incident.view` / `incident.create` /
  `incident.investigate` on the Exam they are assigned to. The dangerous
  terminal authority is **NOT** granted to Proctor: `incident.resolve` /
  `incident.dismiss` (Admin-only terminal judgment), `AttemptTimeGrant`
  (Admin-only), `AttemptForceSubmit` (Admin-only), and
  `AttemptMisconductMark` (Admin-only; removed from the Proctor preset in
  J4-I1B per ADR-015 §13). The J4-R0 design contract
  (`M11-R0-PROCTOR-EXAM-SCOPE-CONTRACT`) is **CLOSED** — ADR-015 is
  **Accepted** (2026-08-02, PR #245)
  ([`docs/adr/ADR-015-proctor-exam-scope-authority.md`](../adr/ADR-015-proctor-exam-scope-authority.md))
  with reality audit
  ([`docs/archive/audits/M11-R0-PROCTOR-EXAM-SCOPE-REALITY-AUDIT.md`](../archive/audits/M11-R0-PROCTOR-EXAM-SCOPE-REALITY-AUDIT.md));
  it is documentation-only. **J4-I1 (runtime) is CLOSED** (2026-08-02,
  PR #250, merge commit `62f84407`) — Proctor-to-Exam assignment
  persistence, commands, Admin assignment API, resolver enforcement, and
  the minimum Proctor incident activation are implemented per ADR-015 §23
  (A → B → C → D); closeout:
  [`docs/archive/audits/M11-I1-PROCTOR-EXAM-ASSIGNMENTS-CLOSEOUT.md`](../archive/audits/M11-I1-PROCTOR-EXAM-ASSIGNMENTS-CLOSEOUT.md).
  The Proctor **product** Recovery Center UI (J6) is **IMPLEMENTED** (#303,
  PR #525: `ProctorRecoveryIncidentDetailPage` + Proctor recovery surface).
  The Admin Recovery Center UI (J5-I1B) is CLOSED: J5-R0 contract is ACCEPTED
  (see
  [`docs/contracts/admin-recovery-center.md`](../contracts/admin-recovery-center.md)),
  J5-I1A (read models) is CLOSED, and J5-I1B (admin recovery center UI)
  is CLOSED.
  System-generated incidents (#304) are **IMPLEMENTED (v1)** per the
  EXAM-304-SYSTEM-INCIDENTS-REALITY-AUDIT-1 freeze and ADR-014 §8 Gate A:
  closed System actor `system:incident-detector` holding
  `system.incident.create` (System preset only; zero human `incident.*`
  grants), exactly one bounded detector (the heartbeat-disruption episode), an
  internal-only System create command that atomically commits the incident and
  its interruption evidence link in one transaction, episode-derived
  deterministic UUID-v5 `operationId` dedupe riding the existing
  `exam_incident_events` operation-unique arbiter — completion requires the
  committed operation to match the System command identity AND the episode's
  canonical payload (`isMatchingCommittedOperation`, the same predicate as
  the engine's idempotency pre-read; a colliding operationId with a
  different command/payload surfaces as a counted, logged conflict, never a
  silent skip) — a heartbeat-cycle
  reconciliation leg that retries every committed heartbeat episode until its
  create operation commits (C1–C6 evidence on real PostgreSQL, including the
  operationId-collision conflict regression and the large-history
  storm/backpressure convergence evidence), canonical
  `incident.created` audit with the System actor identity, and PER_EPISODE
  re-arm (a later episode is a distinct source fact and MAY create a new
  incident; no attempt-level suppression). The System-Incident Time-Grant gate
  (ADR-014 §8 Gate B) stays CLOSED: `source=system_incident` keeps zero
  writers and no time authority.
- **Email runtime business caller (P5-N1 CLOSED)**: The Email delivery runtime
  (P5-0) is closed and P5-N1 is now closed: the first real `result_published`
  business caller (atomic publication → Inbox + outbox) is live, and the
  in-process email delivery loop — registered inside the API application
  (#320 CONVERGE) — drains the outbox asynchronously. The supported Compose
  topology is app + PostgreSQL (+ optional Redis) with no separate
  email-worker service. `POST /api/email/test` remains
  as the synchronous connectivity probe. Staff invitation / Email password
  reset / account lifecycle are implemented (#297 — see *Identity lifecycle*
  below); standalone self-registration is not a product flow.
- **Gate 0.5 (M10-F post-PR-197 rerun) is PASS — historical baseline**
  (verified 2026-07-24 on commit `f2a7a80`; the route counts below are that
  snapshot, not current inventory — the living authority is
  `apps/api/src/authz/routeRegistryConformanceWholeApp.test.ts`):
  the runtime route tree was re-captured via a Fastify `onRoute`
  hook over the full production composition and reconciles exactly — **91
  primary application routes** (131 raw registrations = 91 + 40 auto-generated
  HEAD aliases), **81 capability/ownership-gated** (65 flat + 16
  scoped/resource-aware), **10 non-gated** (4 authenticate-only, 5 public, and
  1 intentionally disabled public endpoint),
  **0 `requireRole` route preHandlers**, **0 `requirePermission` route
  consumers**, **0 `users.role`/JWT-role authority decisions**, registry ↔
  runtime 81/81 MATCH with zero drift. The final repository gate `pnpm verify`
  was executed in full during the P4-V0 re-issue and **passed (exit 0)**; the
  grouped suite file/test counts were corrected against real `vitest run` output.
  Full evidence:
  [`docs/archive/audits/P4-V0-GATE-0.5-BASELINE-VERIFICATION.md`](../archive/audits/P4-V0-GATE-0.5-BASELINE-VERIFICATION.md).
  Gate 0.5 was re-verified during P4-R1 closeout on commit `b4dc1d6` (the
  conformance suite and the whole-application regression lock both pass); the
  baseline remains PASS. P4 is **CLOSED** — see
  [`docs/archive/audits/P4-R1-FINAL-INDEPENDENT-REAUDIT-AND-CLOSEOUT.md`](../archive/audits/P4-R1-FINAL-INDEPENDENT-REAUDIT-AND-CLOSEOUT.md).

## Secure-observability hardening (#800 campaign): ✅ MERGED TO MASTER

Delivered 2026-11-09 via PRs #922/#923/#924/#926 (merge SHAs `647b5ab0` /
`322e3c55` / `0e58a5fd` / `2ea4ab82`); decision gates #864/#865/#925 closed
with evidence. As-built authorities: ADR-025 (+ addenda),
`docs/contracts/observability.md`, `docs/contracts/api-contract.md`,
`docs/operations/save-failure-evidence.md`, `docs/architecture/exam-system/security-model.md`
(§15), `deploy/nginx/web.conf`.

- **Request correlation**: server-generated UUIDv4 `request.id` carried on
  the error envelope, the `x-request-id` response header (every
  Fastify-managed response), pino logs and HTTP audit metadata; forged
  client id headers never influence the value.
- **SaveAnswer investigation**: 200 `accepted:false` business rejections are
  correlated through the header id in candidate alerts + client telemetry
  (unverified-claim label); retries mint new ids; receipts/attempt state
  remain the business authority (worked example in the ops runbook).
- **Route privacy**: client-event `route` stored only as a closed-vocabulary
  SPA template (or `null`) at ingest AND re-projected on the proctor-timeline
  read; historical raw bytes age out via the 30-day retention (at-rest
  residual accepted by owner decision).
- **Log privacy**: no raw client URL/query in pino request lines, authz/error
  logs, or the nginx access log; nginx `error_log` stays at `error` level
  (owner Decision A — bounded raw-request-line risk accepted).
- **Honest unverified boundaries**: `INFRA_LOG_ACCESS = NOT_VERIFIED` (no
  production log-permission evidence); backup retention and third-party
  collectors UNKNOWN (operator policy); compose log-rotation caps pending an
  owner decision (archive item O3).

## E2E status

E2E is **enabled and runs as blocking CI**. The `e2e` job in
`.github/workflows/ci.yml` runs the suite in 2 Playwright-native shards and
gates every PR; a dedicated LAN HTTP job additionally drives
`production-lan-http.spec.ts` against a production-mode build. No E2E spec
FILE is skipped at the suite level; conditional test-level skips (when a
spec's declared topology precondition is absent) are a test-level condition,
not a disabled spec.