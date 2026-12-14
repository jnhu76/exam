# J5-R0 — Admin Recovery Center Contract

> Status: **ACCEPTED / CLOSED**
> Type: Product/API/read-model authority contract
> Accepted: 2026-08-02
> Amended: 2026-08-04 by J5-I1A2 / PR #253 and J5-I1A3 amendment (§6.4)
>
> This contract defines authority. Runtime implementation is delivered by the
> J5-I1 slices.
>
> **2026-08-04 — §6.3 authorization amendment (J5-I1A2 / PR #253).** The
> aggregate detail read changed from `scope Exam + incident resolver` to
> `scope Organization + organization resolver + repository-owned fail-closed
> graph validation`. Reason: ADR-010 §3.9 freezes `broken_parent_chain` as
> 403, while this Admin audit/read surface requires corrupted-graph
> conditions to surface as 503 AUTHZ_UNAVAILABLE. See §6.3 for the full
> amendment.
>
> **2026-08-04 — §6.1 timeAdjustmentSummaries semantics clarification (J5-I1A2
> / PR #253).** `timeAdjustmentSummaries` contains exactly the
> `attempt_time_adjustments` rows referenced by THIS Incident's `time_grant`
> action identities (ADR-014 §7: `action_id` is the polymorphic referent). It
> is NOT the complete adjustment ledger of every referenced Attempt — the full
> per-Attempt ledger belongs to Attempt Operations Context. See §6.1.
>
> **2026-08-04 — §6.4 Attempt Operations Context frozen contract (J5-I1A3
> amendment).** Adds `GET /admin/recovery/attempts/:attemptId` as a frozen
> endpoint in J5-I1A. Freezes wire fields, ordering, error mapping,
> allowedActions semantics, and the semantic boundary between full per-Attempt
> ledger (§6.4 `timeAdjustments`) and incident-scoped summaries (§6.3
> `timeAdjustmentSummaries`). Updates §12 decomposition to add I1A3 as a
> sub-slice of I1A. See §6.4 and §12.
>
> **2026-08-04 — §6.3 additive projection (J5-I1B2 field mapping / Task 7a).**
> `attemptSummaries[].score` (nullable — null until graded, mirrors the
> attempt-detail wire) and `timeAdjustmentSummaries[]` gains
> `policy / source / beforeDeadline / afterDeadline / actorId`
> (the summary stays incident-scoped — the §6.1 boundary is unchanged).
> The Incident Detail UI requires these fields; the endpoint is the single
> authority (UI does not self-derive, does not multi-fetch). See §6.3.
>
> Authority chain: this contract consumes — and is bounded by — the already
> accepted/runtime authorities ADR-013, ADR-014, ADR-015. It does not redefine
> any Incident, Attempt, assignment, or interruption state machine. Where it
> appears to differ from those ADRs, the ADRs win.
>
> Related: [`recovery-operations-jobs.md`](../archive/roadmap/recovery-operations-jobs.md) §7 (J5
> planning sketch — superseded by this contract where they differ),
> [`ADR-014`](../adr/ADR-014-exam-incident-authority.md),
> [`ADR-015`](../adr/ADR-015-proctor-exam-scope-authority.md),
> [`../architecture/exam-system/incident-authority.md`](../architecture/exam-system/incident-authority.md),
> [`../archive/audits/M11-I1-PROCTOR-EXAM-ASSIGNMENTS-CLOSEOUT.md`](../archive/audits/M11-I1-PROCTOR-EXAM-ASSIGNMENTS-CLOSEOUT.md).
>
> **Current-vs-historical boundary (#614).** This contract mixes a
> point-in-time reality audit (2026-08-02) with frozen wire/product semantics.
> Where an "at audit time" claim says a Recovery surface does not exist yet,
> that is a **historical baseline statement**, superseded by later delivery:
> §13.1 (and `docs/status/implementation-status.md`) own the CURRENT delivery
> state — both the Admin Recovery Center (`/admin/recovery`) and the Proctor
> Operations surface (`/admin/proctor/recovery`) are live product
> projections. Superseded spots carry explicit markers: §2.1 note (operation
> identity rows), §2.2 (UI bullets), §5.4 (endpoint existence), §8.1/§8.2
> (force-submit/misconduct identity), §12 (slice statuses).

---

## 1. Purpose

Freeze the first product boundary of the Admin Recovery Center so that the
later implementation slices (J5-I1A–I1D) no longer invent scope on the fly.

This contract pins down, against the current `master` reality:

- what counts as the Recovery Center in the first version;
- what an Admin can see in that first version;
- which existing APIs/commands can be reused unchanged;
- which read models genuinely do not exist yet and must be added;
- which operator actions may be launched from the UI;
- how `operationId`, retry, reload, and dangerous-action safety must work;
- what is explicitly deferred to later jobs (J7 / P7 / future system-incident
  work).

The framing principle:

```text
J5 is the productization of recovery authority that already exists on master.
J5 is NOT a new recovery domain and does NOT create a second Incident,
Attempt, or assignment state machine.
```

The Recovery Center is a read + operate surface over:

- the ADR-014 Incident aggregate (implemented by J3 — CLOSED, PR #242);
- the ADR-013 interruption episode / time-adjustment ledger (REC-I4-I1/I2/I3B2);
- the canonical Admin operator commands (time grant, force submit, misconduct
  mark);
- the ADR-015 Proctor→Exam assignment authority (implemented by J4-I1 — CLOSED,
  PR #250).

---

## 2. Master reality audit (basis of this contract)

This section records the verified current capability on `master` after the
J4-I1 merge (PR #250, merge commit `62f84407`, 2026-08-02). Every later section
is constrained by what is actually implemented here, not by what the planning
sketch in `docs/archive/roadmap/recovery-operations-jobs.md` §7 wished for.

### 2.1 Reality table

| Capability | Current API/runtime (master) | Current UI (web) | Reusable for J5? | Gap |
| --- | --- | --- | --- | --- |
| Create Incident (exam-scoped) | `POST /admin/exams/:examId/incidents` (`incident.create` + Exam resolver + `proctorAccess: assignment_scoped` — NOT Admin-only; an actively assigned Proctor can create on their Exam) | none | yes, unchanged | UI |
| List Incidents by Exam | `GET /admin/exams/:examId/incidents` (`listByExam`; the repo's optional `statusFilter` is NOT exposed by the HTTP route — no query schema, status is never passed) | none | yes, unchanged | repo-only `statusFilter` needs HTTP exposure (see §5.3); no organization-wide queue; no `severity` / `type` / `candidateId` / `attemptId` / `assignedProctorUserId` / `createdFrom/To` / cursor filters |
| Incident detail | `GET /admin/incidents/:incidentId` (returns the core Incident row only; the Incident→Exam→Course→Organization chain is resolved internally by the authorization resolver — `findAuthorizationChain()` — and is NOT part of the HTTP response) | none | yes, unchanged | partial projection — see §6.3 |
| Incident investigate / notes / severity | `POST /admin/incidents/:incidentId/{investigate,notes,severity}` (`incident.investigate` + Incident resolver + `proctorAccess: assignment_scoped`) | none | yes, unchanged | UI |
| Incident resolve / dismiss | `POST /admin/incidents/:incidentId/{resolve,dismiss}` (`incident.resolve`, Admin-only terminal judgment) | none | yes, unchanged | UI |
| Link Incident action / attempt / interruption | `POST /admin/incidents/:incidentId/{actions,attempts,interruptions}` (`incident.investigate` + Incident resolver + `proctorAccess: assignment_scoped`, scope-quadruple-validated) | none | yes, unchanged | UI |
| Attempt timeline | `GET /admin/attempts/:attemptId/timeline` (scoped+enforced) | none (no Recovery Center) | yes, unchanged | UI |
| Attempt force submit | `POST /admin/attempts/:attemptId/force-submit` (`attempt.force_submit`, Admin-only; no `operationId` — state-idempotent for `submitted`/`grading`/`graded`, audit written only on a real transition, no operation receipt) | none | yes, unchanged | UI; reason optionality — see §8.1; operation identity — see §8.2 (J5-I1C0) |
| Attempt misconduct mark | `POST /admin/attempts/:attemptId/misconduct` (`attempt.misconduct.mark`, Admin-only; no `operationId` — re-flag overwrites the misconduct fact, every call writes a new audit, the server cannot distinguish a retry from an intentional re-mark) | none | yes, unchanged | UI; confirmation; operation identity — see §8.2 (J5-I1C0) |
| Admin operator time grant (+ optional `incidentId` link) | `POST /admin/attempts/:attemptId/time-grants` (`requireScopedCapability(AttemptTimeGrant)`); atomic audit + action link | none in Recovery Center | yes, unchanged | UI; reload target |
| Proctor→Exam assignment management | `POST /admin/exams/:examId/proctors`, `GET /admin/exams/:examId/proctors` (keyset), `POST /admin/exams/:examId/proctors/:proctorUserId/revoke` (Admin-only) | none | yes, unchanged | UI (Admin assignment surface) |
| Assigned-Proctor filter (queue) | `proctorAssignmentRepo.hasActiveAssignment` / `getProctorExamAssignment` exist; no Incident-list filter joins them | n/a | partially — filter requires an additive read query | additive read API |
| Interruption episode history (per attempt) | `attemptInterruptionRepo.findByAttempt` / `findLatestByAttempt`; events via `attemptInterruptionEventRepo.listByAttempt` | none | yes (repo level) | no Admin aggregate read endpoint; UI |
| Time-adjustment ledger (per attempt) | `attemptTimeAdjustmentRepo.listByAttempt` (repo level) | none | yes (repo level) | no Admin aggregate read endpoint; UI |
| Proctor monitoring (assignment-filtered) | `GET /admin/proctor/exams`, `GET /admin/exams/:examId/proctor/attempts`, `GET /admin/attempts/:attemptId/proctor-events` | `ProctorDashboardPage` / `ProctorWorkspacePage` (Admin-side, existing) | out of J5 MVP scope (Proctor-facing is J6) | n/a |
| Audit timeline (per target) | `auditLogRepo.listByTarget` (repo level) | none in Recovery Center | yes (repo level) | no Admin aggregate read endpoint; UI |

> **Superseded rows (operation identity), corrected 2026-09-25 (#614):** the
> force-submit and misconduct-mark rows above describe the pre-receipt wire
> ("no `operationId`", state-idempotent, reason optional). Since J5-I1C Slice
> 2 both commands require operation identity:
> `ForceSubmitWithOperationRequestSchema` (`operationId` + required `reason`
> 1..500) and `MisconductMarkWithOperationRequestSchema` (`operationId` +
> `severity` + required `notes`; `packages/contracts/src/attempt.ts`). §8.1 /
> §8.2 carry the same correction. The rows are retained as the audit-time
> baseline.

### 2.2 Authority facts frozen by this audit

- The Incident aggregate, its nine canonical commands, the Admin Incident API
  surface, append-only event history, scope-quadruple links, and the
  `grantAttemptTime()` optional `incidentId` path are **implemented** (J3,
  CLOSED, PR #242). The Admin Incident runtime is live.
- The Incident **write surface is NOT Admin-only as a whole**: create,
  investigate, notes, severity change, and action/attempt/interruption links
  are `permission + resource resolver + proctorAccess: assignment_scoped`.
  The Admin-only terminal judgment is exactly **`resolve` + `dismiss`**.
- The Proctor Incident **backend** authority is **implemented for assigned
  Exams** (J4-I1, CLOSED, PR #250): an assigned Proctor can
  `incident.view` / `incident.create` / `incident.investigate` (which covers
  notes, severity change, and evidence/action links within the granted
  investigate surface) **on the Exam they are actively assigned to**. This is
  a real backend runtime, not a future capability.
- The dangerous terminal authority is **NOT** granted to Proctor:
  `incident.resolve`（覆盖 dismissal；审计动作 `incident.dismissed`）(Admin-only terminal judgment),
  `AttemptTimeGrant` (Admin-only), `AttemptForceSubmit` (Admin-only),
  `AttemptMisconductMark` (Admin-only). `AttemptForceSubmit` and
  `AttemptMisconductMark` were **removed** from the Proctor preset and its
  sensitive projection in J4-I1B (ADR-015 §13); they remain valid Admin
  catalog permissions and the routes stay scoped.
- Unassigned Exam/Attempt/Incident access by a Proctor returns an
  anti-enumeration 404 `RESOURCE_NOT_FOUND` (byte-identical to the
  not-found shape); capability denial returns 403 `PERMISSION_DENIED`;
  resolver-infrastructure failure returns 503 `AUTHZ_UNAVAILABLE`.
- *(Historical baseline, 2026-08-02 — superseded; see §13.1.)* There is **no**
  Proctor-facing Recovery Center product UI (that is J6, NOT STARTED). The
  existing `ProctorDashboardPage` / `ProctorWorkspacePage` are Admin-side
  monitoring pages, not the J6 Proctor Recovery Center. **Current:** the
  Proctor Operations surface (`/admin/proctor/recovery`) is live (#303).
- *(Historical baseline, 2026-08-02 — superseded; see §13.1.)* There is **no**
  Admin Recovery Center product UI (this is J5, NOT STARTED). **Current:** the
  Admin Recovery Center (`/admin/recovery`) is live (J5-I1B CLOSED).

### 2.3 Boundary the audit deliberately draws

Do **not** confuse these two distinct statements:

```text
"Proctor Incident backend runtime is NOT implemented"        ← FALSE on master
"Proctor Incident product UI is NOT implemented"             ← TRUE (it is J6)
```

Earlier documentation that read "Proctor Incident runtime is NOT implemented"
or "Proctor activation still requires J4" is corrected elsewhere in this same
job (see `implementation-status.md` and `incident-authority.md`).

---

## 3. MVP product surface (frozen)

### 3.1 Product entry points

First-version routes (final path strings follow the existing frontend router
convention in `apps/web/src/lib/routes.ts`; the semantics, not the literal
slug, are what is frozen here):

```text
/admin/recovery                          — Admin Recovery Queue
/admin/exams/:examId/recovery            — Exam Recovery Detail
/admin/incidents/:incidentId             — Incident Detail
/admin/attempts/:attemptId/operations    — Attempt Operations Context
```

The Proctor→Exam assignment management surface is part of the J5 MVP because
the assignment authority is the input the rest of the Recovery Center filters
on; it is exposed in the Admin console (NOT the Proctor console — that is J6).

### 3.2 MVP product areas

1. **Admin Recovery Queue** — organization-wide, server-filtered Incident list.
2. **Exam Recovery Detail** — Exam-scoped recovery view.
3. **Incident Detail** — full authoritative incident projection (events, notes,
   linked actions/attempts/interruptions, allowed actions).
4. **Attempt Operations Context** — Attempt status, effective deadline,
   interruption history, time-adjustment ledger, timeline, allowed Admin
   actions.
5. **Proctor Assignment Management** — Admin assign/revoke/list for an Exam
   (consumes the existing Admin assignment API).

---

## 4. MVP data scope (frozen)

### 4.1 In scope — first version only

The first version of the Recovery Center handles only data the existing
authority already supports:

```text
- open / investigating / resolved / dismissed incidents
- incident severity (info | minor | major | critical)
- incident type (9-value ADR-014 enum)
- incident status
- linked Exam
- linked Attempt(s) / Candidate(s)
- incident events (append-only history)
- incident notes
- incident action links (time_grant | force_submit)
- incident attempt/interruption evidence links
- Attempt current status
- Attempt effective deadline
- interruption episodes / history (per attempt)
- time-adjustment ledger (per attempt)
- Attempt timeline
- Proctor assignments (active/revoked) for the Exam
- canonical Admin actions (time grant, force submit, misconduct mark)
- authoritative audit / navigation links
```

### 4.2 Explicitly NOT in J5 MVP

The following are **not** J5 MVP commitments and must not be implied as such.
They are deferred to J7 / P7 / future system-incident jobs:

```text
- stuck-grading repair / arbitrary grading reconciliation
- Email dead-letter / retry center
- worker health monitoring
- backup / restore warnings
- PostgreSQL repair tools
- startup reconciliation engine
- system-generated incidents
- media evidence / binary attachment storage
- Redis presence
- WebSocket / SSE live feed
- generic system operations / health center
- arbitrary SQL repair
- raw status / deadline mutation from the UI
- automatic incident classification
- full crash-reconciliation engine
```

A "stuck-grading repair" or "Email retry center" is its own future job with its
own authority; it is **not** smuggled into J5 just because the Recovery Center
is a convenient place to host a tab.

---

## 5. Recovery Queue (read model)

### 5.1 Queue goals

```text
- organization-wide Incident list (NOT per-Exam fan-out)
- server-side filtered and paginated
- stable pagination (no client-side "list all Exams, then fetch incidents per Exam")
- NO N+1 architecture
```

The queue must NOT be implemented as "the browser fetches every Exam and then
calls `GET /admin/exams/:examId/incidents` for each". That is a forbidden
read pattern for J5.

### 5.2 Filter dimensions (proposed)

The first version aims to support at least these queue filters (each must be
verified against reality during J5-I1A; any the existing API cannot serve
becomes an additive read API in J5-I1A, not a UI-only guess):

```text
examId
candidateId
attemptId
status           (open | investigating | resolved | dismissed)
severity         (info | minor | major | critical)
incidentType     (9-value enum)
createdFrom
createdTo
unresolvedOnly
assignedProctorUserId
cursor           (stable pagination)
limit
```

### 5.3 Read-model classification (frozen by this audit)

Every proposed filter is classified into exactly one bucket. The J5-I1A
implementation may not silently invent an endpoint that the audit classifies as
"requires additive read API".

| Bucket | Meaning |
| --- | --- |
| **Already implemented** | A master endpoint exists today and serves this directly. |
| **Repo reusable, HTTP API exposure required** | A master repo method or projection exists, but **no HTTP endpoint serves it today**; J5-I1A must add the route/query surface without changing the read shape. |
| **Requires additive read API / repository query** | No master read path serves this; J5-I1A must add it. The endpoint is **proposed**, not existing. |
| **Deferred** | Out of J5 MVP. |

Classification against the §5.2 dimensions (current master):

| Dimension | Bucket | Notes |
| --- | --- | --- |
| `examId` | Already implemented | `GET /admin/exams/:examId/incidents` (`listByExam`) |
| `status` | Repo reusable, HTTP API exposure required | `listByExam(statusFilter)` exists in the repo, but the HTTP route has no query schema and never passes `statusFilter` |
| `severity` | Requires additive read API | repo has no severity filter on the org-wide path |
| `incidentType` | Requires additive read API | repo has no type filter on the org-wide path |
| `candidateId` | Requires additive read API | no org-wide filter by candidate |
| `attemptId` | Requires additive read API | no org-wide filter by attempt anchor |
| `createdFrom` / `createdTo` | Requires additive read API | no time-range filter |
| `unresolvedOnly` | Repo reusable, HTTP API exposure required | derivable from `statusFilter = [open, investigating]`; same repo-only situation as `status` |
| `assignedProctorUserId` | Requires additive read API | needs a join against `exam_proctor_assignments` |
| `cursor` / `limit` | Requires additive read API | `listByExam` is unbounded; keyset pagination is the J4-I1C pattern to reuse |

### 5.4 Organization-wide queue endpoint (J5-I1A contract — LIVE since J5-I1A1, PR #252)

The organization-wide, multi-filter Incident queue below is LIVE
(J5-I1A1, PR #252); executable owner:
`GET /admin/recovery/incidents` in `apps/api/src/routes/incidents.admin.ts`,
projection contract §13.1. The route name is **frozen** by this contract
and follows the existing product-query route style
(`/admin/proctor/exams`). (The section's original "proposed, not yet
existing" framing described pre-J5-I1A1 master and is historical.)

```text
GET /admin/recovery/incidents
permission:      incident.recovery.view
scope:           Organization
resolver:        organization
proctorAccess:   admin_only
default order:   createdAt DESC, id DESC
cursor:          opaque keyset cursor encoding (createdAt, id)
```

`incident.recovery.view` is a dedicated Admin-only capability (J5-R0
adjudication). It is NOT `incident.view` — that permission is shared with
the Proctor preset (assignment-scoped), and the conformance test forbids an
`admin_only` route whose permission leaks into the Proctor preset.

The queue endpoint is Recovery-Center-specific enriched read model, NOT a
plain Incident CRUD collection — it must NOT be confused with the
assignment-scoped Proctor Incident API (`GET /admin/exams/:examId/incidents`).

**Queue item composition (frozen).** Every queue item MUST directly include
the display-required summaries — otherwise the frontend would re-create N+1 by
fetching names/status per row:

```text
- incident (core row)
- exam summary (title, status)
- primaryAttempt: AttemptSummary | null
- primaryCandidate: CandidateSummary | null
- linkedAttemptCount: number
- linkedCandidateCount: number
- activeProctors: ProctorSummary[]
```

Incident's `attemptId` / `candidateId` may be null; the queue row projects
the primary (anchor) attempt/candidate when present, plus counts for the
full membership. Complete linked-attempt/candidate detail is reserved for
the aggregate detail projection (§6.3) — do NOT embed all linked Attempts
in every queue row.

**`assignedProctorUserId` semantics (frozen).** The first version defines the
filter as **the current active assignment** — NOT the historical Proctor at
the time the Incident occurred. Historical attribution needs an
assignment-event projection, which is a different query semantic and is
deferred.

The endpoint must NOT be a client-side fan-out aggregator.

A generic `/recovery/items` super-aggregate model is **rejected** for J5 MVP:
the reality audit shows only one frozen, unified recovery-item type on master
(the ADR-014 Incident). The MVP stays Incident-centered. Other recovery
domains (grading, Email, backup) bring their own authority and are deferred.

---

## 6. Incident Detail projection

### 6.1 Required detail fields (UI authority)

The Incident Detail page must render an authoritative projection that covers
at least:

```text
- incident (id, type, severity, status, description, occurredAt, createdAt,
            reportedBy, resolution summary, resolvedAt/By, version)
- incident events (append-only, ordered by event_sequence)
- incident notes (from note_added events)
- linked attempts (membership)
- linked candidates
- linked interruption episodes (evidence)
- linked time grants / actions (action_type + action_id)
- exam summary (identity + scope)
- attempt summary (current status + effective deadline + score — score is
  nullable, null until graded; additive 2026-08-04, J5-I1B2 field mapping)
- current allowed actions (server-derived; see §7)
- version / concurrency token (for expectedVersion on writes)
- audit references / authoritative navigation links
```

`timeAdjustmentSummaries` contains exactly the `attempt_time_adjustments` rows
referenced by THIS Incident's `time_grant` action identities (ADR-014 §7:
`action_id` is the polymorphic referent — for `time_grant` it is the
`attempt_time_adjustments.id`). It is NOT the complete adjustment ledger of
every referenced Attempt: unrelated grants on the same Attempt (other
incidents, administrative adjustments with no incident) MUST NOT leak into
this Incident's projection. The complete per-Attempt ledger belongs to
Attempt Operations Context, not the Incident's linked-action projection. Each
`time_grant` action identity is fail-closed validated (the referenced
adjustment exists and its `attemptId` matches the action link's `attemptId`);
a `force_submit` action identity is validated as `actionId == attemptId`.
Broken referents surface as 503 AUTHZ_UNAVAILABLE, never a partial projection.
Each projected summary row carries the full adjustment facts
(`policy`, `source`, `beforeDeadline`, `afterDeadline`, `actorId`,
`eligibleSeconds`, `reasonText`) — additive 2026-08-04 (J5-I1B2 field
mapping): the Incident Detail UI renders them from this single endpoint.

### 6.2 Frontend MUST NOT derive

These fields cannot be computed by the frontend; they must come from a server
projection or be read-only displays of server-supplied data:

```text
- incident terminality (server status is the truth)
- action eligibility (server capability + resource scope + status)
- Attempt effective deadline (server-derived from the ledger)
- assignment authority (server assignment state, not a client guess)
- target resource organization (server scope quadruple)
- command idempotency outcome (server operationId replay result)
```

### 6.3 Aggregate vs multi-fetch (frozen: single aggregate endpoint)

The reality audit shows the detail projection CANNOT be assembled from
existing HTTP endpoints: Incident events, action links, Attempt memberships,
and interruption links are **repo-level reads only** (`listEventsByIncident`,
`listActionsByIncident`, `listAttemptsByIncident`,
`listInterruptionLinksByIncident`) — none is exposed by a route read handler.
The real options are therefore:

```text
A. one additive aggregate endpoint; OR
B. five/six granular read endpoints, composed by the frontend via multi-fetch
```

Option B is rejected for the same reasons it is rejected for the queue
(partial-success, per-statement snapshot skew, request count); it also risks
leaking Admin-only audit detail to the assignment-scoped Proctor read. The
decision is **frozen to A**:

```text
GET /admin/recovery/incidents/:incidentId

- Admin-only (permission incident.recovery.view, scope Organization,
  resolver organization, proctorAccess admin_only, sensitive true)
- authorization shape: flat capability gate + repo-owned fail-closed graph
  validation (see amendment below) — NOT the resource-resolver chain used
  by the assignment-scoped Incident routes
- reads Incident + events + notes + actions + Attempt memberships +
  interruptions + Exam/Attempt/Candidate summaries + audit references +
  allowed actions in ONE consistent snapshot (single aggregate SQL, or a
  read-only REPEATABLE READ transaction — the Incident version and the
  event/action lists must not come from different snapshots)
- carries `snapshotAt` and the Incident `version`
- the frontend MUST NOT assemble business state from multiple calls
```

**Authorization amendment (J5-I1A2, supersedes the original Exam/incident
resolver shape).** The original §6.3 draft froze
`scope Exam, resolver incident, resourceIdKey incidentId`. J5-I1A2 amends
this to `scope Organization, resolver organization` — the same shape the
queue endpoint (§5.4) already uses. The Recovery aggregate is hereby defined
as an **org-wide Admin read model**: a sensitive, Admin-only audit projection
whose entire resource graph (incident, exam, attempts, candidates, actions,
interruptions, audit references) is validated by the recovery repository
inside ONE org-scoped, fail-closed snapshot, not by the resource resolver.

This is NOT a resource-resolver bypass:

- The flat capability gate (`incident.recovery.view`, Admin preset only,
  `proctorAccess: admin_only`) remains the runtime authority for WHO may
  read the surface — identical to the queue.
- The repository owns the full graph validation the resolver would have
  performed, org-scoped end to end: missing or cross-org incident → 404;
  anchor/membership conflict, wrong-exam or cross-candidate linked
  attempts, broken candidate User joins, or an unparseable snapshot
  timestamp → 503 AUTHZ_UNAVAILABLE (fail closed, never a partial
  projection).
- Reason the resolver chain was dropped: ADR-010 §3.9 freezes the
  resource-resolver deny mapping, where a broken parent chain
  (`broken_parent_chain`) maps to **403 PERMISSION_DENIED**. The audit
  surface's fail-closed contract requires corrupted-graph conditions to
  surface as **503 AUTHZ_UNAVAILABLE** (data-integrity signal, not a
  caller-permission denial). Keeping the `incident` resolver would have
  forced the frozen 403 mapping onto parent-chain corruption; moving the
  scope decision into the repo lets the aggregate distinguish
  missing/cross-org (404) from corruption (503) without amending the
  frozen ADR-010 deny mapping.
- Every mutation the Recovery Center performs still goes through the
  canonical assignment-scoped command routes (§7), which keep the
  `incident` resource resolver. The aggregate is a READ model only.

The existing `GET /admin/incidents/:incidentId` remains the assignment-scoped
core Incident read (usable by Admin and the assigned Proctor) and stays lean —
it does not absorb the Admin-only audit projection.

### 6.4 Attempt Operations Context (frozen, J5-I1A3 amendment)

The Incident Detail aggregate (§6.3) explicitly delegates the full per-Attempt
adjustment ledger to a separate endpoint. The existing
`GET /admin/attempts/:attemptId/timeline` is audit-log-only and cannot be
extended to include interruption episodes and adjustment ledger without breaking
its contract. A dedicated Attempt Operations Context endpoint is therefore
required.

```text
GET /admin/recovery/attempts/:attemptId

- Admin-only (permission incident.recovery.view, scope Organization,
  resolver organization, proctorAccess admin_only, sensitive true)
- authorization shape: flat capability gate + repo-owned fail-closed
  graph validation (same pattern as §6.3 — NOT the resource-resolver chain)
- reads Attempt + Exam + Candidate + interruption episodes + time-adjustment
  ledger + audit timeline + related incidents in ONE consistent snapshot
  (single REPEATABLE READ read-only transaction)
- carries `snapshotAt` from PostgreSQL transaction_timestamp()
- the frontend MUST NOT assemble business state from multiple calls
```

**Frozen wire contract:**

```ts
{
  attempt: {
    id,                    // Attempt primary key
    examId,                // foreign key
    candidateId,           // foreign key
    attemptNo,             // attempt sequence number within enrollment
    status,                // AttemptStatus enum
    startedAt,             // ISO timestamp
    deadlineAt,            // raw Attempt deadline (from time-adjustment ledger)
    effectiveDeadlineAt,   // min(exam.closeAt, deadlineAt) — server-computed
    submittedAt,           // ISO timestamp | null
    gradedAt,              // ISO timestamp | null
    lastActivityAt,        // heartbeat field — ISO timestamp
    misconduct,            // boolean — projected true when the jsonb
                           // MisconductFlag is set (null flag → false)
  },

  examSummary: {
    id,
    title,
    status,                // ExamStatus enum
    closeAt,               // ISO timestamp — needed for effectiveDeadlineAt
  },

  candidateSummary: {
    id,
    displayName,           // account name → the incident exam's frozen roster
                           // snapshot (only when the candidate's snapshots
                           // for that exam are unambiguous) → source-specific
                           // placeholder. A BOUND profile whose same-org User
                           // is unresolvable fails closed as 503
                           // AUTHZ_UNAVAILABLE (see error mapping) — never
                           // an empty-name fallback
  },

  interruptionEpisodes: [
    {
      interruption: {      // AttemptInterruption row
        id,
        attemptId,
        createdAt,
      },
      events: [            // AttemptInterruptionEvent[] sorted by
                           // occurredAt asc (the events table has no
                           // event_sequence column; id is the tiebreaker)
        {
          id,
          eventType,       // detected | restored | terminalized
          occurredAt,
          observedLastActivityAt,
          detectionSource, // heartbeat_timeout | migration_backfill
          timeoutSeconds,
          policy,          // InterruptionTimePolicy enum
          eligibleSeconds,
          timeAdjustmentId,
          actorId,
          reasonCode,
        },
      ],
    },
  ],  // sorted by interruption.createdAt asc

  timeAdjustments: [       // FULL per-Attempt ledger (NOT incident-scoped)
    {
      id,
      operationId,
      attemptId,
      interruptionId,      // nullable
      incidentId,          // nullable
      policy,              // InterruptionTimePolicy enum
      source,              // bounded_grace | operator | system_incident | administrative_correction
      beforeDeadline,      // ISO timestamp
      afterDeadline,       // ISO timestamp
      addedSeconds,        // number
      eligibleSeconds,     // number | null
      reasonCode,
      reasonText,
      actorId,
      createdAt,           // ISO timestamp
    },
  ],  // sorted by createdAt asc

  timeline: [              // audit log entries — same shape as GET /admin/attempts/:attemptId/timeline
    {
      id,
      organizationId,
      actorId,
      actorName,
      action,
      targetType,
      targetId,
      metadata,
      ipAddress,
      userAgent,
      createdAt,
    },
  ],  // sorted by createdAt asc

  relatedIncidents: [      // minimal navigation stubs, deduplicated
    {
      id,
      status,              // IncidentStatus enum
      severity,            // IncidentSeverity enum
      title,               // incident description (truncated if needed)
    },
  ],  // four-edge union (ADR-014 §7): direct anchor ∪ membership ∪ action link ∪
      // interruption evidence link; every edge validated independently; any
      // broken edge → 503 AUTHZ_UNAVAILABLE; deduplicated by incident id.

  allowedActions: [        // real eligibility from caller capability ∩ Attempt state ∩ resource scope
    // May include: "time_grant", "force_submit", "misconduct_mark"
    // Computed server-side; initially may be empty if no commands are
    // eligible for the given attempt state — this is NOT "empty because
    // UI is read-only", it is "server computed and found no eligible actions"
  ],

  snapshotAt,              // PostgreSQL transaction_timestamp() — ISO timestamp
}
```

**Ordering rules (frozen):**

- `interruptionEpisodes`: sorted by `interruption.createdAt` asc (oldest first)
- Events within each episode: sorted by `occurredAt` asc (chronological,
  `id` as tiebreaker — the events table has no `event_sequence` column)
- `timeAdjustments`: sorted by `createdAt` asc (chronological)
- `timeline`: sorted by `createdAt` asc (chronological, oldest first)
- `relatedIncidents`: sorted by most recently linked first, deduplicated by `id`

**Error mapping (frozen):**

- Attempt does not exist or belongs to a different organization → 404
  `RESOURCE_NOT_FOUND`
- Broken parent relationship (Exam, Enrollment, Candidate missing or
  cross-org) → 503 `AUTHZ_UNAVAILABLE`
- A BOUND CandidateProfile whose same-org User is missing or foreign-org →
  503 `AUTHZ_UNAVAILABLE` (fail-closed, not partial projection). An unbound
  profile (`user_id IS NULL`) is expected: it projects the incident exam's
  frozen roster snapshot, or the source-specific placeholder when that exam
  has no unambiguous snapshot.
- Caller lacks `incident.recovery.view` → 403 `PERMISSION_DENIED`

**Semantic boundary — timeAdjustments vs timeAdjustmentSummaries:**

```text
timeAdjustments (§6.4 — Attempt Operations Context)
  = FULL per-Attempt ledger
  = every attempt_time_adjustments row for this attemptId
  = includes grants from all sources (bounded_grace, operator, system_incident, administrative_correction)
  = includes grants linked to any incident or no incident

timeAdjustmentSummaries (§6.3 — Incident Detail aggregate)
  = ONLY attempt_time_adjustments rows referenced by THIS Incident's time_grant action identities
  = a subset of the full ledger, scoped to one incident's action links
  = does NOT include unrelated grants on the same Attempt
```

These two semantics MUST NOT be confused. The UI must render them in distinct
contexts and must not merge or deduplicate across the two projections.

### 6.5 Exam Recovery Context (frozen, J5-I1B4 amendment)

**Decision: NEW aggregate endpoint** — `GET /admin/recovery/exams/:examId`.
Composition from existing APIs was evaluated and rejected:

```text
Required surface                  | Available from existing APIs?
exam summary (timing mode, close) | yes — GET /admin/exams/:examId
incident counts by status/severity| NO — the queue is paginated and
                                   | count-less; client-side aggregation of
                                   | pages is self-derivation (§6.2)
recent incidents (exam-scoped)    | partial — queue examId filter (paged)
active proctors for the exam      | yes — proctor-assignment admin API
attempt status distribution       | NO — no per-exam attempt aggregation
                                   | exists anywhere
```

`attempt status distribution` and `incident counts` have no server source;
composing the rest would still multi-fetch for one section with per-statement
snapshot skew — the same reasons §6.3 rejected Option B. The decision is
frozen to a single aggregate endpoint (same shape as §5.4 / §6.3 / §6.4):

```text
GET /admin/recovery/exams/:examId

- Admin-only (incident.recovery.view, scope Organization, resolver
  organization, proctorAccess admin_only, sensitive true)
- one REPEATABLE READ read-only snapshot; carries snapshotAt
- examSummary: { id, title, status, timingMode, closeAt }  (closeAt
  non-null — timed_window invariant; null fails closed 503)
- incidentStats: total + counts by status (open/investigating/resolved/
  dismissed) + counts by severity (info/minor/major/critical)
- recentIncidents: newest 20 (createdAt desc, id desc tiebreak):
  { id, type, severity, status, createdAt }
- activeProctors: current ACTIVE proctor assignments with same-org
  display names ({ userId, displayName }[])
- attemptStatusDistribution: counts per attempt status for ALL attempts
  of the exam (examAttempts group by status)
- error mapping: missing/cross-org exam → 404 RESOURCE_NOT_FOUND;
  broken proctor-User resolution → 503 AUTHZ_UNAVAILABLE (fail-closed);
  caller lacks incident.recovery.view → 403
```

The Exam Recovery Detail page renders ONLY these wire fields (same rule as
§6.3/§6.4: no self-derivation, no multi-fetch for one section).

---

## 7. Admin action matrix (frozen)

Every UI action MUST call an existing canonical command (or a J5-I1A endpoint
that is explicitly mapped to one). Route-local mutation is forbidden.

| Action | Existing canonical command/API | Required permission | Resource resolver | Allowed states | Reason required? | Confirmation required? | operationId? | Retry behavior | Authoritative reload target |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Create Incident | `POST /admin/exams/:examId/incidents` → `createExamIncident()` | `incident.create` | `exam` (examId) | n/a (new) | per ADR-014 (description) | no | yes | replay → `idempotent_replayed` | Incident Detail |
| Start investigation | `POST /admin/incidents/:incidentId/investigate` → `startIncidentInvestigation()` | `incident.investigate` | `incident` | `open` | no | no | yes | replay | Incident Detail |
| Add note | `POST /admin/incidents/:incidentId/notes` → `addIncidentNote()` | `incident.investigate` | `incident` | any (side write) | no | no | yes (per note) | replay | Incident Detail |
| Update severity | `POST /admin/incidents/:incidentId/severity` → `changeIncidentSeverity()` | `incident.investigate` | `incident` | non-terminal | no | no | yes + `expectedVersion` | replay / version conflict | Incident Detail |
| Link action (time_grant / force_submit) | `POST /admin/incidents/:incidentId/actions` → `linkIncidentAction()` | `incident.investigate` | `incident` | any (side write) | no | no | yes | replay / `INCIDENT_ACTION_ALREADY_LINKED` | Incident Detail |
| Link attempt / interruption | `POST /admin/incidents/:incidentId/{attempts,interruptions}` → `linkIncident*()` | `incident.investigate` | `incident` | any (side write) | no | no | yes | replay / scope-quadruple error | Incident Detail |
| Resolve incident | `POST /admin/incidents/:incidentId/resolve` → `resolveExamIncident()` | `incident.resolve` (Admin sensitive) | `incident` | `open` \| `investigating` | required (`resolutionSummary`) — see §8.1 | **yes** (terminal judgment) | yes + `expectedVersion` | replay / version / invalid-transition | Incident Detail |
| Dismiss incident | `POST /admin/incidents/:incidentId/dismiss` → `dismissExamIncident()` | `incident.resolve` (Admin sensitive) | `incident` | `open` \| `investigating` | required (`reasonText`) — see §8.1 | **yes** (terminal judgment) | yes + `expectedVersion` | replay / version / invalid-transition | Incident Detail |
| Grant Attempt time | `POST /admin/attempts/:attemptId/time-grants` → `grantAttemptTime()` | `attempt.time.grant` (Admin) | `attempt` (attemptId) | non-terminal Attempt | per ADR-013 | no | yes | replay / `terminal` | Attempt Operations Context + Incident Detail |
| Force submit Attempt | `POST /admin/attempts/:attemptId/force-submit` → canonical force-submit | `attempt.force_submit` (Admin) | `attempt` | non-terminal Attempt | required (`reason`, 1..500) — see §8.1 (landed) | **yes** | yes | receipt-backed (`attempt_command_receipts`): real transition → `applied`, already-submitted/graded → `no_change` (no audit); same-`operationId` retry replays the stored receipt (`disposition: idempotent_replay`) (J5-I1C0, shipped) | Attempt Operations Context |
| Mark Attempt misconduct | `POST /admin/attempts/:attemptId/misconduct` → canonical misconduct mark | `attempt.misconduct.mark` (Admin) | `attempt` | per existing contract | required (`notes`, min 1) | **yes** | yes | receipt-backed (`attempt_command_receipts`): same-`operationId` retry replays the stored receipt (`disposition: idempotent_replay`); a DIFFERENT `operationId` intentionally re-flags, writes a new receipt + audit (J5-I1C0, shipped) | Attempt Operations Context |
| Assign Proctor | `POST /admin/exams/:examId/proctors` → `assignProctorToExam()` | `exam.proctor_assignment.manage` (Admin) | `exam` | n/a | per ADR-015 (`reasonCode` in payload only) | no | yes | replay / `no_change` | Exam Recovery Detail |
| Revoke Proctor | `POST /admin/exams/:examId/proctors/:proctorUserId/revoke` → `revokeProctorFromExam()` | `exam.proctor_assignment.manage` (Admin) | `exam` | n/a | per ADR-015 (`reasonCode` in payload only) | no | yes | replay / `no_change` / 404 | Exam Recovery Detail |

Notes:

- "Allowed states" for Attempt actions is bounded by the canonical command's
  own contract; the UI never widens it.
- **J5-I1C0 (shipped):** the frozen entry condition for the Recovery Center
  operations UI (J5-I1C1) — completion of the operation identity /
  retry-contract adjudication — has since landed (J5-I1C Slice 2). Force
  submit and misconduct mark both carry `operationId` and
  write durable `attempt_command_receipts` (the
  `UNIQUE(organization_id, operation_id)` receipt insert is the cross-command
  race arbiter; a same-`operationId` retry replays the stored receipt with
  `disposition: idempotent_replay`). Executable owners:
  `ForceSubmitWithOperationRequestSchema` /
  `MisconductMarkWithOperationRequestSchema`
  (`packages/contracts/src/attempt.ts`) and the force-submit / misconduct
  orchestrators (`apps/api/src/orchestrators/forceSubmitExecution.ts`,
  `misconductMarkExecution.ts`). The pre-landing framing ("state-idempotent
  only, no operationId, no operation receipt") is historical.

---

## 8. Dangerous-action UX (frozen rules)

```text
1. force submit          — explicit confirmation dialog required
2. misconduct mark       — explicit confirmation dialog required
3. resolve incident      — explicit confirmation (terminal judgment)
4. dismiss incident      — explicit confirmation (terminal judgment)
5. reason field optionality MUST match the actual API/domain contract
```

### 8.1 Force-submit reason contract gap (adjudicated)

There is NO generic "should dangerous-operation reason be upgraded?" question:
each operation already has its own required-or-not human explanation contract.
The verified master reality:

| Operation | Current required human explanation |
| --- | --- |
| Resolve | `resolutionSummary` — required (`trim` + min 1); `reasonCode` optional |
| Dismiss | `reasonText` — required (`trim` + min 1); `reasonCode` optional |
| Misconduct | `notes` — required (min 1) |
| Time grant | `reasonCode` + `reasonText` — both required (`trim` + min 1) |
| Force submit | `reason` — **optional** today (`max 500`, no min) |

The only genuine contract gap is:

> **Force-submit `reason` — upgrade to server-required.**

**Adjudication (frozen):** force-submit `reason` becomes server-required:

```ts
reason: z.string().trim().min(1).max(500)
```

Resolve's optional `reasonCode` stays optional (a required
`resolutionSummary` already exists); dismiss and time grant are unchanged. The
UI must not pretend the server enforces what the server does not enforce —
until the force-submit contract change lands, the UI MUST NOT require a reason
that the server rejects nothing for.

> **Landed (corrected 2026-09-25, #614):** the adjudication above is now
> implemented — force-submit `reason` is server-required
> (`z.string().trim().min(1).max(500)`) and the request carries `operationId`
> (`ForceSubmitWithOperationRequestSchema`, `packages/contracts/src/attempt.ts`).
> The "optional today" row and this section's pre-landing framing are
> historical.

### 8.2 operationId / retry / reload rules (frozen)

These rules apply to every command that carries operation identity today (all
Incident commands, time grant, Proctor assignment commands). **Force submit and
misconduct mark are the two exceptions** — they have no `operationId` and are
state-idempotent only; they are NOT covered by the replay rules below until the
J5-I1C0 adjudication (see §7 notes) lands.

> **Superseded (corrected 2026-09-25, #614):** the exception above is
> historical. Since J5-I1C Slice 2, force submit and misconduct mark DO carry
> operation identity (`ForceSubmitWithOperationRequestSchema` /
> `MisconductMarkWithOperationRequestSchema` — durable
> `attempt_command_receipts`, replay rules apply). The frozen rules below now
> cover them.

```text
- operationId is generated client-side
- a retry of the SAME user operation MUST reuse the same operationId
- a NEW independent operation MUST generate a new operationId
- duplicate clicks MUST NOT produce duplicate mutation
  (the server's UNIQUE(organization_id, operation_id) on the events table is
   the arbiter — duplicate replays return idempotent_replayed, not a second
   mutation)
- on any command success, the page MUST immediately re-read the authoritative
  projection/timeline; it MUST NOT wait for the next polling tick
- optimistic fake success is forbidden
- 409 (IDEMPOTENCY_CONFLICT / version / already-linked), 404, 403, 503 must be
  classified and surfaced distinctly
- the server's permission/resource-scope decision is final
- a disabled button is a UX convenience, NEVER an authorization
```

---

## 9. Refresh model (frozen for J5 MVP)

```text
J5 MVP refresh = manual refresh
               + bounded polling where useful
               + a visible stale-data indicator
```

Explicitly excluded from J5 MVP:

```text
- Redis
- WebSocket
- SSE
- presence
- cross-instance live fan-out
```

A successful command MUST trigger an immediate authoritative re-read of the
affected projection(s); it must not rely on the next polling interval to
catch up.

**Polling behavior constraints (frozen at R0; concrete interval values are a
J5-I1B decision):**

```text
- polling only while the page is visible; hidden tabs pause or downshift
  significantly
- no concurrent overlapping polling of the same projection
- a new request cancels / supersedes the stale in-flight one
- a successful command triggers an immediate authoritative reload
- consecutive failures use bounded backoff
- the UI shows `lastUpdatedAt` and a stale-data indicator
- queue / Incident detail / Attempt detail may use different intervals
```

The existing Proctor Dashboard's 5-second polling is a valid experimental
starting point, but the organization-wide queue has different SQL cost and
data volume — it must be measured, not copied unmeasured.

---

## 10. Responsive / accessibility baseline (inherited authority)

The Recovery Center inherits the existing frontend visual authority (see
`AGENTS.md` → “前端任务路由” and `docs/standards/ui-system.md`):

```text
- Tailwind + shadcn/ui substrate
- NO re-introduction of Ant Design or any forbidden dependency
- existing design tokens (no page-local font-family / arbitrary typography)
- authoritative components: TableShell / DataTableShell, Card, StatusBadge,
  Button, Dialog/ConfirmDialog, InlineErrorBanner, FieldError, etc.
- domain status presentation MUST flow through statusMeta + StatusBadge
- loading / empty / error / permission-denied states on every view
- keyboard navigation; accessible dialog focus management
- dangerous-action confirmation text readable by screen readers
- desktop-first Admin pages, but narrow screens must remain operable
```

**This R0 document does not implement any UI.** J5-I1B/I1C own the
implementation and must follow the component-insufficiency protocol in
`AGENTS.md` rather than hand-rolling local recipes.

---

## 11. J5 non-goals (frozen)

```text
- Proctor-facing Recovery Center              (J6)
- Proctor dangerous-operation grants          (force submit / misconduct /
                                               time grant / resolve stay
                                               Admin-only per ADR-015 §13)
- custom roles
- Teacher / Grader relationship authority
- Redis in any J5 path
- live presence
- system-generated incidents
- generic system health center
- backup / restore center
- arbitrary SQL repair
- raw status / deadline mutation from the UI
- media evidence / binary attachment storage
- automatic incident classification
- full crash-reconciliation engine
- one universal updateIncident() / universal recovery-item endpoint
```

---

## 12. J5 implementation slices (frozen)

> **Status labels below are historical** (frozen at the 2026-08-04 amendment
> time). All J5 slices have since **CLOSED**, including the read-only UI
> (J5-I1B); the live delivery state is owned by §13.1 and
> `docs/status/implementation-status.md`. Retained as the decomposition record.

The J5 work is decomposed so that the read model and read-only UI can be
reviewed before any operator-action UI ships.

```text
J5-R0   Admin Recovery Center reality audit + product/API/read-model contract
        (THIS document — CLOSED / ACCEPTED, PR #251; amended by PR #253)

J5-I1A  Recovery queue + required authoritative read APIs / projections
        (the additive organization-wide Incident queue endpoint from §5.4,
         plus the frozen aggregate endpoint for Incident Detail per §6.3,
         plus the frozen Attempt Operations Context endpoint per §6.4)
        Status: IN PROGRESS (I1A1 CLOSED PR #252; I1A2 CLOSED PR #253;
                I1A3 NEXT)

J5-I1A1 Recovery Incident Queue — CLOSED (PR #252)
J5-I1A2 Recovery Incident Aggregate Detail — CLOSED (PR #253)
J5-I1A3 Attempt Operations Context — NEXT
        (GET /admin/recovery/attempts/:attemptId, per §6.4)

J5-I1B  Read-only Admin Recovery Center UI
        - queue (with filters)
        - exam recovery detail
        - incident detail projection
        - attempt operations context (read-only)
        - loading / empty / error / permission-denied states

J5-I1C0 Dangerous command identity contract
        - force-submit operationId
        - misconduct-mark operationId
        - durable receipts
        - retry/race tests
        - no UI

J5-I1C1 Admin operations UI
        - consumes the already-closed I1C0 contracts
        - incident commands (investigate / note / severity / resolve / dismiss)
        - time grant
        - force submit
        - misconduct mark
        - Proctor assignment management
        - operationId / retry safety per §8.2
        - dangerous-action confirmation per §8

J5-I1D  Browser E2E + accessibility/responsive closeout
        + status documentation
        + J6 reusable-component handoff
```

Dependencies:

```text
J5-R0 accepted
  → J5-I1A (I1A1 → I1A2 → I1A3)
  → J5-I1B
  → J5-I1C0
  → J5-I1C1
  → J5-I1D
```

Partial parallelism between J5-I1A and J5-I1B is allowed **only** when the
reality-audit evidence shows the existing API is already sufficient for the
read-only UI being built in parallel; it must not be the default assumption.

---

## 13. J6 handoff (corrected authority)

J6 (Proctor Recovery Center) reuses J5 components but MUST NOT bypass:

```text
- active Proctor role
- active Exam assignment
- explicit permission
- resource resolver
- server-side capability decision
```

The current Proctor baseline (master, ADR-015 §13, as implemented by J4-I1) is
the authority J6 starts from. It is recorded here so the J5 contract and the
J6 planning sketch cannot drift apart:

| Capability | Current Proctor baseline (master) |
| --- | --- |
| View assigned Exam live status | Allowed |
| View assigned Exam Attempts / timeline | Allowed |
| View incidents in assigned Exam | Allowed |
| Create incident in assigned Exam | Allowed |
| Investigate / add notes / evidence in assigned Exam | Allowed |
| Create a suspected-misconduct **incident** | Allowed (incident type `suspected_misconduct`) |
| Apply Attempt misconduct **mark** | Admin-only |
| Grant Attempt time | Admin-only / deferred |
| Force submit Attempt | Admin-only |
| Resolve / dismiss incident | Admin-only terminal judgment |
| Access unassigned Exam | Denied with anti-enumeration 404 |
| Change Exam/system settings | Denied |
| Delete history | Denied |

The earlier J6 planning sketch's rows that read "Grant time: Policy-dependent",
"Force submit: Policy-dependent", "Resolve/dismiss: Policy-dependent" are
**stale relative to ADR-015 §13 as implemented** and are corrected in
`docs/archive/roadmap/recovery-operations-jobs.md` §8 by this same job.

Critical distinction J6 (and any UI sharing J5 components) must preserve:

```text
Create a suspected_misconduct Incident  (incident type, allowed for Proctor)
        !=
Apply AttemptMisconductMark             (terminal Attempt fact, Admin-only)
```

A Proctor may *document* suspected misconduct as an incident; a Proctor may
NOT apply the misconduct mark to the Attempt. Sharing a button component
between Admin and Proctor does not change this.

### 13.1 Recovery projection identities and collection scope (#606 D1) — CURRENT delivery authority for the Recovery surfaces

The two Recovery routes are different WORKFLOW PROJECTIONS, not detailed and
simplified views of one list:

```text
/admin/recovery            projection = administrative recovery
                           purpose = broad investigation / audit / Admin
                           terminal judgment (resolve / dismiss)
                           collection = organization

/admin/proctor/recovery    projection = proctor operations
                           purpose = operational incident creation /
                           investigation / documentation / evidence linking
                           collection = Admin caller → organization
                                      = Proctor caller → active assignments
```

The Proctor Operations worklist (`GET /admin/proctor/incidents`) reports its
effective collection as `collectionScope: "organization" | "active_assignments"`
in every response. The field is computed from the SAME runtime-authority
decision that selects the SQL predicate (Admin runtime role set → org-wide,
otherwise the actor's active Proctor assignments); it encodes nothing else —
not projection identity, role, permissions, or allowed actions. The frontend
presents this fact verbatim and MUST NOT re-derive it from `user.role`,
capabilities, or route. Navigation and page identity describe the projection;
they never encode the actor-dependent collection scope.

Surface affordances are likewise a product-surface decision, independent of
caller authority: the Proctor Operations detail surface renders
`server allowedActions ∩ PROCTOR_OPERATIONS_SURFACE_ACTIONS` (the operational
family only), so an Admin caller's `resolve` / `dismiss` wire authority never
renders there — terminal judgment stays on the administrative projection.

---

## 14. Acceptance checklist (J5-R0)

J5-R0 acceptance is "the contract is complete and reality-consistent", NOT
"runtime features are done". Acceptance requires every item below:

```text
[ ] master reality audit completed                     (§2)
[ ] J4 status reconciled across docs                   (separate doc fixes)
[ ] J5 dependencies corrected (J1 + J3 + J4-I1)        (docs/archive/roadmap/recovery-operations-jobs.md)
[ ] J5 MVP boundaries frozen                           (§3, §4)
[ ] existing / reusable / missing API matrix completed (§2.1, §5.3)
[ ] queue read model frozen                            (§5)
[ ] detail projection frozen                           (§6)
[ ] Admin action matrix frozen                         (§7)
[ ] retry / idempotency UX frozen                      (§8.2)
[ ] dangerous-action UX frozen                         (§8)
[ ] refresh model frozen                               (§9)
[ ] review adjudications recorded                      (§15)
[ ] J5 implementation slices frozen                    (§12)
[ ] J6 handoff corrected                               (§13)
[ ] all modified docs internally consistent
[ ] NO runtime changes introduced by J5-R0
```

J5-R0 must NOT be marked CLOSED or ACCEPTED inside this PR; that is the
reviewer's call.

---

## 15. Adjudications recorded (PR #251 review, 2026-08-02)

All previously-open decisions are now frozen in this contract:

| # | Open question | Adjudication | Frozen in |
| --- | --- | --- | --- |
| 1 | Organization-wide Incident queue route | Keep `GET /admin/recovery/incidents` (NOT `/admin/incidents`); `incident.recovery.view` (Admin-only capability), Organization scope, resolver `organization`, `admin_only`, `createdAt DESC, id DESC`, opaque keyset cursor | §5.4 |
| 2 | Incident Detail: aggregate vs multi-fetch | Single aggregate endpoint `GET /admin/recovery/incidents/:incidentId` (Admin-only, `incident.recovery.view`, one consistent snapshot); existing `GET /admin/incidents/:incidentId` stays the assignment-scoped core read. **Amended in J5-I1A2:** authorization shape is `scope Organization, resolver organization` + repo-owned fail-closed graph validation (org-wide Admin read model, same shape as queue §5.4) — NOT the original `scope Exam, resolver incident`; the ADR-010 §3.9 frozen deny mapping would surface broken parent chains as 403, while the audit surface contract requires 503 for corrupted graphs | §6.3 |
| 3 | Dangerous-operation reason | No blanket upgrade; only force-submit `reason` becomes server-required (`trim` + min 1 + max 500) | §8.1 |
| 4 | Bounded polling interval | Concrete values deferred to J5-I1B; R0 freezes the behavioral constraints only | §9 |
| 5 | Recovery API permission model | New `incident.recovery.view` capability (Admin preset only, NOT Proctor); resolves the conformance-test conflict where `admin_only` + `incident.view` would leak into the Proctor preset | §5.4, §6.3 |
| 6 | Queue item Attempt/Candidate semantics | `primaryAttempt` / `primaryCandidate` (nullable) + `linkedAttemptCount` / `linkedCandidateCount` + `activeProctors[]`; full membership reserved for detail projection | §5.4 |
| 7 | J5-I1C slice split | Split into J5-I1C0 (dangerous command identity: operationId + receipts + retry/race tests, no UI) and J5-I1C1 (Admin operations UI consuming closed I1C0 contracts) | §12 |

Queue contract completeness (frozen): `sort = createdAt DESC, id DESC`;
`cursor = opaque encoding of (createdAt, id)`; queue items must embed
Exam summary + primaryAttempt/primaryCandidate (nullable) +
linkedAttemptCount/linkedCandidateCount + activeProctors to prevent a
front-end N+1 (see §5.4).
