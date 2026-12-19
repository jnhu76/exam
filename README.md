<div align="center">

![KnowScale — Self-hosted Exam & Assessment Platform](docs/assets/brand/knowscale-banner.png)

# KnowScale

**Self-hosted exam & assessment platform for controlled testing, grading, and on-premise deployment.**

Run exams on your own infrastructure — from authoring and delivery to grading,
recovery, audit, and day-2 operations.

[![Release](https://img.shields.io/badge/release-v0.0.18-blue.svg)](https://github.com/jnhu76/exam/releases)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)](LICENSE)
[![Self-hosted](https://img.shields.io/badge/deployment-self--hosted-success.svg)](INSTALL.md)
[![Docker](https://img.shields.io/badge/Docker-Compose-2496ED.svg?logo=docker&logoColor=white)](INSTALL.md)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-18-4169E1.svg?logo=postgresql&logoColor=white)](https://www.postgresql.org/)

[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6.svg?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-24-5FA04E.svg?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![React](https://img.shields.io/badge/React-19-149ECA.svg?logo=react&logoColor=white)](https://react.dev/)
[![pnpm](https://img.shields.io/badge/pnpm-11-F69220.svg?logo=pnpm&logoColor=white)](https://pnpm.io/)
[![Playwright](https://img.shields.io/badge/E2E-Playwright-2EAD33.svg?logo=playwright&logoColor=white)](https://playwright.dev/)
[![AI-assisted: Codex](https://img.shields.io/badge/AI--assisted-Codex-412991.svg?logo=openai&logoColor=white)](AGENTS.md)

[**Install**](INSTALL.md) · [**Documentation**](docs/README.md) · [**Roadmap**](docs/roadmap/current.md) · [**Contributing**](CONTRIBUTING.md)

**English** · [简体中文](README.zh-CN.md)

</div>

---

## ✨ What is KnowScale?

KnowScale is a LAN/on-premise, single-tenant platform for creating, delivering,
and grading exams. An institution deploys one instance; candidates take
exams on the local network. There are no cloud dependencies, no external
APIs, and no telemetry.

The system supports open-book quizzes and proctor-supervised exams with
objective auto-grading, manual grading, and result publishing with
inbox notifications. Supervision here means role-scoped proctor
assignments, exam monitoring, incident handling, and attempt recovery
with human oversight — not lockdown browsers, device binding, IP-based
identity proof, or AI/camera proctoring, none of which are implemented
(see [Standard capabilities](docs/product/standard-supported-capabilities.md)).

## 🧩 Core Features

- **Exam lifecycle** — draft, publish, open, close, archive, cancel
- **Timing modes** — timed window, deadline, untimed
- **Answer save protocol** — versioned, idempotent, conflict-detecting
  server-side answer persistence with automatic retry while the exam
  page is open. Edits not yet sent to the server (inside the ~1.5 s
  autosave debounce) live in memory only and can be lost on refresh;
  there is no durable offline draft and no offline exam mode
  ([save semantics](docs/product/standard-supported-capabilities.md#5-answer-save-semantics))
- **Auto-grading** — single choice, multiple choice, true/false, fill
  blank
- **Manual grading** — subjective text responses with rubric-based
  scoring
- **Result publishing** — immediate, after grading, or manual release;
  inbox notifications with optional email delivery
- **Candidate recovery** — disrupted attempt detection via heartbeat,
  self-service restore, admin recovery center
- **Identity lifecycle** — staff invitation, email password reset,
  account activation/deactivation
- **Role-based access** — Admin, Teacher, Candidate, Proctor, Grader,
  Maintainer with scoped permissions
- **Operational controls** — health/diagnostics views, structured audit
  log. Backup and restore are operator-owned (`scripts/db-backup.sh`);
  the product ships no backup scheduler, evidence ledger, or
  automated recovery control plane
- **Email delivery** — in-process outbox loop with retry, lock recovery,
  and optional SMTP
- **Docker deployment** — prebuilt images, single-command startup,
  optional Redis

## 🚀 Quick Start

### Docker — recommended

```bash
git clone https://github.com/jnhu76/exam.git && cd exam
node scripts/init-production-env.mjs                      # create .env.production, fill secrets
docker compose --env-file .env.production up -d        # pull prebuilt images, start web + app + db
docker compose --env-file .env.production ps           # wait for all three (healthy)
```

Each KnowScale release publishes a matched pair of images — the API image and
the Web image under the same version tag. `init-production-env.mjs` fills
both image references from `.release-version`, so a normal install never
chooses between them.

Bootstrap the first Admin — there is no public self-register path:

```bash
docker compose --env-file .env.production exec app \
  node dist/scripts/bootstrap-admin.js \
  --username admin --password '<STRONG_PASSWORD>' \
  --name 'System Admin' --organization-name 'My Organization'
```

Open `http://localhost` (the `web` nginx edge — static SPA + API proxy,
host `EXAM_PORT`, default 80) and log in.

### Local development

```bash
pnpm install
pnpm db:up           # start PostgreSQL + Redis for development
pnpm db:migrate      # run migrations
pnpm db:seed         # seed test users (admin / candidate)
pnpm dev             # API on :3000, Web on :5173
```

> **Need the full path?** See [INSTALL.md](INSTALL.md) for LAN access,
> Redis, email, first-install options, and troubleshooting.

## 📚 Documentation

The canonical documentation index is
[`docs/README.md`](docs/README.md).

| Document | Purpose |
| --- | --- |
| [INSTALL.md](INSTALL.md) | First installation — zero to running |
| [First exam guide](docs/guides/first-exam.md) | Admin walkthrough — install to published results (English glosses over the zh-CN UI) |
| [Standard capabilities](docs/product/standard-supported-capabilities.md) | What Standard supports today — save semantics, recovery/fault domains, explicit non-guarantees (version-bound) |
| [`docs/deployment/`](docs/deployment/) | Production deployment, topology, runbooks |
| [`docs/operations/`](docs/operations/) | Backup, upgrade, diagnostics, email |
| [`docs/development/`](docs/development/) | Local setup, testing, E2E, commands |
| [`docs/SPEC.md`](docs/SPEC.md) | Product specification — invariants, domain model |
| [`docs/roadmap/current.md`](docs/roadmap/current.md) | Current phase status and next steps |
| [`docs/standards/code-quality.md`](docs/standards/code-quality.md) | Code quality rules, gates, AI coding rules |
| [`docs/standards/testing.md`](docs/standards/testing.md) | Testing and CI contract |
| [`docs/architecture/authorization.md`](docs/architecture/authorization.md) | Capability-based authorization model |
| [`docs/adr/README.md`](docs/adr/README.md) | Architecture Decision Records index |

Historical material — plans, audits, and phase history — lives under
[`docs/archive/`](docs/archive/) and is not current implementation guidance.

## 🧱 Tech Stack

| Layer | Tech |
| --- | --- |
| Frontend | React 19 + Vite + TypeScript + shadcn/ui + TailwindCSS v4 |
| Backend | Node.js 24.22 + Fastify + TypeScript + Zod validation |
| Database | PostgreSQL 18.4 via Drizzle ORM |
| Cache | Redis 7 — optional, shared rate limiting |
| Auth | HTTP-only cookie + JWT, argon2 password hashing |
| Monorepo | pnpm 11 + Turborepo 2.9.16 |

## 🗺️ Project Status

| Phase | Status | Summary |
| --- | --- | --- |
| Phase 1 — Minimal Deliverable | ✅ Complete | Admin + Candidate reliable exam loop |
| Phase 2 — Exam Operation | ✅ Complete — MVP subset | Lifecycle, recovery, grading, diagnostics |
| Phase 3 — Collaboration / Permissions | ✅ Generic Runtime complete | Authorization infra + scoped roles built; [#584](https://github.com/jnhu76/exam/issues/584) is closed with unproven residuals. High-Assurance [#293](https://github.com/jnhu76/exam/issues/293) is not started; selected OPEN Issues govern active work. |
| P7 — System Readiness | ✅ Complete | Hardening, operator backup/restore tooling (product backup-evidence surfaces later removed by [ADR-023](docs/adr/ADR-023-remove-backup-evidence-subsystem.md); backup/restore remains Host-operator-owned), operational control, RBAC remediation |
| Phase 4 — Platformization | ⏳ Not started | Multi-tenant, API keys, webhooks — deferred |

See [`docs/roadmap/current.md`](docs/roadmap/current.md) for the detailed phase
summary and [`docs/status/implementation-status.md`](docs/status/implementation-status.md)
for what is implemented now.

## 🤝 Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for how to find issues, set up your
environment, and submit pull requests.

AI coding agents must read and follow [AGENTS.md](AGENTS.md) before making any
changes.

## ⚖️ License

Licensed under the [GNU Affero General Public License v3.0](LICENSE)
(AGPL-3.0). See `LICENSE` for the authoritative terms.
