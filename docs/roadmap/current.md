# Current Roadmap

> Phase-level status **projection**, not a universal executable backlog.
> Stable phase boundaries: [`phase-roadmap.md`](phase-roadmap.md).
> Select work through the [work index](post-mvp-issues.md). The [Exam 2.0 proposal](../design/exam-2.md) describes target behavior only.

## Status snapshot

| Phase / program | Status | Notes |
| --- | --- | --- |
| Phase 1 — Minimal Deliverable | ✅ CLOSED | Admin + Candidate reliable exam loop delivered. |
| Phase 2 — Exam Operation | ✅ CLOSED for supported MVP subset | Additional high-assurance capabilities are separate. |
| Phase 3 — Collaboration / Permissions | 🟡 PARTIALLY IMPLEMENTED | Generic runtime delivered. See the implementation status for remaining scope. |
| P7 — System Readiness and Exam Modes | ✅ CLOSED | [Historical closeout](../archive/audits/P7-FINAL-PROGRAM-CLOSEOUT.md). |
| Controlled / Strict High-Assurance | ⬜ NOT STARTED | #293 is a future composition umbrella; #315/#316/#317 are missing. No automatic activation. |
| Phase 4 — Platformization | ⬜ NOT STARTED | Demand-driven, separately decision-gated. |

For as-built reality, consult [`implementation-status.md`](../status/implementation-status.md)
and current code/test evidence. Reconcile disagreements rather than choosing a
convenient authority.

## Selecting executable work

1. Select a specifically authorized **OPEN** Issue. That Issue owns task
   scope, checkpoints, ordering, acceptance criteria and non-goals.
2. Reconcile it with current master and the relevant normative authority before
   editing; fix stale assumptions in the Issue.
3. A parent umbrella governs only its declared domain. Neither a closed
   roadmap nor an unrelated open umbrella is a universal current tracker.
4. This page and [`post-mvp-issues.md`](post-mvp-issues.md) are
   **projections/navigation**. GitHub owns actual open/closed status.
5. If no open task has been selected for a phase, the phase has no active
   execution owner; do not infer one from Issue ordering.

## Permanent boundary

PostgreSQL remains the sole durable exam authority; Redis is bounded
rate-limit coordination, not a second durable authority. No mandatory cloud,
MQ, cache or multi-instance adoption follows from this roadmap.
Service APIs, webhooks, multi-tenancy, external log shipping and custom roles
remain demand-driven under their own Issues.
