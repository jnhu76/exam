# Testing & CI Contract

> **Authority**: This document is the single source of truth for test SEMANTICS —
> boundaries, isolation, resource lifecycle, and the CI lane contract.
> Implementation may NOT deviate from these rules without updating this
> document first. Exact executable command wiring (flags, script names,
> current invocation form) is owned by `package.json` scripts and
> `.github/workflows/*`; command examples in this document are projections of
> that wiring, and a mismatch is documentation drift to fix against the
> scripts — never a second command authority.

## Table of Contents

1. [CI Lanes](#1-ci-lanes)
2. [Environment Variable Contract](#2-environment-variable-contract)
3. [Time / Async Testing Contract](#3-time--async-testing-contract)
4. [E2E Contract](#4-e2e-contract)
5. [Local Test Matrix](#5-local-test-matrix)
6. [CI E2E Test Matrix](#6-ci-e2e-测试矩阵)
7. [Verification Checklist](#7-verification-checklist)

---

## 1. CI Lanes

The CI pipeline (`.github/workflows/ci.yml`) runs on every PR to `master`.
`static` is the first authority gate. After it passes, `verify-build` remains
the build gate (full Turbo build + production resolution oracle). CI uses ZERO
GitHub Actions artifacts — the private-repo artifact storage quota once
blocked the whole pipeline — so the Web/API test jobs, package coverage, and
the two E2E shards each run the same standard `pnpm build` in their own execution context,
accelerated by the shared GitHub-backed `.turbo` cache. PR CI runs no
deployment suite; the production deployment itself is the acceptance surface
(§1.6).

### 1.1 Static Checks

| Field | Value |
|-------|-------|
| **Job name** | `static` |
| **Command** | `pnpm verify:static` |
| **Services** | None |
| **Env vars** | None (inherits runner defaults) |
| **Allowed resources** | CPU only (format, lint, typecheck) |
| **Forbidden** | Database access, network calls, file writes outside repo |
| **Timeout** | 10 minutes |
| **Cache** | pnpm store plus GitHub-backed `.turbo` cache. Turbo remains the authority for task hashes; the GitHub cache only persists its local CAS between runners/runs. |
| **Failure attribution** | `format:check` → Prettier issue; `lint` → console-output violation; `lint:arch` → dependency boundary violation; `typecheck` → TypeScript error |

### 1.2 Build Gate (zero-artifact CI)

| Field | Value |
|-------|-------|
| **Job** | `verify-build` |
| **Command** | `pnpm build` |
| **Dependency** | Runs after `static` |
| **Scope** | Full Turbo build: workspace package `dist/**` plus `apps/api/dist/**` and `apps/web/dist/**` |
| **Turbo cache** | Restores the same GitHub-backed `.turbo` CAS used by `static`; Turbo task hashes decide reuse. |
| **Artifacts** | NONE. CI uploads no GitHub Actions artifacts (storage quota on this private repo is a hard external limit). Downstream jobs rebuild locally — see below. |
| **Downstream builds** | `web-tests`, `api-tests`, `package-coverage`, and the two E2E shards each restore the `.turbo` cache (same-run, same-sha primary key) and run the same `pnpm build` before their test command. Turbo replays cached task outputs only when the current inputs hash to the same task, so a cache hit or miss changes speed, never provenance: every job tests the SHA it checked out, on first runs and partial reruns alike. |
| **Why job-local** | Filtered test/coverage/E2E commands bypass the root Turbo `^build` graph, so dist must be produced inside the job; sharing via artifacts was removed after the storage quota blocked the pipeline. |
| **Trust boundary** | Deployment acceptance never consumed the CI build product and still does not: the operator's real `docker compose` run uses the pinned release images. |

### 1.3 Web Tests

| Field | Value |
|-------|-------|
| **Job** | `web-tests` |
| **Command** | `pnpm --filter @exam/web test` |
| **Input build** | Restores the `.turbo` cache and runs `pnpm build` in-job before the test run (no cross-job artifact; §1.2). |
| **Services** | None (pure jsdom) |
| **Env vars** | None set by the job or the config — Vitest defaults `NODE_ENV` to `test` when unset; `APP_MODE` is not set (the web suite reads no `APP_MODE`-dependent config) |
| **Allowed resources** | CPU (jsdom) |
| **Forbidden** | Database access, Redis, network calls |
| **Timeout** | 10s per test (CI guardrail in `vitest.config.ts`) |
| **Failure attribution** | Test failure → check `apps/web/src/**/*.test.tsx` |

PR CI runs the web suite WITHOUT coverage instrumentation; the local
`pnpm --filter @exam/web coverage` lane (thresholds in `vitest.config.ts`)
remains available on demand and via `pnpm verify`.

### 1.4 API Tests

| Field | Value |
|-------|-------|
| **Job** | `api-tests` |
| **Command** | `TEST_DB_ISOLATION=worker-database API_TEST_MAX_WORKERS=4 pnpm --filter @exam/api test` |
| **Input build** | Restores the `.turbo` cache and runs `pnpm build` in-job before the test run (no cross-job artifact; §1.2). |
| **Services** | PostgreSQL (via CI service container on `localhost:5432`) |
| **Env vars** | `DATABASE_URL=postgresql://exam:exam@localhost:5432/exam_test`, `TEST_DATABASE_URL=postgresql://exam:exam@localhost:5432/exam_test`, `JWT_SECRET=ci-test-secret`, `APP_MODE=ci`, `NODE_ENV=test`, `DEPLOYMENT_MODE=singleTenant`, `REDIS_URL=redis://localhost:6379`, `TEST_DB_ISOLATION=worker-database`, `API_TEST_MAX_WORKERS=4` |
| **Allowed resources** | PostgreSQL (`exam_test`), Redis, CPU |
| **Forbidden** | `exam` or `exam_e2e` databases, filesystem writes outside repo |
| **Failure attribution** | DB errors → check Postgres service; timeout → check `API_TEST_MAX_WORKERS`; auth → check `JWT_SECRET` |

### 1.5 Package Coverage

| Field | Value |
|-------|-------|
| **Job** | `package-coverage` |
| **Command** | `pnpm --filter "./packages/*" coverage` |
| **Input build** | Restores the `.turbo` cache and runs `pnpm build` in-job before coverage (no cross-job artifact; §1.2). |
| **Services** | PostgreSQL (for `@exam/db` tests only) |
| **Env vars** | Same as API coverage (inherited from job-level `env:`) |
| **Allowed resources** | PostgreSQL (`exam_test`), CPU |
| **Forbidden** | `exam` or `exam_e2e` databases |
| **Note** | Each package's coverage is independent. `@exam/auth` tests are pure unit tests (no DB). `@exam/db` tests require PostgreSQL. Other packages (domain, contracts, authz, exam-engine, import-export) are pure unit tests. |
| **Failure attribution** | Check which package failed in the step output |

### 1.6 Release publication (release workflow)

| Field | Value |
|-------|-------|
| **Workflow** | `release` (`.github/workflows/release.yml`) — NOT PR CI |
| **Ordering** | Validate version contract → build API image → build Web image → push both → immutable tag → GitHub Release. Both images build before anything irreversible happens, so a failed second build cannot leave a half-published release. |
| **No deployment simulation** | The workflow runs no compose/deployment simulation; deployment acceptance is the real `docker compose` execution by the operator (runbook §3/§11). |

### 1.7 E2E (Playwright)

The only Playwright version authority is the exact `@playwright/test` version in
`apps/e2e/package.json` (plus the frozen lockfile). The canonical runtime
resolver/verifier is `scripts/ci/playwright-runtime.mjs`: `github-output`
exports the official Playwright image reference once in `verify-build`;
`verify` requires the installed test package and the image-provided browser
to match. Both browser execution paths use this same image and verifier:
sharded E2E runs in a GitHub job container; the production transport rehearsal
must keep real Docker Compose running on the host, so only its browser test
runs with `docker run`. There is no browser install, no APT install, and no
whole-image `actions/cache` in either path. Image pulls on fresh GitHub-hosted
runners remain an explicit startup cost, not a cached guarantee.



| Field | Value |
|-------|-------|
| **Job** | `e2e` (matrix: `shardIndex: [1, 2]`, `shardTotal: [2]`) |
| **Command** | `pnpm --filter @exam/e2e exec playwright test --shard=${{ matrix.shardIndex }}/${{ matrix.shardTotal }}` |
| **Input build** | Job-local: `.turbo` cache restore + `pnpm build` inside each shard (no cross-job artifact; §1.2). |
| **Browser runtime** | Official Playwright Noble container; its image reference is resolved exactly once by `scripts/ci/playwright-runtime.mjs github-output` in the existing Build job and exported as `playwright_image`, from the exact `@playwright/test` version in `apps/e2e/package.json`. Browser and system dependencies are preinstalled; no runtime APT/browser installation or browser cache. pnpm store remains cached. |
| **Services** | PostgreSQL (`exam_e2e` at `postgres:5432` inside the job container's GitHub service network) |
| **Env vars** | `DATABASE_URL=postgresql://exam:exam@postgres:5432/exam_e2e`, `TEST_DATABASE_URL=postgresql://exam:exam@postgres:5432/exam_e2e`, `JWT_SECRET=e2e-test-secret`, `APP_MODE=e2e`, `NODE_ENV=test`, `DEPLOYMENT_MODE=singleTenant`, `E2E_BASE_URL=http://localhost:3000`, `E2E_SHARD_TOTAL=${{ matrix.shardTotal }}` (2), fast scanner intervals (`HEARTBEAT_TIMEOUT_MS=15000`, etc.), `RATE_LIMIT_MAX=1000`, `RATE_LIMIT_WINDOW_MS=60000` |
| **Allowed resources** | PostgreSQL (`exam_e2e`), CPU, Chromium |
| **Forbidden** | `exam` or `exam_test` databases, a host port that contradicts `DB_HOST_PORT` (default 5432) |
| **Failure attribution** | Server startup → check `server.log`; test failure → check `test-results/`; shard-specific → check shard index |

---

## 2. Environment Variable Contract

### 2.0 Env-file source surface (#741)

Physical env files live ONLY at the repository root. The complete supported
set is owned by `config/envFilePolicy.ts` and enforced fail-loud by
`pnpm lint:env-surface` (scripts/check-env-surface.mjs, part of
`verify:static`):

| Root file | Owner | Read by |
|---|---|---|
| `.env` | local development | API dev profile (`loadRootEnv`, repo-root `.env` only), web dev (`vite.config.ts`, development mode only), vitest seeding, Drizzle, dev Compose |
| `.env.test.local` | developer test override | vitest only |
| `.env.production` | deployment | `docker compose --env-file` only |
| `.env.example` / `.env.production.example` | tracked templates | never a runtime source |

There is no other env-file source: no `.env.local` / `.env.development*` /
`.env.test` / `.env.production.local`, and no nested `apps/*/.env` or
`packages/*/.env` — Vite/Vitest implicit env-file discovery is disabled
(`envDir: false` in every vite/vitest config), unsupported files that exist
anyway fail the guard, and the loaders read their supported files by exact
path so unsupported files are provably ignored. In the vitest configs that
admit file sources (`@exam/api` incl. its two fixture child configs, and
`@exam/db`), file-level precedence is `.env.test.local` over `.env`; shell
exports win over both (those configs seed `process.env` only-if-undefined),
and `TEST_RUNTIME_ENV` owns `APP_MODE`/`NODE_ENV` in their worker projection
(§2.4 has the exact per-project matrix).

**Fixture discipline:** permanent tests MUST NOT write any repository
env-file authority — env fixtures live under `mkdtemp`/`/tmp` (a hard kill
can never leave a runtime authority behind). Physical-admission tests use
the mechanism seam (`admitEnvFile` in `loadRootEnv.ts` accepts a path; only
`loadRootEnv` decides which path is a supported source). The guard's G4
section rejects repository-anchored env writers in test files.

### 2.1 `DATABASE_URL`

| Context | Value | Purpose |
|---------|-------|---------|
| Local dev (constructed) | `postgresql://exam:exam@localhost:<DB_HOST_PORT>/exam` (default 5432) | Runtime/dev |
| CI verify | `postgresql://exam:exam@localhost:5432/exam_test` | Both DATABASE_URL and TEST_DATABASE_URL point to same test DB |
| CI E2E | `postgresql://exam:exam@localhost:5432/exam_e2e` | E2E seed + runtime |
| WSL E2E | `postgresql://exam:exam@localhost:<DB_HOST_PORT>/exam_e2e` (default 5432) | E2E runtime |

**Rules:**
- `DATABASE_URL` is for **runtime/dev** use only.
- Unit/integration tests MUST NOT silently fall back to `DATABASE_URL`.
- The DB resolver (`resolveDatabaseUrl`) enforces this: test/ci/e2e modes use `TEST_DATABASE_URL` when set, otherwise a LOCAL test URL constructed from `DB_HOST_PORT` (single source — changing `DB_HOST_PORT` once makes local `pnpm test` follow automatically), and never fall back to `DATABASE_URL`.

### 2.2 `TEST_DATABASE_URL`

| Context | Value | Purpose |
|---------|-------|---------|
| Local dev (`.env.test.local`) | optional — when unset resolves to `postgresql://exam:exam@localhost:<DB_HOST_PORT>/exam_test` (default 5432) | vitest runtime |
| CI verify | `postgresql://exam:exam@localhost:5432/exam_test` | vitest runtime |
| CI E2E | `postgresql://exam:exam@localhost:5432/exam_e2e` | E2E seed + runtime |

**Rules:**
- An explicit `TEST_DATABASE_URL` always wins (CI / remote DB / special case).
  Ownership splits by layer (§2.8): the BASE database is
  environment/operator-owned — the harness verifies it is connectable and
  fails fast if missing, and never creates, drops, or falls back for it. The
  lifecycle INSIDE the target stays harness-owned: test schemas are
  created/dropped and production migrations run there (worker-database mode
  additionally derives physical worker DBs with their own permission and
  lifecycle contract). An explicit base DB is therefore NOT "never migrated" —
  only its existence is external.
- Set-but-empty (`TEST_DATABASE_URL=`) counts as unset.
- When unset, the resolver constructs a LOCAL test URL from the single-source `DB_HOST_PORT` (the same variable `docker-compose.dev.yml` publishes and dev `DATABASE_URL` construction uses) and targets `exam_test`, which the harness self-provisions when missing (see §2.8). There is nothing to keep in sync.
- Must point to a database whose name contains `test`, `e2e`, or `ci`.
- The name-safety guard in `resolveTestBranchUrl()` enforces this unless `ALLOW_UNSAFE_TEST_DATABASE_URL=1`.
- In CI, `DATABASE_URL` and `TEST_DATABASE_URL` often point to the same test database. This is allowed because both are test databases.
- WSL E2E sets `APP_MODE=e2e` and an explicit `TEST_DATABASE_URL` (the serial `exam_e2e` or per-shard `exam_e2e_w{N}` URL) and explicitly unsets `DATABASE_URL` / `TEST_DB_URL`, so the resolver always takes the explicit test-URL branch — the name-safety guard passes on the e2e names, and the dev DB is unreachable by construction.

### 2.3 `JWT_SECRET`

| Context | Value | Purpose |
|---------|-------|---------|
| CI verify | `ci-test-secret` | API + package tests |
| CI E2E | `e2e-test-secret` | E2E runtime |
| Local dev | from `.env` or `"development-only-change-me"` fallback | Dev runtime |

**Rules:**
- CI may set `JWT_SECRET` globally for all test jobs.
- **Production guard tests** (e.g., `packages/auth/src/session.test.ts`) MUST use `vi.stubEnv` to override `JWT_SECRET` to `""` and `APP_MODE` to `"production"`. They MUST NOT modify the CI global `JWT_SECRET`.
- `vi.unstubAllEnvs()` MUST be called in `afterEach` to restore the original env.

### 2.4 `NODE_ENV`

| Context | Value |
|---------|-------|
| CI jobs that export it (`api-tests`, `package-coverage`, `e2e`) | `test` — explicit job-level `env:` injection |
| CI vitest job without an `env:` block (`web-tests`) | `test` via Vitest's own default (unset → `test`), NOT CI-injected |
| CI jobs that run no vitest/playwright runtime (`static`, `verify-build`, `production-transport-regression`) | unset |
| Local dev | `development` |
| Production | `production` |

**Rules:**
- `TEST_RUNTIME_ENV` (`config/vitest.shared.ts`) forces both `NODE_ENV=test`
  and `APP_MODE=test`, but only in the vitest projects that import it:
  `@exam/api` (incl. its two fixture child configs), `@exam/db`, and
  `@exam/auth` — the projects whose suites resolve mode-dependent config or
  pin a deterministic mode. The remaining vitest projects (`@exam/web`,
  contracts, authz, domain, exam-engine, import-export) set no `test.env`:
  they rely on Vitest's own default `NODE_ENV=test` (applied only when the
  variable is unset — an exported host value would win) and read no
  `APP_MODE`. `pnpm lint:db-config` Guard 3 pins the constant's presence for
  the API and DB configs only; the other projects' reliance on the Vitest
  default has no automated guard.
- CI's explicit `NODE_ENV=test` and its `APP_MODE=ci`/`e2e` are separate
  job-level injections; the workflow-level `env:` sets neither (only
  Turbo/team and `TEST_INFRA_SCOPE`). Mode selection follows `APP_MODE`
  first, with `NODE_ENV` as its fallback (§2.5).
- Production behavior tests MUST use `vi.stubEnv("NODE_ENV", "production")`.

### 2.5 `APP_MODE`

| Context | Value | Effect |
|---------|-------|--------|
| CI verify | `ci` | Routes to `TEST_DATABASE_URL`; non-production mode |
| CI E2E | `e2e` | Routes to `TEST_DATABASE_URL`; E2E mode |
| Local dev | `development` | Routes to `DATABASE_URL` |
| Production | `production` | Routes to `DATABASE_URL`; production guards active |
| Vitest (API/DB/auth + fixture children) | `test` (forced by `TEST_RUNTIME_ENV` in those configs; other vitest projects set no `APP_MODE`) | Routes to `TEST_DATABASE_URL` when set, else a LOCAL URL constructed from `DB_HOST_PORT` |

**Rules:**
- `APP_MODE` is the authoritative runtime mode selector.
- `NODE_ENV` is a fallback when `APP_MODE` is unset.
- Valid values: `development`, `test`, `e2e`, `ci`, `production`.
- `APP_MODE=ci` and `APP_MODE=test` take the identical test-like branch
  (`packages/db/src/databaseUrl.ts`); `ci` is a compatibility value for the
  CI verify environment with no runtime behavior of its own, while `test` is
  the value the vitest harness forces. Enum values describe DB routing, not
  deployment scenarios (#636).
- `APP_MODE=multiTenant` must fail fast at startup (Phase 4 only).

### 2.6 `REDIS_URL`

| Context | Value | Purpose |
|---------|-------|---------|
| CI verify | `redis://localhost:6379` | API tests that use Redis (a CI service container supplies it) |
| CI E2E | Not set | E2E doesn't need Redis |
| Docker | `redis://redis:6379` | Container internal |
| Local dev | Unset by default; opt-in `redis://localhost:<REDIS_HOST_PORT>` (the `pnpm db:up` Redis, loopback-only) | The container being available ≠ the application's Redis mode being enabled: `REDIS_URL` unset → Redis mode `off` (in-memory rate limiting), so a developer must export `REDIS_URL` explicitly to exercise Redis-dependent behavior |

**Rules:**
- API tests that exercise Redis-backed rate limiting, session storage, or
  pub/sub are Redis-**gated**: they run only when Redis is configured AND
  reachable.
- Redis-gated suites **SKIP — never fail —** when `REDIS_URL` is unset or
  Redis is unreachable (live reachability probe, e.g.
  `apps/api/src/routes/redis.test.ts`,
  `apps/api/src/plugins/rateLimit.redis.test.ts`); tests that don't use
  Redis (pure unit tests) are unaffected.
- `@exam/db` tests do NOT require Redis.
- `@exam/auth` tests do NOT require Redis.

### 2.7 `DEPLOYMENT_MODE`

| Context | Value | Mechanism |
|---------|-------|-----------|
| CI jobs that inject it (`api-tests`, `package-coverage`, `e2e`) | `singleTenant` | explicit job-level `env:` in `.github/workflows/ci.yml` — the only CI injection sites; no workflow-level default |
| CI jobs with no settings resolution (`static`, `verify-build`, `web-tests`) | variable absent | nothing injects or consumes it there |
| Production / rehearsal containers (incl. the `production-transport-regression` stack) | `singleTenant` unless the operator env sets otherwise | Compose service `environment` projection `DEPLOYMENT_MODE: ${DEPLOYMENT_MODE:-singleTenant}` (`docker-compose.yml`), interpolated from the shell / `--env-file .env.production`; the image itself sets no `DEPLOYMENT_MODE` |
| Any process resolving app settings without an injected value | `singleTenant` | application resolved default — `settings.ts::deploymentModeLeaf` (`defaultRaw: "singleTenant"`; unset or empty → `singleTenant`) — a resolved fact, not an injection |

**Rules:**
- Phase 1.x is single-tenant only. The effective value is `singleTenant`
  everywhere today, but through three different mechanisms — explicit CI
  job injection, Compose interpolation projection, and the application's
  resolved default; the table states which applies where. (The earlier
  "CI (all)" phrasing was imprecise: only three CI jobs inject it, and the
  Compose/application defaults cover every other context.)
- `DEPLOYMENT_MODE=multiTenant` must fail fast at startup — the settings
  leaf throws (`SettingsError`) on `multiTenant` and on any other
  non-empty invalid value. `multiTenant` remains a Phase 4
  platformization capability, not a runnable mode today.

### 2.8 Test Database Lifecycle Ownership

The single authority for "who creates / verifies / drops which test database".
The runtime seam is `packages/db/src/testDbBootstrap.ts` (`prepareTestDatabase`),
wired into both vitest globalSetups (`apps/api/vitest.globalSetup.ts`,
`packages/db/vitest.globalSetup.ts`).

```
                    PostgreSQL server
                           |
             +-------------+-------------+
             |                           |
     explicit test URL            implicit local URL
  (TEST_DATABASE_URL/TEST_DB_URL)  (constructed from DB_HOST_PORT,
             |                      always exam_test)
     operator-owned DB              Exam-owned convenience DB
             |                           |
   MUST already exist             MAY self-provision if missing
             |                           |
  verify + FAIL FAST if absent    ensure -> migrate -> test
```

| Lifecycle | Owner | Notes |
|-----------|-------|-------|
| PostgreSQL server (local) | developer (`pnpm db:up`) | `docker-compose.dev.yml`; no initdb SQL — `POSTGRES_DB` creates only `exam` |
| Implicit local `exam_test` | Exam test harness | Self-provisioned by `prepareTestDatabase` whenever missing; survives `DROP DATABASE` without container reset |
| Explicit `TEST_DATABASE_URL` target | environment / operator (CI service, remote DB) | Base-database existence/lifecycle is operator-owned: verified connectable, NEVER created or dropped by the harness — restricted no-CREATEDB roles work for file-schema isolation. Schema lifecycle INSIDE the target is harness-owned: test schemas are created/dropped and production migrations run (`explicit base DB ≠ never migrated` must not be claimed). Worker-database isolation still derives physical DBs and needs CREATEDB |
| Worker DBs `exam_test_w<N>` | Exam test harness | One physical DB per execution slot (`VITEST_POOL_ID`, bounded by `maxWorkers`); names are reused run over run. Bounded idle residue from an earlier larger `maxWorkers` (idle `w3/w4`) is acceptable — there is deliberately NO sweep/garbage collection |
| Package worker DBs `exam_test_db_w<N>` (CI: `exam_test_db_s<shard>_w<N>`) | Exam test harness (`@exam/db` only, #648) | Ordinary package tests' worker slots (`getWorkerScopedTestDb` → `resolveDbPackageTestScope`): ensured + migrated once per slot, reused across files with the once-per-file `resetPostgres()` boundary; never dropped by test runs. Slot identity is owned by the worker slot (+ shard in CI) only — `API_TEST_GROUP` never alters it. Names are provably disjoint from API slots. Under `TEST_DB_ISOLATION=file-schema` the adapter takes no slot: it delegates to `getIsolatedTestDb` (per-file schema, no CREATEDB needed), and worker-database invocations only are protected by the package-db run lease `exam_test_db_worker_database_run` (held by `packages/db/vitest.globalSetup.ts`) — a second simultaneous `@exam/db` worker-database run on the same server fails immediately |
| Schemas `test_*` | per-test-file isolation (`testIsolation.ts`) | Created + dropped per file |
| Schema content | production Drizzle migrations only | No test-only schema DDL anywhere |
| Seed data | test bodies (`seed()` after migration) | `pnpm db:seed:demo` seeds ONLY the dev `exam` DB |
| E2E DB `exam_e2e*` | E2E runners (`scripts/e2e/*`) | Own their full lifecycle; out of scope here |
| CI DB | CI service containers (`POSTGRES_DB=exam_test`) | Operator-owned; the harness never creates on it |

**Rules:**

- Set-but-empty `TEST_DATABASE_URL=` counts as UNSET (template artifact, not an
  operator decision).
- The name-safety guard (name contains `test`/`e2e`/`ci`) applies on both
  branches.
- `prepareTestDatabase` refuses to run in production mode.
- Turbo cache identity: every DB-routing / topology variable
  (`TEST_DATABASE_URL`, `TEST_DB_URL`, `DB_HOST_PORT`, `TEST_DB_ISOLATION`,
  `API_TEST_MAX_WORKERS`, `TEST_INFRA_SCOPE`, `TEST_SHARD_INDEX`,
  `TEST_WORKER_ID`, `TEST_ADMIN_DATABASE`, `ALLOW_UNSAFE_TEST_DATABASE_URL`,
  `API_TEST_GROUP`, `TEST_QUEUE_MODE`) and every DB-behavior budget leaf
  (`DB_CONNECT_TIMEOUT_MS`, `DB_STATEMENT_TIMEOUT_MS`,
  `DB_QUERY_DEADLINE_MS` — #1109; an override changes what a green run
  proved about query failure semantics, so it must never replay a
  default-budget cache hit)
  is declared in the `env` key of the DB-backed test tasks in `turbo.json` —
  passed through AND hashed into the task cache key, so a routing change can
  never replay a green result recorded against a different database. The
  `passThroughEnv`-only shape is forbidden for these tasks.

**Worker-DB physical lifecycle** (`TEST_DB_ISOLATION=worker-database`):

| Event | Create? | Reuse? | Reset? | Drop? |
|-------|---------|--------|--------|-------|
| worker start (slot bootstrap) | ensure + migrate once per process (`exam_test_w<VITEST_POOL_ID>`, memoized per authority) | same slot → yes | — | — |
| test file start (same slot) | — | yes — the SAME physical slot DB | `resetPostgres()` TRUNCATE boundary (mutation-proven) | — |
| run end (success or failure) | — | — | — | nothing — slot DBs persist for the next run |
| process crash | — | — | — | nothing — the next run reuses the same bounded set |
| concurrent second local run | — | — | — | rejected by the globalSetup run lease (see `docs/adr/ADR-007` rule 8) |

Slot identity is `VITEST_POOL_ID` (bounded 1..maxWorkers), NOT
`VITEST_WORKER_ID` (unbounded worker-instance id — the root cause of the
2026-08-26 flake audit, fixed by #335). Physical DB cardinality is therefore
bounded by `maxWorkers` and names are reused run over run; the historical
"~90 physical databases per run" was wrong-cardinality residue from the old
identity binding, not cumulative growth. A later run with a smaller
`maxWorkers` may leave idle `w3/w4` behind — bounded residue, acceptable,
never garbage-collected.

---

## 3. Time / Async Testing Contract

### 3.1 Prohibited Patterns

The following patterns are **forbidden** in all tests (unit, integration, E2E):

| Pattern | Why forbidden |
|---------|---------------|
| `await new Promise(r => setTimeout(r, 10000))` | Real sleep wastes CI time and causes flakes |
| `await new Promise(r => setTimeout(r, 15000))` | Same |
| `await new Promise(r => setTimeout(r, 30000))` | Same |
| Real polling interval wait (e.g., `await delay(15000)`) | Polling is a runtime concern, not a test concern |
| `Date.now()` elapsed assertion with ms tolerance | Clock drift causes flakes across CI runners |
| Test-level `timeout: 30000` to mask hangs | Hangs should be fixed, not absorbed |
| Timer advancement without `act()` wrapper | React state updates outside `act()` cause warnings |
| `userEvent` calls without `await` | Fire-and-forget user events miss async state updates |

### 3.2 Required Patterns

The following patterns are **mandatory** when testing time-dependent behavior:

| Pattern | When to use |
|---------|-------------|
| `vi.useFakeTimers()` / `vi.useRealTimers()` | Any test involving timers, intervals, or `setTimeout` |
| `vi.setSystemTime(date)` | Tests that depend on specific dates |
| `vi.advanceTimersByTimeAsync(ms)` | Advancing fake timers in async code |
| `vi.advanceTimersToNextTimerAsync()` | Advancing to the next scheduled timer |
| `await act(async () => { ... })` | Wrapping React state updates from timer advancement |
| `vi.stubEnv(key, value)` | Isolating environment variables for production-guard tests |
| `vi.unstubAllEnvs()` in `afterEach` | Restoring env after stubbing |
| `vi.resetModules()` + dynamic import | Testing import-time env reads (when function reads env at module load) |

### 3.3 Acceptable Patterns

These are allowed with caution:

| Pattern | When acceptable |
|---------|-------------|
| `waitFor(() => expect(el).toBeInTheDocument())` | Waiting for DOM to appear (small timeout, e.g., 1000ms) |
| `fireEvent.change(el, { target: { value } })` | Non-critical fields in slow tests where `userEvent.type` would exceed timeout |
| Backoff/retry pure function tests | Testing algorithmic logic without real time |
| `Date.now()` for seeding unique data | NOT for elapsed assertions |

### 3.4 Audit completion and background-work lifecycle contract

Audit tests must first select the production durability and lifecycle contract;
a drain is not a substitute for a transaction or a durable response boundary.

| Durability | Completion boundary | Test assertion |
| --- | --- | --- |
| `atomic` | Security-sensitive business mutation and audit insert use the same branded PostgreSQL transaction. | Assert both after success; inject audit failure and assert both absent; inject business failure/no-op and assert no false audit. Do not poll or drain. |
| `synchronous_sensitive_read` | Final audit insert settles before sensitive response data is returned. | Inject audit failure and assert a failed response contains no protected data; immediately query successful evidence. Do not poll or drain. |
| `best_effort` | Response may precede persistence; accepted work belongs to the Fastify audit lifecycle. | Prove audit failure does not change the business HTTP result. Use a controlled deferred promise and explicit drain/close boundary. SIGKILL loss is accepted. |
| `domain_history` | Canonical domain rows own the state; compliance audit is excluded. | Assert the domain transition/save succeeds independently and no excluded audit action is emitted, including idempotent replay. |

`apps/api/src/routes/auditAtomicity.test.ts` uses a transaction-local
PostgreSQL trigger to fail audit insertion for a selected action. This is the
standard deterministic failure injection: it exercises the real repository
and transaction rather than replacing the audit writer with a mock. Each
mutation case must record the HTTP/script result, business state, audit state,
and rollback expectation. The retained families include route-owned,
admin-invariant/role assignment, submit/grading service, exam transition
executor, CLI/bootstrap, and bulk import boundaries.

`apps/api/src/audit/auditArchitecture.test.ts` keeps the five-dimensional
action definition exhaustive, recursively inventories production emitters,
separates ACTIVE from RESERVED/DEPRECATED vocabulary, forbids direct writer
bypasses, and proves that a root `Database` cannot satisfy the branded
`TransactionDatabase` contract. Required inventory invariants are:

```text
ACTIVE_WITH_ZERO_CALLSITES = 0
RESERVED_WITH_ACTIVE_CALLSITE = 0
UNOWNED_DIRECT_WRITER = 0
```

Best-effort background work started by a request, hook, or helper must have an
explicit lifecycle owner. The owner registers the work before control is
released, observes every rejection, removes settled work from its registry,
and provides an awaitable quiescence or drain barrier.

The following rules are mandatory:

- No destructive fixture cleanup may begin while a side effect associated
  with the preceding test is pending.
- A real sleep, retry loop, or cleanup helper is not a synchronization
  barrier. Tests must use the owning component's explicit drain or a
  deterministic deferred-Promise barrier.
- `afterAll` means test callbacks have returned; it does not prove that
  unawaited work created by those callbacks has settled.
- `cleanupBusinessData` deletes business rows while retaining an organization;
  callers must quiesce producers and drain their work first.
- `cleanupOrganizationTestData` is the low-level destructive organization
  delete. API tests must go through `TestContext.cleanupOrganizationData(orgId)`
  (or `withQuiescentReset`), which proves fixture quiescence for the current
  generation before the delete enters; see §3.6. The low-level helper does not
  discover or wait for application-owned work by itself.
- Applications built with `buildTestApp` expose `drainAuditWrites()` for
  best-effort tests. It drains audit writes only; fixture quiescence (`§3.6`)
  remains the destructive-cleanup barrier. `cleanup()` closes the app (whose
  audit close hook drains accepted work) only after fixture quiescence.
- A test-owned Fastify builder that exercises `recordBestEffortAudit` must also
  register the production audit lifecycle plugin. It must not substitute an
  immediately awaited test-only sink that hides production lifecycle races.

The ordinary test barrier includes writes scheduled while a drain is active
until the pending set becomes empty. Production close first stops accepting
new best-effort work, then drains for 10 seconds. Timeout tests use fake timers
and a controlled unresolved promise; they assert the returned timed-out result,
pending count, late-work rejection, no lifecycle-owned fatal/process mutation,
and bounded completion. The server may log a warning, but best-effort loss alone
must not set a nonzero exit code. Real sleeps and polling are forbidden here.

### 3.5 Attempt-suite fixture lifecycle

The seven attempt suites below use one organization per test.
Their business data has the same lifetime as that organization. Each
`beforeEach` drains accepted audit writes left by the preceding request before
deleting a stale prefixed organization; each nested `afterAll` drains before
final prefixed-organization deletion; and the outer `afterAll` calls
`ctx.cleanup()`, which closes the app, drains application-owned audit work, and
then closes the DB connection.

These retained drain calls are lifecycle hygiene for the shared application
builder; they are not the correctness boundary for atomic attempt audits, which
are awaited and transactional. Automatic submit/disruption and answer saves
are domain-history exclusions and therefore do not use this drain as a hidden
durability boundary.

All API organization-level destructive cleanup now goes through
`TestContext.cleanupOrganizationData(orgId)`, which is a
`withQuiescentReset` that proves fixture quiescence before entering
`cleanupOrganizationTestData`. Best-effort audit work is tracked by the
fixture lifecycle and must settle (or be drained explicitly) before the proof
is issued; a real sleep or an untracked `afterAll` drain is not the barrier.
Representative migrated suites include `audit.test.ts`, `candidate.test.ts`,
`candidateField.test.ts`, `admin-misconduct.test.ts`,
`listPagination.contract.test.ts`, and the attempt/incident/recovery suites.
Outside the fixture helper itself and the intentional old-unguarded-path
witness in `fixtureLifecycle.integration.test.ts`, direct
`cleanupOrganizationTestData` imports remain only in DB-level tests that own
their connection outside the API fixture.

| Suite family | Before-test destructive cleanup | Final destructive cleanup |
|---|---|---|
| `attempts/*` (retained suites) | `ctx.cleanupOrganizationData(orgId)` (quiescence proof) | nested `afterAll`: `ctx.cleanupOrganizationData(orgId)`; outer `ctx.cleanup()` |
| audit/candidate/incident/recovery routes | `ctx.cleanupOrganizationData(orgId)` (quiescence proof) | `ctx.cleanupOrganizationData(orgId)` then `ctx.cleanup()` |
| `listPagination.contract.test.ts` | `withQuiescentReset` around its own org data cleanup | `withQuiescentReset` then `ctx.cleanup()` |

### 3.6 Fixture lifecycle, resource ownership, and prepared-schema contract

`apps/api/src/testing/fixtureLifecycle.ts` is the single lifecycle authority
for `buildTestApp` fixtures (`TestContext`). The state machine is:

```text
Initializing -> Active --(external/derived work drains)--> Quiescing
Quiescing --(pending == 0)--> Quiescent --(reset ok)--> Resetting -> Active (generation++)
Quiescing --(timeout/pending)--> Blocked --(work drains, retry)--> Quiescent
Quiescent/Blocked --(dispose ok)--> Disposing -> Disposed
Resetting --(operation fails)--> Failed (sticky reset failure)
Initializing --(error)--> release acquired resources -> Failed -> throw FixtureInitializationError
```

Mandatory invariants (TA-01..TA-08, INV-01..INV-12):

- **Admission and generation**: root work opens only in `Active`/`Initializing`;
  work derived inside admitted context may continue during `Quiescing`/`Blocked`
  for its own (current) generation. A stale-generation continuation is rejected
  with `FixtureAdmissionClosedError` before touching the DB.
- **Registered async work**: fixture HTTP requests open an `http` token in
  `onRequest` and release it in `onResponse`/`onRequestAbort`; the handler runs
  in the token's AsyncLocalStorage context. Tracked SQL wraps tagged templates,
  `unsafe`, and `transaction` (one token spans callback + COMMIT/ROLLBACK);
  `fastify.auditWrites.schedule` registers an `audit-write` derived token;
  production loops register abandoned ticks via `markLoopWorkAbandoned` until
  `markLoopWorkSettled`. These are the current evidence sources; arbitrary
  unawaited promises, raw third-party timers, and direct DB drivers outside the
  wrapped fixture connection are NOT discoverable and must not be used as
  execution paths in fixture tests.
- **Quiescence before destruction**: `withQuiescentReset` and
  `cleanupOrganizationData` require a branded `QuiescenceProof` for the current
  generation. A wait timeout yields `FixtureQuiescenceBlockedError` and never
  grants a proof; admission stays closed while blocked. No `if (!knownFailure)
  cleanup()` default-allow path exists: release authorization is positive.
- **Prepared schema**: `prepareSharedTestSchema` returns an explicit
  `PreparedTestSchema` (`kind: "prepared-test-schema"`, topology, databaseUrl,
  schemaName, seedResult, monotonic preparation facts, shared strict dispose).
  Only that handle lets `buildTestApp` skip migrate/seed. A plain
  `schemaName` never proves preparation and runs migrate+seed on every build;
  a caller-owned schema is never dropped by the fixture. Preparation is
  idempotent/shared; counters in `fixtureInstrumentation.ts` record
  create/migrate/seed/reset/drop calls for assertions and stress metrics.
  In worker-database mode the first `buildTestApp` of each test file performs
  the one business-data reset; later builds in the same file preserve data.
- **Exception safety and failure visibility**: acquired resources are
  registered immediately after acquisition with dependency edges; release runs
  in reverse registration/dependency order. Independent resources continue
  release after a failure; dependents whose prerequisite failed are retained
  (never dropped unsafely). Initialization failures throw
  `FixtureInitializationError` with primary cause, release records and cleanup
  outcome; cleanup failures stay sticky, observable, and share one result across
  concurrent/repeated callers (never converted to success, never retried after
  terminal failure, never mask the primary business error). The only strict
  schema-drop implementation is `cleanupStrict` in `testIsolation.ts`.
- **Lock and budget ownership**: schema/worker lifecycle DDL uses the single
  `withTestInfraLifecycleLock` coordination domain; lock wait/hold/provisioning
  are measured monotonically (never sleep-derived). No lifecycle callback holds
  the lifecycle lock while waiting on a lock it already owns; heavy provisioning
  belongs in suite hooks with explicit budgets while ordinary test bodies keep
  the normal business budget. Keep the mutual-exclusion contract; do not remove
  or split lock protection without behavioral evidence.


---

## 4. E2E Contract

### 4.0 E2E retention principle

The retention bar is reversed: KEEP requires proof. An E2E earns its
permanent browser/DB/fixture cost only when BOTH hold:

1. the failure mechanism cannot be faithfully proven at a lower layer
   (domain/engine/API+PostgreSQL/component) — real browser mechanics
   (contenteditable selection, shadow DOM, cross-tab Web Locks, real reload
   and network-failure timing), browser↔server composition (save/submit
   ordering, lost-response retry identity, cookie/session lifecycle), or
   true deployment/transport boundaries (production LAN HTTP); and
2. the failure is materially risky (data loss, wrong submission,
   authorization, recovery, session, deployment), not cosmetic staleness.

A browser-only assertion is not automatically worth E2E. Per-role route and
visibility matrices, CRUD driven through buttons, and axe/aria attribute
scans are kept only when the browser composition itself is the unowned
mechanism. Trivial visual geometry (bounding-box px contracts, exact
widths/gaps, breakpoint layout) has zero permanent E2E; narrow-viewport
coverage is one operability journey (editor usable, navigation and submit
reachable), never pixel layout. Every surviving E2E must name the material
invariant it owns and the browser/system mechanism that requires the
browser.

### 4.1 Local E2E (`scripts/e2e/run.sh`)

One canonical host-native runner backs `pnpm e2e`. The application runs on
the host (API dev server + Playwright); Compose owns only the PostgreSQL/Redis
dependencies (`docker-compose.dev.yml`).

| Aspect | Local E2E (`scripts/e2e/run.sh`) |
|--------|----------------------------------|
| **Execution** | Native on host (no app container) |
| **Database** | `exam_e2e` (serial) or per-shard `exam_e2e_w{N}` |
| **APP_MODE** | `e2e` (exported by the runner; the managed profile never imports the developer `.env`) |
| **TEST_DATABASE_URL** | Explicit per-DB URL (`…/exam_e2e[_w{N}]`); `DATABASE_URL`/`TEST_DB_URL` unset |
| **Compose topology** | Runner-owned: `COMPOSE_DISABLE_ENV_FILE=1` prevents Compose from reading root `.env`; `DB_HOST_PORT`/`REDIS_HOST_PORT`/`TZ`/`APP_TIMEZONE` are frozen once from shell input (or managed defaults) and exported. Developer root `.env` has ZERO authority over managed E2E Compose interpolation. |
| **Topology overrides** | Shell env vars only: `DB_HOST_PORT=25432 bash scripts/e2e/run.sh` |
| **Deployment product preset** | `PRODUCT_PRESET` (shell input, default `standard`; ADR-022 Phase 3) — passed through to every shard API server, and read by the Playwright config to ALLOCATE the suite between presets: `standard` runs every spec except `minimal-*.spec.ts`; `minimal` runs ONLY `minimal-*.spec.ts` (they assert `product.presentation === "minimal"`). Minimal-deployment specs therefore run via `PRODUCT_PRESET=minimal bash scripts/e2e/run.sh` (file keys optional — the config selects the family); naming an out-of-preset spec fails loud at discovery instead of running it against the wrong deployment. The runner is the E2E env authority; the composition-root startup preflight validates the value at boot |
| **Sharding** | Supported (`E2E_WORKERS`, default 2) |
| **Blob reports** | Merged locally after run |
| **Cleanup** | Stops shard servers → bounded wait → drops worker DBs → temp logs |
| **Cleanup ordering** | Strict: stop servers BEFORE `DROP DATABASE` (issue #256-A). DROP is loud (no `\|\| true`); failure surfaces DB name + PG error and escalates exit to sentinel 70 if tests passed |
| **DB retention** | `E2E_KEEP_WORKER_DB_ON_FAILURE=1` retains `exam_e2e_w*` only on Playwright failure (success always cleans) |

CI E2E (§6) uses a GitHub Actions Playwright job container plus a PostgreSQL
service container — the same product contracts as the local runner, without a
second repository-owned application topology.

### 4.1.1 Admission pilot lane (host + CI)

The admission pilot lane is the ONE lane that runs the capability-gated
browser journeys (`admission.roster`, single-device answering,
`admission.provisional`, and `admission.federated`) against a deployment that
actually enabled those product capabilities. Its capability prerequisite is
the full four-item append list (plus the federated audience, ADR-031 D3.1):

```text
PRODUCT_CAPABILITIES_APPEND=admission.roster,attempt.single_device,admission.provisional,admission.federated
E2E_FEDERATION_AUDIENCE=exam-e2e-pilot
E2E_PILOT_LANE=1
```

- **Host runner.** `scripts/e2e/run.sh` refuses to start when the lane is
  selected but the append list omits any of the four capabilities, when
  `E2E_FEDERATION_AUDIENCE` is missing (it maps to the API process's
  `FEDERATION_AUDIENCE` and feeds the test-side grant signer), or when no
  spec is named (fail fast, before any DB/server side effect). After startup
  it verifies the server's `/api/system/public-config` projection enables all
  four before Playwright; a missing capability fails with the server log
  instead of skipping green. The named list is
  `roster-account-dual-journey roster-device-takeover roster-redemption
  provisional-admission federated-launch`.
- **CI.** `.github/workflows/ci.yml`'s `e2e-pilot` job boots with the same
  four-item append list and `FEDERATION_AUDIENCE`, runs the capability-probe
  unit tests
  (`pnpm --filter @exam/e2e test`), re-verifies all four capabilities from
  public-config, then runs the same named specs. The job's timeout is 20
  minutes (recent CI runs of the pilot lane finish in 2–3 minutes); if the
  combined measured duration keeps approaching 15 minutes (the job's timeout
  is 20 minutes), provisional admission moves to its own `e2e-provisional`
  job rather than stretching the shared lane.
- **Skip semantics.** The default Standard lane (no append) discovers the
  pilot specs and may skip them ONLY after a fail-closed public-config probe
  proves the capability is off (the provisional spec uses
  `provisionalPilotEnabled`, the federated-launch spec uses
  `federatedPilotEnabled`; a probe failure or contract violation throws).
  The pilot lane runs with the skip-guard reporter, so any skip fails the
  lane: skipped != covered.

### 4.2 CI E2E Shard Rules

| Aspect | Rule |
|--------|------|
| **Shard count** | 2 (defined in `matrix.shardTotal: [2]`) |
| **Shard index** | `${{ matrix.shardIndex }}` (1-based) |
| **Database per shard** | Single shared `exam_e2e` (CI doesn't create per-shard DBs) |
| **Playwright workers** | `E2E_WORKERS_PER_SHARD` (default 1) |
| **fail-fast** | `true` (the sibling shards are cancelled after a shard failure) |
| **Test command** | `pnpm --filter @exam/e2e exec playwright test --shard={index}/{total}` |
| **Failure diagnostics** | Each failing shard writes a step summary (server log tail + Playwright error contexts). No artifact is uploaded — CI is zero-artifact (§1.2). |

### 4.2.1 CI Minimal-preset lane (`e2e-minimal`)

The browser suite is allocated between the two shipped presets: the standard
shards above never discover `minimal-*.spec.ts`, and a dedicated
`E2E (minimal preset)` job runs ONLY the `minimal-*` family (no matrix —
the family is small and file-serial). The lane is TWO-PHASE, reproducing the
static-preset switch story against one database: the server first boots
Standard and a seeding spec authors the legacy Rich material through the
real authoring API (`legacy-rich-material.spec.ts`, fixed LEGACY-RICH-678
markers), then the server restarts with `PRODUCT_PRESET=minimal` and the
minimal specs run — including `minimal-rich-downgrade.spec.ts`, which drives
the legacy Rich→Plain conversions in the browser and re-checks the published
paper's frozen Rich snapshot. Both server-start steps fail loud when
`/api/system/public-config` does not report the booted preset, so a silent
fallback can never reach the specs. Local equivalent of the pair:

```bash
E2E_WORKERS=1 bash scripts/e2e/run.sh legacy-rich-material        # Standard, reseed
PRODUCT_PRESET=minimal E2E_WORKERS=1 \
  bash scripts/e2e/run.sh --no-reseed                             # Minimal, reuse
```

### 4.3 CI E2E Build/Input Contract

The GitHub-hosted E2E shards run the E2E stack against the REAL production
entrypoint (`node dist/server.js` serving the built SPA), and plain-Node
tooling (tsx migrate/seed, Playwright specs importing `@exam/contracts`)
resolves `@exam/*` through the production `default` exports branch. Each shard
therefore builds the whole workspace itself — restore the `.turbo` cache, then
`pnpm build` (§1.2) — instead of downloading a cross-job artifact.

The shard still performs its real mutable/runtime work independently:

1. install workspace dependencies;
2. restore the `.turbo` cache and run `pnpm build` in-job;
3. verify that the manifest-versioned Playwright image contains Chromium (no install);
4. migrate and seed its PostgreSQL service;
5. start the API server;
6. execute its Playwright shard.

Build outputs are deterministic build products (`dist/**`) of the checked-out
SHA. They never include database state, test results, coverage output,
secrets, or runtime-generated files.

### 4.4 run.sh Cleanup Contract (issue #256-A)

The local runner owns a strict teardown lifecycle. All cleanup logic lives
in `scripts/e2e/run.sh` — the single E2E entrypoint (no separate runner
library or runner tests).

**Lifecycle (after Playwright shards finish):**

```
freeze worst Playwright exit code → FROZEN_EXIT
→ run_cleanup (EXIT/INT/TERM trap, idempotent):
    1. stop shard API process groups (TERM → bounded wait → KILL)
    2. drop worker DBs (loud, after servers released connections)
    3. diagnostics on failure (shard port/db/log)
    4. temp-log cleanup (success path only)
    5. dev compose down (only if this script started it)
→ compute_final_exit picks the priority-matrix exit code
```

**Why this order:** PostgreSQL refuses `DROP DATABASE` while connections are
open. The historical script dropped before stopping servers and swallowed the
error with `>/dev/null 2>&1 || true`, so `exam_e2e_w*` leaked permanently
(issue #256). Stopping servers first + `DROP DATABASE ... WITH (FORCE)`
(PG 13+; this repo runs 18.4) makes the drop reliable; a loud, unswallowed
failure surfaces it instead of hiding it.

**Exit-code priority matrix:**

| Playwright | Cleanup | Final exit |
|------------|---------|---------------------|
| PASS (0)   | PASS    | 0 |
| FAIL (!=0) | PASS    | Playwright code |
| PASS (0)   | FAIL    | 70 (cleanup sentinel) |
| FAIL (!=0) | FAIL    | Playwright code (cleanup error printed) |

Cleanup never masks a test failure and never turns a failing cleanup into 0.

**DB-name prefix guard:** only `exam_e2e` and `exam_e2e_w<N>` are dropped.
`exam`, `postgres`, `exam_test`, production names, and injection attempts are
rejected by `is_safe_worker_db_name`.

---

## 5. Local Test Matrix

### 5.1 Unit Tests

```bash
# All packages
pnpm test

# Single package
pnpm --filter @exam/auth test
pnpm --filter @exam/domain test
```

- **DB required**: No (except `@exam/db`).
- **Env**: `@exam/auth` and `@exam/db` force `APP_MODE=test` / `NODE_ENV=test`
  via `TEST_RUNTIME_ENV`; the pure packages set no `test.env` (Vitest's
  default `NODE_ENV=test` applies when the variable is unset, and they read
  no `APP_MODE`).
- **Source-fresh test execution (#794)**: workspace packages resolve to
  `src/` in every Vitest project via the shared resolution plugin
  (`config/workspace-resolution.mjs`), so a direct `pnpm --filter <pkg> test`
  after editing any `packages/*/src` file executes the edit immediately — no
  manual rebuild, no per-package aliases. Root, deep subpath, transitive, and
  globalSetup (main-process) contexts are all covered and pinned by permanent
  oracles (`src/workspaceSourceResolution.test.ts` in each project + the api
  globalSetup canary). Production resolution is untouched: plain Node, `tsc`
  builds, the web production bundle and Playwright read `dist/` through the
  packages' `exports` (`default`/`types` conditions), and
  `scripts/check-production-resolution.mjs` re-proves that polarity after
  every `pnpm build`. The full contract — exports shape, subpath design, the
  plugin, and the retired #689 alias/inline mechanisms — lives in
  [`docs/architecture/workspace-module-resolution.md`](../architecture/workspace-module-resolution.md).
  Resolution fails closed: a governed `@exam/*` specifier whose source
  is missing is a classified error (`MISSING_SOURCE`), never a silent
  fallback to dist — the same contract pins `NOT_EXPORTED`,
  `UNKNOWN_WORKSPACE_PACKAGE` and `BAD_SPECIFIER_SHAPE` rejections in
  every project's oracle.
  Direct typecheck is source-fresh the same way in every project
  (`tsconfig.typecheck.json` uses `customConditions`), so type evidence
  matches the code tests execute.

### 5.2 API Integration Tests

```bash
# Local serial lane (default; per-file schema isolation)
pnpm --filter @exam/api test

# Full verification lane (worker-database isolation; canonical API evidence)
TEST_DB_ISOLATION=worker-database API_TEST_MAX_WORKERS=4 pnpm --filter @exam/api test
```

- **DB required**: Yes (`exam_test` on `DB_HOST_PORT`, default 5432).
- **Env**: `TEST_DATABASE_URL` must point to `exam_test`.

**Lane contract — process-isolated suites.** The real-child-process suites
spawn the production server entry as OS child processes through the ONE
harness (`src/testing/restartProcessHarness.ts`, #1119 T1) and come in two
database-binding shapes:

- **Worker-database suites** — `src/runtime/processRestartDeadline.process.test.ts`,
  `src/routes/admissions.durability.process.test.ts`, and
  `src/testing/restartProcessHarness.ownership.process.test.ts` (the spawn
  harness's own ownership regression). Their children resolve the database
  from a bare `TEST_DATABASE_URL` that cannot inherit the parent process's
  per-file schema binding (`search_path` is connection-local), so they require
  worker-database isolation, where the physical per-worker database is the
  isolation authority (§2.8):
  - **Local serial lane (file-schema)**: the suites **skip before any setup**
    (`isWorkerDatabaseMode() ? describe : describe.skip` — collection-time
    skip); all other API integration tests run normally.
  - **Worker-database lane**: the suites **run and must pass**. This lane owns
    their evidence and is exercised by `pnpm verify` and CI `api-tests`
    (§1.4). It is the only supported way to execute them locally, e.g.
    `TEST_DB_ISOLATION=worker-database API_TEST_MAX_WORKERS=1 pnpm --filter @exam/api exec vitest run <files>`.

- **Schema-URL suites** — `src/server.shutdown.test.ts` and
  `src/server.requestId.test.ts`. Their children receive the isolated schema
  binding inside the connection URL (`addSearchPathToUrl`), so the binding
  travels with the child's own connections and the suites run in BOTH lanes
  (the serial file-schema lane included). `src/server.requestId.test.ts` also
  owns the boot-failure schema-leak regression (#1116 P2-01): every boot
  failure path releases the caller-owned schema, and the schema is dropped
  only after the harness confirmed the child's exit.

**Harness lifecycle contract (#1119 T1).** The harness is the single owner
of the child process lifecycle; the caller owns the isolated schema:

- **Port ownership**: no probe-then-release port candidates exist. An
  ephemeral boot sends `TEST_API_BIND_PORT=0` — the child itself asks the
  kernel for the bind (`listen(0)`) and reports the actual address in its own
  listen record; an explicit boot binds exactly the requested port (restart
  parity) and fails loudly on `EADDRINUSE` (#724). The `TEST_API_BIND_PORT=0`
  sentinel is legal only on its managed-test leaf — `APP_PORT`/`DEV_API_PORT`
  still reject `0` (#566).
- **Process facts (TA-06, INV-02)**: a spawn failure (no OS process; no
  exit will ever arrive), a runtime operation error on a live process
  (diagnostic only — never an exit fact), and the child's own `exit` event
  (the ONLY exit proof) are distinct facts. A process that was never created
  fails startup fast; a live-child error never settles the exit promise.
- **Owned readiness with a commit gate (TA-05, INV-01)**: startup is proven
  by the spawned child itself (its private stdout listen record naming the
  bound port, then `/api/health` answering on THAT port). Every readiness
  result passes a commit gate before it may become Ready: the exit fact is
  re-read (an observed exit permanently invalidates the startup attempt — a
  healthy answer that arrives after the child died is refused) and the
  monotonic startup budget is re-checked (an answer after the budget elapsed
  is stale). An in-flight health probe races the exit event AND the startup
  deadline: whichever wins aborts the probe (a never-settling probe is
  actively cancelled at the budget; it cannot block startup forever). The
  per-request 2s probe timeout still applies on top of any caller signal. A
  healthy foreign server never satisfies readiness; a child exit before
  readiness fails startup loudly with the child's own exit attribution.
- **Stop causality (TA-06/INV-03)**: `stopGracefully` (SIGTERM → await the
  child's exit event → bounded SIGKILL escalation → confirmed exit; the
  state machine is `runStopSequence`, exported for deterministic contract
  tests) and `killHard` (SIGKILL → exit event → pid gone → port refuses
  connections) never treat `kill()` returning as exit proof. Timeout,
  cancellation and termination are distinct verdicts. Stop is idempotent
  and ownership-aware: concurrent calls share one stop attempt; a call on
  an already-exited server (or after a confirmed stop) returns the existing
  outcome without sending any signal; an unconfirmed stop shares its
  rejection without further signals.
- **Positive release proof (INV-05, F3)**: dependent-resource release is
  authorized ONLY by a `ReleaseProof` about THIS child — `exit-confirmed`
  or `never-created`. Missing proof, an unknown Error, or a plain
  `HarnessError` is DEFAULT DENY: the caller keeps the test schema and
  surfaces the failure. Consumers branch on `releaseProofFor(err)` /
  `isReleaseAuthorized(err)` (positive check), never on PID probes or the
  absence of a failure flag.
- **Strict release (INV-06, F6)**: lifecycle owners call
  `getIsolatedTestDb(...).cleanupStrict()` — a failed DROP throws (never a
  silent pass). Dispose is shared and idempotent: concurrent, repeated,
  strict or lenient callers observe the SAME single execution outcome
  (including a failure; both close-end and DROP are attempted and their
  errors combined). `getIsolatedTestDb.cleanup()` keeps the historical
  lenient warn contract for generic fixtures.
- **Guarded `test_*` sweep (TA-07, INV-04)**: `scripts/db/drop-test-schemas.sh`
  is a thin projection of `packages/db/src/testDbCleanup.ts`. The single
  cleanup authority composes, in the runner's lock order: canonical target
  resolution + name-safety, connected-identity guard (`exam_test` /
  `exam_test_w*`), the RUN LEASE (`acquireTestInfraRunLease` — the same key
  the API vitest globalSetup holds, so a live run refuses the sweep even with
  no target connection and a sweep holding the lease excludes new runs
  fast), one lifecycle-lock critical section covering the active-backend
  guard and every DROP (no check→drop window, no interleaving with runners'
  schema DDL), and bounded statement timeouts (`statement_timeout`). Exit
  codes: 0 success, 2 refusal (nothing changed), 1 failure (fail closed).
  Sweep tests create UNIQUE database identities per run (never a fixed name)
  and never take over or drop an existing non-owned database; cleanup only
  touches databases the run itself created.

### 5.3 Web Tests

```bash
pnpm --filter @exam/web test
```

- **DB required**: No (pure jsdom).
- **Env**: none forced by the config — Vitest defaults `NODE_ENV` to `test`
  when unset; the suite reads no `APP_MODE`.

### 5.4 E2E Tests

```bash
# Default (2 shards, parallel)
bash scripts/e2e/run.sh

# Single shard
E2E_WORKERS=1 bash scripts/e2e/run.sh

# Custom shard count
E2E_WORKERS=4 bash scripts/e2e/run.sh
```

- **DB required**: Yes (`exam_e2e` on `DB_HOST_PORT`, default 5432).
- **Env**: `APP_MODE=e2e` with an explicit `TEST_DATABASE_URL` (the serial
  `exam_e2e` or per-shard `exam_e2e_w{N}` URL). The runner exports
  `TEST_DATABASE_URL` itself and unsets `DATABASE_URL` / `TEST_DB_URL`, so the
  resolver can only take the explicit test-URL branch (§2.2, §4.1).
- **Topology ownership** (issue #571): The managed WSL runner owns all Compose
  topology. `COMPOSE_DISABLE_ENV_FILE=1` prevents Docker Compose from reading
  the developer root `.env`; `DB_HOST_PORT`, `REDIS_HOST_PORT`, `TZ`, and
  `APP_TIMEZONE` are frozen once from shell input (or managed defaults) and
  exported so every consumer — URL derivation, Compose interpolation, cleanup —
  sees the same values. The developer root `.env` has zero authority over
  managed E2E Compose interpolation.

  Normal development (`docker compose -f docker-compose.dev.yml ...` without
  the runner) is unchanged — it still reads root `.env` as before.

  To override ports intentionally for managed E2E:

  ```bash
  DB_HOST_PORT=25432 \
  REDIS_HOST_PORT=26379 \
  bash scripts/e2e/run.sh
  ```

  Do **not** edit the root `.env` to configure managed E2E — it is ignored by
  the runner's Compose invocations.

---

## 6. CI E2E 测试矩阵

### Services

| Service | Image | Port | DB |
|---------|-------|------|----|
| `postgres` | `postgres:18.4-bookworm` | `5432:5432` | `exam_e2e` |

### Lanes

| Lane | Preset | Spec selection |
|------|--------|----------------|
| `E2E (shard i/2)` ×2 | `standard` (default) | every spec except `minimal-*.spec.ts` (config `testIgnore`) |
| `E2E (minimal preset)` | `PRODUCT_PRESET=minimal` | only `minimal-*.spec.ts` (config `testMatch`); server start asserts the Minimal public-config projection |

### Shard Configuration

| Parameter | Value |
|-----------|-------|
| `matrix.shardIndex` | `[1, 2]` (standard lanes only; the minimal lane is unsharded) |
| `matrix.shardTotal` | `[2]` |
| `fail-fast` | `true` |
| `build input` | job-local: `.turbo` cache restore + `pnpm build` (§1.2); no cross-job artifact |
| `browser runtime` | Official prebuilt Noble image, common reference from `scripts/ci/playwright-runtime.mjs` via `verify-build.outputs.playwright_image`; verify executable with the same script; no browser/OS dependency download step |

### Failure Diagnostics Contract (zero-artifact)

| Step | Detail |
|------|--------|
| **When** | failure only |
| **Channel** | GitHub step summary (text only; no artifact upload — CI is zero-artifact, §1.2) |
| **Contents** | server log tail, Playwright error contexts (which carry failing test names and assertion errors) |
| **Lost capability** | binary failure screenshots, traces, and videos are NOT retained by CI; reproduce locally via `pnpm e2e` (`scripts/e2e/run.sh`, runbook §11), which keeps the same evidence on disk |

---

## 7. Verification Checklist

After any change to test configuration, CI workflow, or vitest config, verify:

- [ ] `pnpm verify:static` passes (format, lint, typecheck)
- [ ] `pnpm --filter @exam/auth coverage` passes
- [ ] `pnpm --filter "./packages/*" coverage` passes
- [ ] `pnpm --filter @exam/web coverage` passes
- [ ] `pnpm --filter "@exam/api" coverage` passes (with `TEST_DB_ISOLATION=worker-database API_TEST_MAX_WORKERS=4`)
- [ ] `pnpm verify` passes (full pipeline)
- [ ] All CI E2E shards build in-job (`.turbo` cache + `pnpm build`) and execute their real Playwright tests
- [ ] No `as any` casts in test files
- [ ] All time-dependent tests use fake timers
- [ ] No `TEST_DATABASE_URL` fallback to `DATABASE_URL` in test configs
