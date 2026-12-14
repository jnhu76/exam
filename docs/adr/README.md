# Architecture Decision Records

> ADRs record durable architecture decisions. They are not implementation
> reports, audits, closeout notes, or roadmaps; those belong in
> [`docs/archive/`](../archive/) or the relevant planning area.

This README is the **global navigation and governance map** for the ADR corpus.
An individual ADR owns one primary decision; this file explains how ADRs are
grouped, how they relate, and in what order the corpus is being cleaned up.

## Document roles

Use the documents for different jobs:

| Document | Owns |
| --- | --- |
| `docs/adr/README.md` | Global ADR map, status vocabulary, authority precedence, relationship vocabulary, review order |
| Individual ADR | One primary architecture decision, its invariants, consequences, and explicit relationships |
| `docs/architecture/` / contracts / SPEC | Current whole-system normative explanation |
| Issues / roadmaps / plans | Work tracking and implementation sequencing |
| `docs/archive/` | Historical evidence, audits, closeouts, superseded implementation context |

Do not turn an ADR into a running project diary. If a section can change
independently without changing the ADR's primary decision, prefer a separate ADR
or current architecture documentation.

## Status vocabulary

Every ADR should state its status clearly:

- **ACCEPTED** — binding architecture decision.
- **PROPOSED** — recorded for review; not yet binding.
- **DEFERRED** — explicit decision not to adopt/implement now; revisit only on
  its trigger.
- **SUPERSEDED** — replaced for the stated scope by another accepted decision.
- **REJECTED** — considered and not adopted.

A file may contain explicitly scoped decisions with different statuses. For
example ADR-003 has an ACCEPTED classification/adoption policy while a generic
job-queue platform remains DEFERRED. Scope must be explicit; chronology alone
never determines status.

## Authority precedence

Architecture authority originates from an explicit human-approved decision;
an ADR is the durable record of that authority. When sources disagree, use the
following precedence order:

1. **Explicit human-approved decision in the current review**, provided the
   decision is recorded as an ADR acceptance, amendment, revision, or
   supersession before implementation proceeds.
2. **Latest ACCEPTED amendment or revision** that explicitly changes an ADR.
3. **Current ACCEPTED ADR** that has not been superseded or amended for the
   disputed decision.
4. **Current architecture / specification documentation** (`docs/architecture/`,
   `SPEC`, contracts, or equivalent current normative documentation).
5. **As-built implementation and tests**, which establish runtime reality but
   do not silently redefine architecture authority.
6. **Issues, roadmaps, audits, closeout reports, and historical records**, which
   provide evidence and provenance but are not architecture authority by
   themselves.

Binding rules:

- A newer ADR number does **not** implicitly supersede an older ADR.
- An ACCEPTED ADR changes only through an explicit human-approved ACCEPTED
  amendment, revision, or superseding ADR. The relationship must identify the
  affected ADR and decision; chronological order alone is insufficient.
- Code or test divergence does **not** implicitly supersede an ADR. It is an
  as-built delta that requires disposition.
- `PROPOSED` and `DEFERRED` ADRs are not binding implementation authority for
  current runtime behavior. They may constrain future work only as their status
  explicitly states.
- Historical or acceptance-time facts retained inside an ADR are evidence, not
  current normative requirements, unless the ADR explicitly marks them as
  binding decisions or invariants.
- If two ACCEPTED ADRs conflict and no explicit amendment / supersession /
  precedence relation resolves the disputed decision, the result is
  **AUTHORITY CONFLICT — HUMAN DISPOSITION REQUIRED**. Do not guess based on ADR
  number, file date, code age, or implementation convenience.
- An implementation audit must report `ADR says X / as-built says Y` as a delta
  first. It must not automatically fix either side until the decision owner
  chooses one of: keep ADR and fix implementation; accept implementation and
  amend/supersede the ADR; or redesign both.

## Relationship vocabulary

The ADR corpus is a small **directed decision graph**, not a chronology and not
a strict tree.

| Relationship | Meaning | Authority effect |
| --- | --- | --- |
| `depends on` | Consumes another ADR's authority | Does not modify the depended-on ADR |
| `specializes` | Applies an existing decision to a narrower domain/workload with additional rules | Parent remains authoritative outside the specialization |
| `amends` | Explicitly changes a named part of an existing accepted decision | Newer accepted amendment wins only for that stated scope |
| `supersedes` | Replaces an earlier decision for the stated scope | Earlier decision becomes historical for that scope |
| `related` | Useful cross-reference only | No authority effect |

README grouping, ADR number, issue linkage, and implementation chronology do
**not** create any of these relationships.

## Architecture map

ADRs are grouped by their **primary architectural responsibility**:

```text
Architecture decisions
|
+-- A. Platform & runtime foundations
|   +-- ADR-001 Redis / optional infrastructure
|   +-- ADR-002 real-time transport
|   +-- ADR-003 async / queue classification
|   +-- ADR-004 desktop runtime
|   +-- ADR-025 HTTP request correlation identity
|   +-- ADR-028 OpenTelemetry technical telemetry (REJECTED)
|   +-- ADR-029 Exam native observability (incremental enhancement of existing facilities)
|   `-- ADR-007 stateful-infrastructure test isolation
|
+-- B. Exam execution & correctness core
|   +-- ADR-005 exam lifecycle / operation state
|   +-- ADR-006 time authority
|   +-- ADR-008 submit answer freeze barrier
|   `-- ADR-021 exam semantic authority adoption
|
+-- C. Recovery, incident & proctoring
|   +-- ADR-012 candidate recovery contract
|   +-- ADR-013 interruption / time compensation
|   +-- ADR-014 exam incident authority
|   +-- ADR-015 proctor-to-exam scope authority
|   `-- ADR-026 client-event temporal evidence boundary
|
+-- D. Authorization & operations
|   +-- ADR-010 scoped RBAC
|   +-- ADR-017 operational authority / maintainer boundary
|   +-- ADR-018 operational observability window
|   +-- ADR-023 backup-evidence subsystem removal
|   +-- ADR-030 candidate identity & answer-lease device takeover (ACCEPTED)
|   `-- ADR-031 provisional & federated admission + external result integration (ACCEPTED)
|
+-- E. Application, client & content evolution
|   +-- ADR-009 frontend state-machine adoption
|   +-- ADR-011 notification / email delivery
|   +-- ADR-016 future offline-resilient client
|   `-- ADR-019 content document model
|
`-- F. Product composition
    `-- ADR-022 bounded product capability composition
```

**Grouping is navigation only.** It does not create `depends on`, `specializes`,
`amends`, or `supersedes` edges. Those must be recorded explicitly in the ADRs
that own the affected decisions.

### A. Platform & runtime foundations

These ADRs decide whether supporting infrastructure/runtime mechanisms may be
introduced and what authority they may hold. They must not silently take over
exam-domain truth.

| ADR | Primary responsibility | Status |
| --- | --- | --- |
| [ADR-001](ADR-001-redis.md) | Redis responsibility boundary and deployment semantics | ACCEPTED bounded adoption / broader responsibilities DEFERRED |
| [ADR-002](ADR-002-websocket-sse.md) | Polling vs SSE/WebSocket transport | DEFERRED |
| [ADR-003](ADR-003-job-queue.md) | Queue/workload classification and adoption boundary | ACCEPTED policy / generic platform DEFERRED |
| [ADR-004](ADR-004-desktop-electron.md) | Optional Desktop/Electron runtime adoption | DEFERRED |
| [ADR-007](ADR-007-stateful-infrastructure-test-isolation.md) | Stateful infrastructure test isolation/lifecycle | ACCEPTED core; later work partly deferred |
| [ADR-025](ADR-025-http-request-correlation-identity.md) | HTTP request correlation identity (server-generated UUIDv4 request id) | ACCEPTED, amended (2026-11-08: x-request-id response header, #865) |
| [ADR-028](ADR-028-opentelemetry-technical-telemetry.md) | OpenTelemetry technical telemetry standard (default Off, bounded opt-in) | REJECTED (2026-11-16: H4 CPU showed strong over-budget evidence but the formal verdict was UNKNOWN, no configuration passed enablement gates, and deployment complexity was considered disproportionate; native facilities remain authoritative; research evidence archived at tag `archive/pr996-otel-research`) |
| [ADR-029](ADR-029-exam-native-observability.md) | Exam Native Observability — incremental enhancement of existing facilities (Pino/requestId/audit/diagnostics/retry-logger; research questions for cross-layer latency, transaction/statement and background causality, bounded metrics) | PROPOSED |

### B. Exam execution & correctness core

These ADRs define correctness-critical exam/attempt foundations. This group has
accumulated substantial later evolution and is intentionally reviewed **after**
lower-coupling groups; do not casually reshape its state machines while doing
unrelated ADR cleanup.

| ADR | Primary responsibility | Status |
| --- | --- | --- |
| [ADR-005](ADR-005-exam-operation-state-baseline.md) | Exam lifecycle/state transitions and admin operation baseline | ACCEPTED |
| [ADR-006](ADR-006-exam-time-authority.md) | Canonical exam/attempt time authority | ACCEPTED, amended |
| [ADR-008](ADR-008-submit-answer-freeze.md) | Submit/save serialization and answer freeze boundary | ACCEPTED (Phase-2 implementation-scope statements superseded by ADR-021) |
| [ADR-021](ADR-021-exam-semantic-authority-adoption.md) | Cross-boundary Exam semantic authority adoption (EXSEM corpus) | ACCEPTED |

### C. Recovery, incident & proctoring

| ADR | Primary responsibility | Status |
| --- | --- | --- |
| [ADR-012](ADR-012-candidate-recovery-contract.md) | Candidate recovery contract and threat model | ACCEPTED |
| [ADR-013](ADR-013-interruption-time-compensation-policy.md) | Interruption detection and time compensation | ACCEPTED |
| [ADR-014](ADR-014-exam-incident-authority.md) | Incident authority and recovery evidence | ACCEPTED |
| [ADR-015](ADR-015-proctor-exam-scope-authority.md) | Proctor-to-exam resource scope | ACCEPTED |

### D. Authorization & operations

| ADR | Primary responsibility | Status |
| --- | --- | --- |
| [ADR-010](ADR-010-scoped-rbac-architecture.md) | Capability + resource-scope authorization | ACCEPTED |
| [ADR-017](ADR-017-operational-authority-maintainer-boundary.md) | Operational/Maintainer authority boundary | ACCEPTED through revision 5 (backup-evidence scopes superseded by ADR-023) |
| [ADR-018](ADR-018-operational-observability-window.md) | Read-only operational observability contract | ACCEPTED; backup/restore-readiness/ops-policy window content superseded by ADR-023 |
| [ADR-023](ADR-023-remove-backup-evidence-subsystem.md) | Backup-evidence subsystem removal (Host owns operational evidence) | ACCEPTED |
| [ADR-030](ADR-030-candidate-identity-and-answer-lease-takeover.md) | Candidate identity (stable candidateId + optional account binding), single-exam admission credential, and answer-lease device takeover | ACCEPTED, amended (2026-12-12: expired-lease hygiene cleanup boundary, #1096) |
| [ADR-031](ADR-031-provisional-and-federated-admission.md) | Provisional (Mode C) and federated (Mode D) admission, external issuer trust + LaunchGrant, and external result integration | ACCEPTED, amended (2026-12-14: Mode C landing status + PR-3 R1–R7 dispositions, #1099) |

### E. Application, client & content evolution

| ADR | Primary responsibility | Status |
| --- | --- | --- |
| [ADR-009](ADR-009-frontend-state-machine-adoption.md) | Frontend state-machine adoption | PROPOSED |
| [ADR-011](ADR-011-notification-and-email-delivery.md) | Inbox notification and asynchronous Email delivery | ACCEPTED |
| [ADR-016](ADR-016-future-offline-resilient-client-data-and-recovery-model.md) | Future offline-resilient client | DEFERRED |
| [ADR-019](ADR-019-content-document-model.md) | Rich-content/document authority model | ACCEPTED, amended (2026-10-02) |

### F. Product composition

| ADR | Primary responsibility | Status |
| --- | --- | --- |
| [ADR-022](ADR-022-product-capability-composition.md) | Bounded product capability composition and Minimal/Standard presets over one Exam semantic kernel | ACCEPTED |

## ADR review and optimization order

Review order is a **maintenance strategy**, not authority precedence. Prefer
low-coupling decisions first so difficult correctness work is not mixed with
basic documentation cleanup.

```text
1. README / global governance map
2. ADR-001..004 foundation subset                 <- first convergence group
3. ADR-007 and other remaining foundation details
4. Authorization / operations + client/content groups
5. Recovery / incident / proctoring group
6. Exam execution & correctness core (005/006/008) <- intentionally later
7. Reconcile relationships within each group
8. Reconcile cross-group dependency/conflict graph
9. Only then consider splitting, merging, or adding new root ADRs
```

The first foundation subset (ADR-001..004) is tracked by issue #471. ADR-007 is
in the same architectural group but is **not** implied to be reviewed merely
because 001..004 are converged.

## Optimization rules

1. **One ADR, one primary decision.** Do not grow a mega-ADR merely because a
   later feature touches the same subsystem.
2. **Current binding decision first.** Historical rollout/slice text may remain
   only when clearly marked historical/non-normative.
3. **Explicit relationships only.** State `depends on`, `specializes`, `amends`,
   or `supersedes`; never infer them from dates/numbers.
4. **Keep independent state axes independent.** A new feature consumes existing
   lifecycle/time/attempt/authz authority unless an explicit redesign is
   accepted.
5. **Architecture docs explain the current whole system.** ADRs explain the
   durable decision and why it exists.
6. **Optimize individual ADRs before group convergence.** Group restructuring
   comes only after each member has been audited.

## Recommended reading paths

These paths are navigation only:

- **Infrastructure:** ADR-001 -> ADR-003 -> ADR-007; consult ADR-002/004 only
  when their adoption triggers matter.
- **Exam correctness:** ADR-005 -> ADR-006 -> ADR-008 -> ADR-012 -> ADR-013 ->
  ADR-014.
- **Proctor intervention:** ADR-010 -> ADR-015, then the relevant exam/time/
  recovery ADRs.
- **Operations:** ADR-010 -> ADR-017 -> ADR-018 -> ADR-023.
- **Client/content:** ADR-009 / ADR-016 / ADR-019 according to the capability;
  ADR-011 owns current notification/delivery specialization.
- **Product composition:** ADR-021 -> ADR-022, then consult ADR-010/019 and the
  relevant capability-specific authority.

## Numeric index

ADR numbers are stable lookup identifiers; grouping does not renumber files.

| ID | Title | Status | Supersedes | Superseded by |
| --- | --- | --- | --- | --- |
| [ADR-001](ADR-001-redis.md) | Redis as Optional Infrastructure | ACCEPTED bounded adoption / DEFERRED broader responsibilities | none | none |
| [ADR-002](ADR-002-websocket-sse.md) | WebSocket / SSE for Real-Time Updates | DEFERRED | none | none |
| [ADR-003](ADR-003-job-queue.md) | Job Queue for Async / Long-Running Workloads | ACCEPTED classification policy / DEFERRED generic platform | none | none |
| [ADR-004](ADR-004-desktop-electron.md) | Desktop / Electron Exam Runtime | DEFERRED | none | none |
| [ADR-005](ADR-005-exam-operation-state-baseline.md) | Exam Operation State Baseline | ACCEPTED | none | none |
| [ADR-006](ADR-006-exam-time-authority.md) | Exam Time Authority | ACCEPTED, amended | none | none |
| [ADR-007](ADR-007-stateful-infrastructure-test-isolation.md) | Stateful Infrastructure Test Isolation | ACCEPTED core / later work partly deferred | none | none |
| [ADR-008](ADR-008-submit-answer-freeze.md) | Submit Answer Freeze Barrier | ACCEPTED (implementation-scope statements superseded by ADR-021) | none | ADR-021 (Phase-2 storage/grading-scope statements only) |
| [ADR-009](ADR-009-frontend-state-machine-adoption.md) | Frontend State Machine Adoption | PROPOSED | none | none |
| [ADR-010](ADR-010-scoped-rbac-architecture.md) | Scoped RBAC Architecture | ACCEPTED, amended 2026-09-25 (DB-seeding half retired) | none | none |
| [ADR-011](ADR-011-notification-and-email-delivery.md) | Notification Inbox and Email Delivery Architecture | ACCEPTED, amended (see also the [2026-09-06 corrective amendment](ADR-011-amendment-2026-09-06-delivery-attempt-recovery.md)) | none | none |
| [ADR-012](ADR-012-candidate-recovery-contract.md) | Candidate Recovery Contract and Threat Model | ACCEPTED | none | none |
| [ADR-013](ADR-013-interruption-time-compensation-policy.md) | Interruption Detection and Time-Compensation Policy | ACCEPTED | ADR-012's incomplete time-policy direction | none |
| [ADR-014](ADR-014-exam-incident-authority.md) | Exam Incident Authority | ACCEPTED | none | none |
| [ADR-015](ADR-015-proctor-exam-scope-authority.md) | Proctor-to-Exam Resource Scope Authority | ACCEPTED | none | none |
| [ADR-026](ADR-026-client-event-temporal-evidence-boundary.md) | Client-Event Temporal Evidence Boundary (occurredAt claim vs receivedAt authority) | ACCEPTED | none | none |
| [ADR-016](ADR-016-future-offline-resilient-client-data-and-recovery-model.md) | Future Offline-Resilient Client Data and Recovery Model | DEFERRED | none | none |
| [ADR-017](ADR-017-operational-authority-maintainer-boundary.md) | Operational Authority and Maintainer Boundary | ACCEPTED through revision 5 | none | none (backup-evidence scopes superseded by ADR-023; see its rev-5 note) |
| [ADR-018](ADR-018-operational-observability-window.md) | Operational Observability Window | ACCEPTED, superseded in part (2026-10-24) | none | ADR-023 (backup/restore-readiness/ops-policy window content only) |
| [ADR-019](ADR-019-content-document-model.md) | Content Document Model | ACCEPTED, amended (2026-10-02) | none | none |
| [ADR-020](ADR-020-http-surface-routing-authority.md) | HTTP Surface Routing & Policy Authority | ACCEPTED | none | none |
| [ADR-021](ADR-021-exam-semantic-authority-adoption.md) | Exam Semantic Authority Adoption | ACCEPTED | Stale assertions listed in its supersession table (incl. ADR-008 Phase-2 scope statements) | none |
| [ADR-022](ADR-022-product-capability-composition.md) | Bounded Product Capability Composition | ACCEPTED | none | none |
| [ADR-023](ADR-023-remove-backup-evidence-subsystem.md) | Remove the Backup-Evidence Subsystem (Host Owns Operational Evidence) | ACCEPTED | ADR-018 (backup/restore-readiness/ops-policy window content); ADR-017 rev-4 backup-evidence scopes as enumerated in ADR-017 §Revision 5 (incl. R4-3 category B, R4-4, D5 `backup.*` gates, D6, D9, D10, D1 backup items, five-capability freeze, R4-1 window-content statement, D13 E2B/E2C line items) | none |
| [ADR-024](ADR-024-tick-level-throw-escalation.md) | Tick-level Throw Escalation (`operability.tick_failure`) | ACCEPTED | none | none |
| [ADR-025](ADR-025-http-request-correlation-identity.md) | HTTP Request Correlation Identity | ACCEPTED, amended (2026-11-08: x-request-id response header, #865) | none (adopts UUIDv4 over the #860 research recommendation `KEEP_DEFAULT_OPTION_B`, which was not an ADR) | none |
| [ADR-026](ADR-026-client-event-temporal-evidence-boundary.md) | Client Event Temporal Evidence Boundary | ACCEPTED | none (adopts the #874 research recommendation `TIME_WINDOW_NO_GO` as binding policy) | none |
| [ADR-027](ADR-027-build-first-dev-execution.md) | Build-first Development Execution (managed `pnpm dev` entrypoints and failed-build safety) | ACCEPTED (approved with errata E1–E3, 2026-11-11) | none (adopts the #937 architecture adjudication `ADOPT_BUILD_FIRST_DEV` as binding policy) | none |
| [ADR-028](ADR-028-opentelemetry-technical-telemetry.md) | OpenTelemetry Technical Telemetry Standard (default Off, bounded opt-in) | REJECTED (2026-11-16) | none (the prospective narrowing of ADR-018's anti-goal window and the #921 NO_GO ruling never took effect — it was conditional on acceptance) | none (successor direction: ADR-029, PROPOSED) |
| [ADR-029](ADR-029-exam-native-observability.md) | Exam Native Observability: Incremental Enhancement of Existing Facilities | PROPOSED | none | none |
| [ADR-030](ADR-030-candidate-identity-and-answer-lease-takeover.md) | Candidate Identity, Admission Binding and Answer-Lease Device Takeover | ACCEPTED, amended (2026-12-12: expired-lease hygiene cleanup boundary, #1096) | none | none |
| [ADR-031](ADR-031-provisional-and-federated-admission.md) | Provisional Admission, Federated Launch and External Result Integration | ACCEPTED, amended (2026-12-14: Mode C landing status + PR-3 R1–R7 dispositions, #1099) | none | none |

## Numbering

ADR numbers are stable and never reused. The next free number is **ADR-032**.
Files that are audits *about* an ADR belong under `docs/archive/`, not in this
folder with a conflicting ADR number.
