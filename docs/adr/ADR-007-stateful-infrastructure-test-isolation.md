# ADR-007 — Stateful Infrastructure Test Isolation

## Status

ACCEPTED (infrastructure implemented; Phase 7 deferred).

Phase 2–4 are implemented and enforced. The core isolation contract
(per-worker DB, scope resolver, background default-off) is in active use, and
the per-file / per-slot lifecycle contract below is the current authority.

> **Superseded: CI gate / shard shape.** The Phase 6 sections below (`CI
> strategy`, `Phase 6 Plan`, `Phase 6G`) record a planned `api-fast` shard
> matrix that was never adopted. CI wiring today — one `api-tests` job on
> worker-database isolation — is owned by `.github/workflows/ci.yml` and the
> root `package.json`; never treat the job/script names in those sections as
> runnable commands. Phase 7 (Redis/Queue prefix) remains deferred until
> triggered.

This ADR is a **long-term architecture constraint** that governs how every
stateful test resource (PostgreSQL, Redis, Queue, background worker) is
allocated, isolated, and cleaned up. Implementation phases are sequenced in
`docs/archive/dev/test-ci-parallelism-plan.md`.

## Context

The exam platform runs its API / DB / integration tests against a **real
PostgreSQL** instance. Real PostgreSQL is non-negotiable for correctness,
because a set of behaviors can only be exercised on the real engine:

- multi-statement transactions and `ROLLBACK` semantics
- row-level locks and `SELECT ... FOR UPDATE`
- constraints (FK, unique, check) enforced by the engine
- Drizzle migration mechanics (including schema-scoped migration tracking)
- tenant isolation (`organizationId` data boundary)
- audit persistence under the answer save protocol
- the deadline / disrupted scanner against real `exam_attempts` rows
- concurrent start / save / submit flows

Tests today are slow, and the slowness is structural rather than incidental.
The contributing factors, as evidenced in `apps/api/vitest.config.ts`,
`docs/standards/test-flakes.md`, and `docs/archive/known-test-isolation-issues.md`:

- `apps/api/vitest.config.ts` sets `fileParallelism: false`. Vitest's
  `resolveConfig` then forces `maxWorkers = 1`, so all ~45 API test files run
  strictly serial. The CI flag cannot bypass this.
- Each test file currently provisions its own PostgreSQL schema via
  `packages/db/src/testIsolation.ts` (`setupIsolatedTestDb()` /
  `buildTestApp({ schemaName })`): `CREATE SCHEMA` → migration → seed at
  start, `DROP SCHEMA ... CASCADE` at end.
- The historical reason serial execution was retained is captured in
  `docs/standards/test-flakes.md` as `BUG-FLAKE-001`. This ADR treats that record
  strictly as **historical background and motivation**. This ADR does **not**
  claim the flake is fixed, and does not authorize removing any current
  mitigation.
- Serial execution plus per-file schema create/migrate/drop roughly doubles
  the `apps/api` test and coverage time versus a parallel baseline. The
  parallel baseline itself is not currently safe at default worker counts, as
  documented in `BUG-FLAKE-001` PR86 diagnostic matrix.

Beyond PostgreSQL, the platform is on a trajectory toward more stateful
infrastructure (see ADR-001 Redis, ADR-003 Job Queue — deferred at the time
of writing; ADR-001 later adopted shared rate limiting, see its Status):

- Redis presence
- Redis rate limiting
- queue / BullMQ
- outbox processor
- deadline scanner as a queue-backed job
- async audit writer
- background workers

If isolation rules are designed only for PostgreSQL, the same class of flake
(implicit cross-worker shared state) will simply reappear on Redis and Queue
once they arrive. This ADR therefore defines a **single isolation contract**
that covers PostgreSQL, Redis, Queue, and background workers together.

## Non-Goals

- No claim that `BUG-FLAKE-001` (or any entry in `test-flakes.md`) is fixed.
  Existing mitigations (`fileParallelism: false` default, explicit timeout
  budgets on long scanner/contention cases, per-file / per-slot isolation)
  remain in force until a follow-up PR removes them with its own evidence.
- No replacement of real PostgreSQL with SQLite, `pg-mem`, or any in-process
  fake. Real PostgreSQL stays the only engine for correctness-critical tests.
- No test-only migrations and no business-schema changes made for test speed.
- No change to the product's LAN / on-premise / offline posture. This is about
  the test harness only.

## Does this change the production database schema?

No.

This ADR only changes test infrastructure topology and lifecycle. It does not
change production tables, columns, indexes, constraints, enums, foreign keys,
or migration semantics. Per-worker databases, Redis prefixes, and queue
prefixes exist solely in the test harness; none of them are referenced by
production code paths.

## Implementation Status

State taxonomy used in this table:

- **ACCEPTED_AND_ENFORCED** — decision accepted and implementation enforced in
  local dev and CI (e.g., scope resolver, worker DB isolation, background
  default-off).
- **LOCAL_ONLY_EVIDENCE** — implementation works locally and has local stress
  evidence, but has not been validated in live CI or at coverage scale.
- **CONFIG_PREPARED** — CI/workflow configuration is in place but has not yet
  been exercised by a real CI run.
- **LIVE_CI_UNVALIDATED** — CI configuration exists; live validation is pending.
- **DEFERRED** — explicitly postponed until a documented trigger fires.

| Phase                            | Status                    | Evidence / Notes                                    |
| -------------------------------- | ------------------------- | --------------------------------------------------- |
| Phase 2A — scope resolver        | ACCEPTED_AND_ENFORCED     | resolver + scope naming landed                      |
| Phase 3A — worker DB prototype   | ACCEPTED_AND_ENFORCED     | db helper tested                                    |
| Phase 3B — API worker DB opt-in  | ACCEPTED_AND_ENFORCED     | API suite can run serial in worker DB mode           |
| Phase 4 — background default-off | ACCEPTED_AND_ENFORCED     | buildTestApp does not auto-start scanner timers     |
| Phase 5A — local maxWorkers=2    | LOCAL_ONLY_EVIDENCE       | 5/5 local stress pass; not CI-ready, not coverage/global proof |
| Phase 5B — local maxWorkers=4    | LOCAL_ONLY_EVIDENCE       | 5/5 local stress pass; local recommended mode; not CI-ready, not coverage/global proof |
| Phase 6 — CI shard               | CONFIG_PREPARED           | 2 shards × 1 worker in ci.yml; live CI validation pending |
| Phase 6D — physical DB lifecycle contention | LOCAL_ONLY_EVIDENCE | advisory lock + unique DB names + robust drop implemented; no live-CI claim |
| Phase 6E — CI verify gate dedup | ACCEPTED_AND_ENFORCED     | Coverage as the single test entry, so the same suite is not run twice |
| Phase 6F — CI job DAG optimization | SUPERSEDED       | The DAG this row describes (`static` / `verify` / `api-fast` / `e2e`) was later replaced; current wiring lives in `.github/workflows/ci.yml` |
| Phase 6G — Live CI validation    | SUPERSEDED                  | The gate validation this row deferred belongs to the CI DAG above; read current status from `.github/workflows/ci.yml` and real CI runs |
| Phase 7 — Redis / Queue prefix   | DEFERRED                  | Only when Redis / Queue adoption is triggered       |

## Current Recommended Modes

### Local recommended

```bash
TEST_DB_ISOLATION=worker-database API_TEST_MAX_WORKERS=4 pnpm --filter @exam/api test
```

Only for local API suite. Based on Phase 5B 5/5 stress evidence. Does not
imply CI should use 4 workers.

### Local conservative

```bash
TEST_DB_ISOLATION=worker-database API_TEST_MAX_WORKERS=2 pnpm --filter @exam/api test
```

Use if local machine has fewer cores or IO contention.

### Legacy fallback

```bash
TEST_DB_ISOLATION=file-schema pnpm --filter @exam/api test
```

Remains available. Still uses existing BUG-FLAKE-001 mitigation path. Slower
but useful for rollback / debugging.

### Worker DB serial

```bash
TEST_DB_ISOLATION=worker-database TEST_WORKER_ID=1 pnpm --filter @exam/api test
```

Only for serial debugging. Never use `TEST_WORKER_ID=1` in parallel / shard
mode.

## Critical Warning: Do Not Set TEST_WORKER_ID in Parallel or Shard Mode

In serial worker-database debugging, `TEST_WORKER_ID=1` is allowed.

In parallel mode, `TEST_WORKER_ID` must not be set.

`resolveWorkerId()` prioritizes `TEST_WORKER_ID` over `VITEST_WORKER_ID`.
If `TEST_WORKER_ID=1` is set during parallel Vitest execution, all workers
will use the same database, such as `exam_test_w1` or `exam_test_s1_w1`.
That breaks worker isolation.

Correct:

```bash
TEST_DB_ISOLATION=worker-database API_TEST_MAX_WORKERS=4 pnpm --filter @exam/api test
```

Wrong:

```bash
TEST_DB_ISOLATION=worker-database TEST_WORKER_ID=1 API_TEST_MAX_WORKERS=4 pnpm --filter @exam/api test
```

CI shard — same rule:

Correct:

```bash
TEST_INFRA_SCOPE=ci TEST_SHARD_INDEX=1 TEST_DB_ISOLATION=worker-database API_TEST_MAX_WORKERS=1 pnpm --filter @exam/api exec vitest run --shard=1/2
```

Wrong:

```bash
TEST_INFRA_SCOPE=ci TEST_SHARD_INDEX=1 TEST_DB_ISOLATION=worker-database TEST_WORKER_ID=1 API_TEST_MAX_WORKERS=1 pnpm --filter @exam/api exec vitest run --shard=1/2
```

## Decision

Adopt a **single test-scope model** in which every test scope owns its
PostgreSQL database, its Redis key prefix, and its Queue prefix, and in which
background workers are off by default unless a test explicitly opts in.

```
Every test scope must own its PostgreSQL database, Redis key namespace,
and Queue prefix.

Ordinary tests do not start background workers by default.

Background and queue worker tests must be explicit, dedicated, and serial
unless proven worker-safe.
```

The scope identifier binds all four resources together. No mutable namespace
may be shared across scopes. Different scopes MAY share the same physical
PostgreSQL / Redis service, but they MUST NOT share a PG database, a Redis key
prefix, a Queue prefix, or a background worker lifecycle.

### 1. Test scope

A test scope is a single string that uniquely identifies an isolated resource
set. Within a single test scope, app instances, connection pools, and handles
MAY use that scope's resources. Across scopes, no mutable namespace may cross
the boundary. In particular, ordinary API tests MUST NOT have multiple
distinct Vitest workers share a single ordinary test scope — each ordinary
worker gets its own scope id (`local_w{w}` / `s{shard}_w{w}`). Dedicated
scopes (`background`, `concurrency`, `e2e`) are single-namespace by design.

| Scope kind               | Scope id format | Used by                          |
| ------------------------ | --------------- | -------------------------------- |
| Local ordinary worker    | `local_w{w}`    | local `pnpm --filter @exam/api test` |
| CI shard worker          | `s{shard}_w{w}` | CI shard matrix (`TEST_SHARD_INDEX`) |
| Background dedicated     | `background`    | background-job test group         |
| Concurrency dedicated    | `concurrency`   | true concurrency test group       |
| E2E dedicated            | `e2e`           | Playwright / full browser tests   |

The same scope id MUST bind all of:

- PostgreSQL database
- Redis key prefix
- Queue prefix
- background worker lifecycle

### 2. PostgreSQL isolation

Local ordinary tests:

```
exam_test_w{worker}
```

CI ordinary tests:

```
exam_test_s{shard}_w{worker}
```

Rules:

- Ordinary API / integration tests use a **per-worker database**.
- Each worker database is **migrated once** per test run, not per file.
- State is reset between tests with `TRUNCATE ... RESTART IDENTITY CASCADE`,
  not by recreating the schema. The implementation PR MUST declare an explicit
  reset boundary (per-file or per-test) and that boundary MUST preserve test
  independence. This ADR does not mandate `beforeEach` truncation for every
  suite; the chosen boundary just has to keep tests from observing each other's
  state.
- No SQLite / `pg-mem` substitution for correctness-critical tests.
- No business-schema modification for test speed.
- No test-only migration in place of the real migration.

Background, concurrency, and E2E scopes use their own dedicated databases
(`exam_test_background`, `exam_test_concurrency`, `exam_test_e2e`).

> Note: the existing per-file schema mechanism in
> `packages/db/src/testIsolation.ts` is retained as the **legacy fallback**
> (`TEST_DB_ISOLATION=file-schema`). This ADR sets the long-term default to
> per-worker database; the fallback must remain until Phase 3 stress evidence
> justifies its removal in a separate PR.

### 3. Redis isolation

Local ordinary tests:

```
exam:test:local:w{worker}:
```

CI ordinary tests:

```
exam:test:s{shard}:w{worker}:
```

Rules:

- Redis is a **first-class stateful test resource**, treated with the same
  isolation discipline as PostgreSQL.
- Redis `SELECT DB` is **not** the long-term primary isolation mechanism. It
  is fragile under shared instances and not portable across environments.
- Preferred isolation is **CI shard-level Redis service/container** plus
  **worker-level key prefix**.
- Redis cleanup MUST be **prefix-scoped by default**.
- `FLUSHDB` / `FLUSHALL` is permitted **only** when the current Redis instance
  (or database) is fully dedicated to the current test scope. Otherwise only
  keys under the current prefix may be deleted.

### 4. Queue / BullMQ isolation

Queue prefix:

Local ordinary tests:

```
exam:test:local:w{worker}
```

CI ordinary tests:

```
exam:test:s{shard}:w{worker}
```

Rules:

- The Queue MUST reuse the same test scope as PostgreSQL and Redis.
- When using BullMQ, isolation MUST be via BullMQ's `prefix` option. The
  `Queue`, `Worker`, `QueueEvents`, and `FlowProducer` for a given scope MUST
  all use the same `prefix`.
- `ioredis` `keyPrefix` MUST NOT be used as the BullMQ isolation mechanism.
  BullMQ composes its own keys and the `keyPrefix` can corrupt key layout.
- Ordinary API tests MUST NOT start queue workers by default.
- Ordinary API tests MAY verify enqueue behavior, but they are **producer-only**
  by default.
- Queue worker / retry / delay / consumer tests MUST live in the background or
  concurrency test group, not in the ordinary API suite.
- `Queue`, `Worker`, `QueueEvents`, `FlowProducer`, Redis clients, and timers
  MUST be explicitly closed in teardown. Leaked workers are a test-defining bug,
  not a tolerated artifact.

### 5. Test taxonomy (summary; full version in `docs/archive/dev/test-suite-taxonomy.md`)

| Group          | Purpose                                     | Isolation                                  | Execution                  |
| -------------- | ------------------------------------------- | ------------------------------------------ | -------------------------- |
| ordinary API   | single-link route / flow / validation / auth / admin / candidate / grading correctness | PG worker database; Redis worker prefix; queue producer-only or disabled; background jobs off | local `maxWorkers=4`; CI shard `maxWorkers=1~2` |
| background-job | deadline scanner, heartbeat disrupted, audit polling, outbox processor, queue worker, async audit writer | dedicated PG database; dedicated Redis prefix/service; dedicated queue prefix; workers explicitly enabled | serial or low worker count |
| true concurrency | start attempt race, submit idempotency race, restore race, `FOR UPDATE` lock behavior, scanner idempotency, tenant isolation under concurrent requests | dedicated infrastructure; concurrency manufactured inside the test | runner usually serial |
| E2E            | Playwright, admin/candidate demo flow, refresh during exam, full browser flow | dedicated seeded PG; dedicated Redis/Queue namespace; workers explicit | PR smoke; main/nightly full |

## Considered options

### PostgreSQL isolation options

1. **Current: per-file schema + serial execution.** Eliminates cross-file state
   leak, but serial execution doubles `apps/api` test/coverage time and per-file
   `CREATE SCHEMA` + migrate + `DROP SCHEMA` is the bulk of per-file cost.
   Status quo baseline, not the long-term default.
2. **Per-file schema + `fileParallelism=true`.** Keeps schema isolation but
   parallelizes schema create/migrate/drop across files; this is the exact
   throughput bottleneck documented in `BUG-FLAKE-001` PR86 diagnostic matrix.
   Rejected as the long-term default.
3. **Per-worker schema.** Reduces file count × migrate cost to worker count ×
   migrate cost. Improvement, but still pays schema create/drop per run and
   keeps the `search_path` machinery.
4. **Per-worker database (chosen for local ordinary tests).** One
   `exam_test_w{w}` per worker, migrated once, truncated between tests. Best
   trade-off between isolation and per-run cost. Long-term local default.
5. **Per-test-group database.** One database per taxonomy group. Stronger
   isolation between groups, used for background / concurrency / E2E.
6. **CI shard + per-worker database (chosen for CI ordinary tests).** Each CI
   matrix shard gets its own PostgreSQL service and each worker within the shard
   gets its own database. Long-term CI default.
7. **Transaction rollback per test.** Fast, but incompatible with tests that
   must observe committed state across requests, scanners, and workers
   (commit-visible deadline scans, audit polls, `FOR UPDATE` across
   transactions). Rejected as the primary mechanism.
8. **PostgreSQL template database.** `CREATE DATABASE ... TEMPLATE <template>`
   pre-bakes the migrated schema so a worker database is a fast `CREATE
   DATABASE` clone rather than a full migration. **Phase 8 optional
   optimization**, not a Phase-1 requirement. Adopt only if migration/seed
   cost on per-worker databases is still too high after Phase 3.

### Redis isolation options

1. **Redis `SELECT DB`.** Simple, but not portable, fragile under shared
   instances, and a 16-DB ceiling. **Rejected as the long-term primary
   isolation.**
2. **Redis key prefix (chosen default).** `exam:test:s{shard}:w{worker}:`.
    Portable, composes with CI service isolation, and works on a shared
    instance. Long-term default.
3. **Dedicated Redis service/container per CI job (chosen for CI).** Pair with
    option 2: shard-level dedicated Redis + worker-level prefix. Eliminates
    cross-shard contention entirely.

### Queue isolation options

1. **`TEST_QUEUE_MODE`: `disabled` / `producer-only` / `worker-enabled`.**
    - `disabled`: ordinary tests where no enqueue is exercised.
    - `producer-only` (default for ordinary API tests that touch enqueue): the
      test asserts the enqueue succeeded and the job row exists; no consumer.
    - `worker-enabled`: only in background or concurrency tests, with explicit
      worker lifecycle and teardown.

## Consequences

Positive:

- One mental model covers PostgreSQL, Redis, and Queue as a test reaches more
  stateful infrastructure.
- Ordinary API tests regain safe parallelism: per-worker database eliminates
  the per-file schema create/migrate/drop cost that is the documented
  throughput bottleneck.
- Background and queue worker tests become explicit, dedicated, and isolated,
  instead of leaking workers into the ordinary suite.
- Cleanup invariants become uniform: `resetPostgres()`, `resetRedisByPrefix()`,
  `resetQueues()`, `closeInfra()`.

Negative / cost:

- Requires a datasource / scope resolver, per-worker database provisioning,
  and Redis/Queue prefix plumbing — sequenced in the rollout plan.
- The current `fileParallelism: false` default cannot be changed by this ADR;
  each removal is a follow-up PR with stress evidence.
- Migration cost on a fresh per-worker database must be measured. If it is
  still too high, Phase 8 (template database) is the lever, not premature
  optimization.

## Environment variables

This ADR defines the recommended environment variable surface. Introducing the
variables themselves is a Phase 2+ implementation concern; this PR only
documents the contract.

```
TEST_INFRA_SCOPE=local|ci
TEST_SHARD_INDEX=local|1|2|3
TEST_WORKER_ID={vitest worker id}

TEST_DB_ISOLATION=worker-database|file-schema
TEST_DATABASE_URL_TEMPLATE=postgres://.../exam_test_s{shard}_w{worker}

TEST_REDIS_ISOLATION=prefix|database|service
TEST_REDIS_URL=redis://localhost:6379
TEST_REDIS_PREFIX=exam:test:s{shard}:w{worker}:

TEST_QUEUE_MODE=disabled|producer-only|worker-enabled
TEST_QUEUE_PREFIX=exam:test:s{shard}:w{worker}

API_TEST_GROUP=fast|background|concurrency|all
API_TEST_MAX_WORKERS=1|2|4
```

`TEST_WORKER_ID` should be resolved from the test runner when possible (e.g.
the runner's per-worker identifier), not manually supplied by developers. A
manually-set worker id defeats the purpose of per-worker isolation and can
silently collapse two workers onto one database/prefix. The other variables
above describe the contract surface; introducing them is a Phase 2+
implementation concern, not part of this PR.

Rollback must remain available:

```
TEST_DB_ISOLATION=file-schema
API_TEST_MAX_WORKERS=1
fileParallelism=false
```

`fileParallelism: false` in `apps/api/vitest.config.ts` is the existing rollback
lever. Vitest's `resolveConfig` forces `maxWorkers = 1` when
`fileParallelism: false`, so this lever cannot be bypassed by a CI flag — which
is exactly why it is a reliable rollback.

## Cleanup invariants

The test harness MUST expose a uniform cleanup surface with these semantics:

```
resetPostgres()       // TRUNCATE ... RESTART IDENTITY CASCADE on the worker DB
resetRedisByPrefix()  // delete keys under the current scope prefix only
resetQueues()         // drain / obliterate the current scope's queues
closeInfra()          // close pools, redis clients, workers, timers
```

Hard invariants (any violation is a test-defining bug, not a tolerated flake):

- No leaked PostgreSQL pools.
- No leaked Redis connections.
- No leaked `Queue` / `Worker` / `QueueEvents` / `FlowProducer`.
- No leaked timers / intervals.
- No background jobs running in ordinary tests unless explicitly enabled.
- No shared mutable state across workers.
- No shared mutable state across CI shards.

## Local strategy

Local target (Phase 5+, after Phase 2–4 land):

```
fileParallelism=true
maxWorkers=4
TEST_INFRA_SCOPE=local
TEST_DB_ISOLATION=worker-database
```

Local ordinary API test layout:

```
worker 1 -> PG exam_test_w1,  Redis exam:test:local:w1:, Queue prefix exam:test:local:w1
worker 2 -> PG exam_test_w2,  Redis exam:test:local:w2:, Queue prefix exam:test:local:w2
worker 3 -> PG exam_test_w3,  Redis exam:test:local:w3:, Queue prefix exam:test:local:w3
worker 4 -> PG exam_test_w4,  Redis exam:test:local:w4:, Queue prefix exam:test:local:w4
```

## CI strategy

> **Superseded** — the target shape below was not adopted; current CI wiring is owned by `.github/workflows/ci.yml`.

CI MUST NOT rely solely on Vitest workers inside a single job. CI target:

```
api-fast shard 1/N
api-fast shard 2/N
api-fast shard 3/N
api-background serial
api-concurrency serial
e2e-smoke
```

Each CI job SHOULD own its own PostgreSQL service / Redis service, or at
minimum a unique database / prefix within a shared service.

CI ordinary API shard:

```
maxWorkers=1~2
PG:          exam_test_s{shard}_w{worker}
Redis:       exam:test:s{shard}:w{worker}:
Queue prefix: exam:test:s{shard}:w{worker}
```

## Rollout plan (summary)

Full sequencing and acceptance gates live in
`docs/archive/dev/test-ci-parallelism-plan.md`. Phases at a glance:

- **Phase 0 — docs only (this PR).** Add ADR + plan + taxonomy. No code change.
- **Phase 1 — classify tests.** Tag ordinary / background / concurrency / E2E.
- **Phase 2A — scope resolver (Completed).** Scope resolver for local worker
  and CI shard+worker, with legacy `file-schema` fallback.
- **Phase 3A — worker DB prototype (Completed).** Worker database helper
  tested.
- **Phase 3B — API worker DB opt-in (Completed).** API suite can run serial
  in worker DB mode.
- **Phase 4 — background jobs explicit opt-in (Completed).** `buildTestApp()`
  does not start scanner / poller / queue worker by default; background tests
  opt in.
- **Phase 5A — local maxWorkers=2 (Completed).** 5/5 stress pass.
- **Phase 5B — local maxWorkers=4 (Completed).** 5/5 stress pass; local
  recommended mode.
- **Phase 6 — CI sharding (superseded).** The planned matrix-shard shape was
  not adopted; current CI wiring is owned by `.github/workflows/ci.yml`.
- **Phase 7 — Redis / Queue integration (Deferred).** Redis prefix resolver,
  queue prefix resolver, `producer-only` mode, `worker-enabled` only in
  dedicated tests. Only when Redis / Queue adoption is triggered.
- **Phase 8 — optional template DB.** If migration/seed is still slow,
  `CREATE DATABASE exam_test_s{shard}_w{worker} TEMPLATE exam_template_{hash}`.

## Phase 6 Plan — CI Shard + Worker Database Isolation

Status: **superseded** — this plan was not adopted. Current CI wiring lives in
`.github/workflows/ci.yml`; keep this section only as the design record for the
shard/worker isolation it describes.

**Goal**: CI uses GitHub Actions matrix shards with worker-database isolation,
not single-job Vitest workers.

**First CI shape** (2 shards x 1 worker):

```
api-fast shard 1/2:
  TEST_INFRA_SCOPE=ci
  TEST_SHARD_INDEX=1
  TEST_DB_ISOLATION=worker-database
  API_TEST_MAX_WORKERS=1
  vitest --shard=1/2

api-fast shard 2/2:
  TEST_INFRA_SCOPE=ci
  TEST_SHARD_INDEX=2
  TEST_DB_ISOLATION=worker-database
  API_TEST_MAX_WORKERS=1
  vitest --shard=2/2
```

Database naming:

```
shard 1 worker 1 -> exam_test_s1_w1
shard 2 worker 1 -> exam_test_s2_w1
```

If later tuned to 2 workers per shard:

```
shard 1 worker 2 -> exam_test_s1_w2
shard 2 worker 2 -> exam_test_s2_w2
```

**Acceptance gates**:

- Local simulated shard 1/2 passes.
- Local simulated shard 2/2 passes.
- Legacy file-schema still passes.
- Local worker-db maxWorkers=4 still passes.
- `pnpm verify` passes or unrelated failure documented.
- Docs clearly say live CI validation pending.

## Phase 7 Plan — Redis / Queue Prefix Integration

Status: Deferred until Redis / Queue adoption.

> **Status note (as-built, master `76f8b4b5`):** the "Redis rate limit" trigger
> below has been met since ADR-001 adopted shared rate limiting (2026-08-08).
> The shipped test-side handling is the Redis-gated suite rule in
> `docs/standards/testing.md` §2 (Redis-dependent suites skip when `REDIS_URL`
> is unset or unreachable) together with test-scope key prefixes and
> prefix-scoped cleanup inside the suites themselves (for example
> `apps/api/src/plugins/rateLimit.redis.test.ts`). The generic
> `TEST_REDIS_*` / `TEST_QUEUE_*` resolver surface described below was not
> adopted. Whether this satisfies, narrows, or leaves Phase 7 open is an owner
> disposition; this note records facts and changes no rule.

**Trigger conditions** — Phase 7 only starts when one or more of the
following lands:

- Redis presence
- Redis rate limit
- BullMQ / queue
- Outbox processor
- Async audit writer
- Queue-backed deadline scanner
- Background worker consuming jobs

**Scope**:

- Implement Redis prefix resolver (`exam:test:{scope}:`).
- Implement queue prefix resolver (`exam:test:{scope}`).
- Implement `TEST_QUEUE_MODE=disabled|producer-only|worker-enabled`.
- Ordinary API tests default to queue disabled or producer-only.
- Worker / consumer / retry / delay tests run in background / concurrency
  group.
- Implement cleanup: `resetRedisByPrefix()`, `resetQueues()`, `closeInfra()`.
- Ensure no leaked Redis connections.
- Ensure no leaked `Queue` / `Worker` / `QueueEvents` / `FlowProducer`.
- If BullMQ is adopted, use BullMQ `prefix`, not ioredis `keyPrefix`.

**Explicitly not done**:

- Phase 7 is not required to finish current PostgreSQL test-infra work.
- Redis / Queue must not be introduced only for testing.

### Phase 6G — Live CI validation (superseded)

The live-CI gate validation this section deferred belonged to the planned
`api-fast` shard DAG, which was never adopted; it is therefore closed as
superseded rather than pending. Current CI wiring and its validation status are
owned by `.github/workflows/ci.yml` and real CI runs.

**Decisions that still require real-CI evidence** (do not flip them on local
evidence alone):

- making worker-database mode the default
- removing `apps/api` `fileParallelism: false` (the serial default)
- declaring BUG-FLAKE-001 globally closed
- further CI DAG / artifact-sharing optimization

CI differs from a laptop in CPU scheduling, PostgreSQL service behavior,
cold-start timing, cache state, and job parallelism, so local stress evidence is
necessary but not sufficient.

## Completion Boundary

> **Completion-boundary 修正（2026-06-23）**：ADR-007 的隔离合同已在生产测试路径中使用，
> 但以下缓解仍是当前配置，需要独立证据才能改变：
>
> - `apps/api` `fileParallelism: false`（默认串行；worker-database 并行是 env-gated
>   opt-in，由 CI 与 `pnpm verify` 使用）。
> - scanner / contention 类长用例在调用点显式传 timeout 预算（不放宽包级 `hookTimeout`）。
> - CI 与真实 CI run 的接线以 `.github/workflows/ci.yml` 为准。
>
> 改变上述任何一条都需要独立证据；ADR-007 的 CI gate / shard 形态部分已 superseded
> （见上文 Phase 6 各节）。

For the current PostgreSQL test-infra track, ADR-007 is considered complete
when:

1. Local worker-database API mode has stress evidence. **(done — Phase 5B)**
2. Legacy file-schema fallback remains available. **(done — retained)**
3. CI shard configuration is prepared and documented. **(done — Phase 6 plan)**
4. Live CI validation status is explicitly recorded. **(pending — Phase 6)**
5. Redis / Queue integration is either implemented or explicitly deferred until
   adoption. **(done — Phase 7 deferred)**

Phase 7 is not a blocker unless Redis / Queue has been adopted.

PostgreSQL local / CI test isolation can be completed before Redis / Queue
exists. Redis / Queue prefix integration is adoption-triggered, not mandatory
upfront work.

## Validation matrix (acceptance gates; superseded CI-shape rows)

> The `api-fast` / shard rows below belong to the superseded CI-shape plan above.

Local:

```
pnpm --filter @exam/api test
API_TEST_MAX_WORKERS=2 pnpm --filter @exam/api test
API_TEST_MAX_WORKERS=4 pnpm --filter @exam/api test
repeat maxWorkers=4 five times
pnpm verify
```

CI:

```
api-fast shard 1/N
api-fast shard 2/N
api-fast shard 3/N
api-background serial
api-concurrency serial
e2e-smoke
```

Targeted stress (each `x5`):

```
auth tests
candidate flow tests
admin flow tests
deadline scanner tests
audit polling tests
queue producer tests
queue worker tests
tenant isolation tests
```

Failure principles:

- Do NOT mask failure by raising timeouts.
- Do NOT silently skip flaky tests.
- MUST record minimum reproduction, failure log, and the suspected invariant
  violation.

## Test-infra lifecycle contract (2026-08-26 audit, revised same day after round-2 review; round-3 holes closed 2026-08-27)

The Phase 6D lifecycle lock serializes heavy DDL on purpose. The 2026-08-26
drifting-timeout audit first blamed the lock's **queue load** (measured 244
acquisitions per `@exam/db` coverage run, median wait ~0.7s / p95 ~2.2s on
green runs, scaling monotonically with worker count). A second review round
traced that load one level further up to a **wrong worker identity**. The full
causal chain, top to bottom:

```text
VITEST_WORKER_ID bound as the slot identity (instance id, unbounded by maxWorkers)
    ↓
per-file physical database churn under isolate defaults
    ↓
CREATE DATABASE + full migrate per test file (per-run cardinality ≈ one DB per test FILE, left as residue)
    ↓
global lifecycle advisory-lock queue (p95 ~2.2s; long-tail 23.4s DROP DATABASE)
    ↓
5s testTimeout / 10s hookTimeout budgets consumed by queue waits
    ↓
drifting timeout victims (auth limiter, e2eReset, examProfileRepo, 0027, …)
```

Measured proof of the first layer (16-file API probe,
`API_TEST_MAX_WORKERS=2`, cold database set): before the identity fix the run
created **13** physical `exam_test_w*` databases; after rebinding it created
exactly **2** (= `maxWorkers`). A warm rerun traced 32 acquisitions with max
wait **58ms** and 1.36s total hold — the queue vanished without any lock-key
surgery.

**Residue vs leak (round-3 correction):** the wrong identity produced
wrong-cardinality **persistent residue**, not a cumulative unbounded leak.
Experiment (8 files, `maxWorkers=2`, old `VITEST_WORKER_ID`-first order,
rebuilt dist): run 1 materialized `exam_test_w0..w7` (per-file instance ids,
starting at 0); run 2 with the same command created **zero new databases** —
instance ids restart each run, so the same names are reused. The historical
"84 `exam_test_w%` databases" observation is the high-water mark of instance-id
cardinality across differently-shaped runs, not per-run growth. After the
slot-identity fix the active set is exactly `maxWorkers` databases
(`maxWorkers=2` → `{w1,w2}`, `maxWorkers=4` → `{w1..w4}`, warm reruns reuse
them); shrinking `maxWorkers` after a larger run leaves the higher slots as
idle residue by design — no automatic sweeping.

Contract rules going forward:

1. **Slot-scoped resources bind to `VITEST_POOL_ID`, never
   `VITEST_WORKER_ID`.** Semantics verified against installed vitest 4.1.7
   source and official docs: `VITEST_POOL_ID` is an execution SLOT —
   allocated before a task starts, freed when it finishes ("Value is between
   1-maxWorkers"); concurrent files never share a slot; it is injected in
   BOTH parallel and serial modes (verified empirically).
   `VITEST_WORKER_ID` is a worker INSTANCE id — unique per created worker
   regardless of `maxWorkers`, monotonic across the run ("tracks individual
   worker instances regardless of the maxWorkers setting", migration guide).
   `testScope.resolveWorkerId` resolution order (round-3, 2026-08-27):
   `TEST_WORKER_ID` (explicit manual override) → `VITEST_POOL_ID` →
   running under Vitest without `VITEST_POOL_ID` is a HARD FAILURE (never
   silently fall back to the known-bad instance identity) → `"1"` only
   outside Vitest (serial / standalone scripts). `VITEST_WORKER_ID` no
   longer participates at all; no repository consumer injects only it.
   The vitest config layer enforces the dual guard: an explicit
   `TEST_WORKER_ID` together with `API_TEST_MAX_WORKERS > 1` fails BEFORE
   tests start (`apps/api/vitest.parallelism.ts`).
2. **Inter-file isolation is preserved by the truncate boundary, not by name
   uniqueness.** Sequential files sharing a slot database reset state through
   the once-per-process `resetPostgres()` boundary in `buildTestApp`;
   concurrent files are always on different slots because a slot is freed
   only after its task finishes (vitest scheduler `getWorkerId` /
   `freeWorkerId`). Round-3 proved the DATA invariant end-to-end
   (`apps/api/tests/slotReuse/`): two sequential child Vitest runs on the
   same slot database — the successor does not observe the predecessor's
   sentinel business row, sees the canonical seed baseline, and migration
   metadata survives the reset; removing the boundary fails the proof
   (mutation-verified).
3. **One critical section per setup.** `getIsolatedTestDb` batches
   CREATE SCHEMA + migrate into a single `withTestInfraLifecycleLock`
   acquisition. Any future setup seam MUST NOT split its bootstrap across
   multiple acquisitions — each extra acquisition pays a full global queue
   wait.
4. **Bootstrap once per process per database, keyed by coordination
   authority.** The worker-database path memoizes ensure+migrate per
   (coordination admin URL, worker URL) pair (failures evict the entry);
   repeated setups in the same process under the same authority acquire the
   lock zero times. The authority is part of the key (round-3): a bootstrap
   runs UNDER a coordination authority's advisory-lock queue
   (`TEST_ADMIN_DATABASE`), so the same worker database reached through a
   different authority must not reuse another authority's bootstrap state.
5. **ONE lifecycle lock key.** Physical CREATE/DROP DATABASE and schema/
   migration DDL serialize against EACH OTHER on purpose — that is the Phase
   6D engine guarantee (heavy DDL must not fight migration traffic on the
   catalog). A resource-class key split (`schema` vs `database`) was tried on
   2026-08-26 and withdrawn the same day: its motivating queue load was the
   identity symptom above, and "a bigger budget absorbs cross-class
   contention" is not concurrency control.
6. **Hook budgets are declared at the hook call site, never package-wide.**
   Vitest's per-describe `{ timeout }` covers TEST bodies only; hooks take
   their own numeric timeout argument (`beforeAll(fn, 30_000)`). Lifecycle
   hooks that queue on the lock declare 30s explicitly at each call site;
   everything else surfaces at the 10s default so an unrelated broken hook
   fails fast instead of being masked for 30s. A timed-out hook is NOT
   cancelled — its orphaned promise keeps holding the advisory lock — which
   is exactly why unraised budgets matter.
7. **Coordination authority is caller-resolved and propagated, never
   re-derived below the seam.** `withTestInfraLifecycleLock` accepts the
   caller's env (`options.env`) so `setupWorkerTestDatabase({ env })` and
   the lock session land on the SAME coordination database. Advisory locks
   are database-local: a lower helper silently re-reading
   `process.env.TEST_ADMIN_DATABASE` moved the lock onto a different
   database and silently broke coordination (CodeRabbit round-2 finding,
   regression-proven by mutation in round-3). Round-4 closed the same hole
   in the WRAPPERS: `ensureDatabaseExists` / `dropDatabaseIfExists` must
   thread `options.env` into the lock too — a bootstrap whose ensure/drop
   DDL serialized on the ambient authority while its migration used the
   caller's was one bootstrap on two serialization queues (wrapper-level
   blocked-waiter regression, mutation-proven for both wrappers).
8. **One local worker-database run per PostgreSQL server (single-run
   contract), enforced at the RUN lifecycle layer.** Two independent local
   runs derive the same slot database names from `VITEST_POOL_ID` and would
   share physical slot DBs concurrently — each run's truncate boundary wipes
   the other's fixtures mid-test. Experimentally confirmed (round-3, guard
   disabled by mutation): a later run's rows became visible inside the
   earlier run's slot database and the later run's reset destroyed the
   earlier run's rows. Concurrent local runs are therefore NOT supported.
   Round-3 first enforced this with a per-slot-database lease inside
   `setupWorkerTestDatabase`; round-4 WITHDREW that design — it was a
   worker-process occupancy lease, not a run lease (sequential slot handoffs
   could let run B steal a freed slot and fail run A), its bounded 10s
   acquisition wait recreated the timeout-coupling failure mode this ADR
   eliminates, and its lease map keyed by database name alone repeated the
   missing-authority-dimension bug of rule 7. The enforcement now lives
   where its lifecycle is: `apps/api`'s Vitest `globalSetup` acquires ONE
   run-level session lease (`exam_test_worker_database_run` key) before any
   worker process exists, holds it for the whole invocation, and releases it
   in the global teardown; a second invocation fails IMMEDIATELY in its own
   globalSetup (one try-lock round-trip, no retry loop, no timeout
   override). A crashed run releases automatically — the lease is a PG
   session lock and the session dies with the process. CI is unaffected
   (per-job PG service containers).
   **Lease scope (round-5): the lock namespace must equal the protected
   resource namespace.** The slot databases the lease protects are named on
   the SERVER (VITEST_POOL_ID), so the lease ALWAYS hosts on the canonical
   `postgres` database of that server — never on a caller-steerable
   coordination database. Round-4 had hosted it on `TEST_ADMIN_DATABASE`:
   advisory locks are database-local, so two runs with different
   coordination DBs acquired two independent leases and then collided inside
   the SAME slot databases — the exact corruption the lease exists to
   prevent, and the round-4 "authority domain separation" regression had
   asserted that hole as a feature. `TEST_ADMIN_DATABASE` is therefore NOT
   an isolation namespace for worker-database runs: the lease validates it
   (unset / empty / `postgres` only) and fails fast on anything else (a
   repo-wide audit found no real consumer setting it — only this PR's own
   tests did; it remains a caller-authority knob for the LIFECYCLE lock of
   rule 7, where it serializes DDL within one resolved authority). Nested
   proof runs (the slot-reuse fixtures) no longer escape via a private
   coordination DB: they run under `tests/slotReuse/vitest.child.config.ts`,
   which deliberately has NO `globalSetup` (Vitest exposes no CLI override
   for it) — they are fixtures of the parent invocation that already holds
   the lease, made safe by their unique `TEST_WORKER_ID` slot namespace.
   A config without `globalSetup` is a run-lease bypass in the wrong hands,
   so fixture-only is enforced BY MACHINE, not by comment: the child config
   throws at load time unless `SLOT_REUSE_STAGE` is exactly `A`/`B` with a
   non-empty `SLOT_REUSE_HANDOFF`, and `test.root`/`test.include` are pinned
   to EXACTLY the one stage fixture (positional filters can only intersect
   the pinned include; without the pin, `vitest list` under that config
   discovers the entire ordinary API suite). There is deliberately no
   generic bypass env — invented variables (`TEST_DISABLE_RUN_LEASE`,
   `SKIP_RUN_LEASE`, `ALLOW_NESTED_TEST_RUN`) neither satisfy the guard nor
   widen discovery. Regressions: `child-config.contract.test.ts` (direct
   misuse fails at config load before any test; `vitest list` discovers
   exactly the pinned fixture per stage; a positional filter cannot smuggle
   an ordinary test; mutation-removing the include pin lets the config run
   an ordinary API test and fails the suite).

   **#648 addendum (2026-09-28): @exam/db repeats this shape one namespace
   over.** Ordinary `@exam/db` tests now reuse persistent package worker
   slots — `exam_test_db_w{pool}` locally, `exam_test_db_s{shard}_w{pool}` in
   CI (derived by `resolveDbPackageTestScope`, provably disjoint from API
   slot names; the slot identity is owned by the worker slot + shard ONLY —
   `API_TEST_GROUP` dedicated-group namespaces deliberately do NOT collapse
   package slots, because sibling workers of one invocation each truncate
   their own slot) — through `getWorkerScopedTestDb`: migrate once per slot
   (server-side bootstrap precheck, rule 4), `resetPostgres()` once per file
   (rule 2's truncate boundary), pools closed without dropping the slot.
   Under `TEST_DB_ISOLATION=file-schema` (supported restricted-role mode) the
   adapter transparently delegates to `getIsolatedTestDb` — per-file schema,
   no package worker DB, no CREATEDB privilege — so converted ordinary tests
   are mode-agnostic. Two simultaneous `@exam/db` worker-database runs would
   truncate each other's slots, so `packages/db/vitest.globalSetup.ts` holds
   a package-db invocation lease (`exam_test_db_worker_database_run`) with
   exactly this rule's semantics — worker-database invocations only; a
   file-schema invocation owns no package slots and takes no lease: one
   immediate try-lock, whole-invocation hold, automatic release on
   process death, canonical-`postgres` host, alien `TEST_ADMIN_DATABASE`
   rejected. The key is deliberately DISTINCT from the API run lease — the
   API lease's contract tests execute inside the @exam/db suite and must stay
   hermetic under an enclosing @exam/db run. The API lease key/semantics are
   unchanged; `getIsolatedTestDb` fresh-schema semantics are unchanged and
   remain the path for migration/DDL/multi-fixture/second-connection tests.
   Regressions: package-slot namespace derivation (determinism, CI shard
   shape, disjointness, file-schema fail-fast, dedicated-group pool
   separation) in `testScope.test.ts`; namespace separation of all THREE
   keys, second-acquire immediate rejection against the enclosing holder
   (foreign-session try-lock probe), API-identity acquire while the package
   lease is held, and cluster-scope
   rejection in `testInfraLock.test.ts`; first-use reset / no-second-truncate
   / metadata survival / slot-name shape in `testDbWorkerScoped.test.ts`;
   file-schema adapter delegation and run-lease mode gating in
   `testDbWorkerScoped.fileSchema.test.ts` and
   `packages/db/vitest.globalSetup.test.ts`.

Regression tests assert these rules deterministically (charset/priority unit
tests for rule 1; pg_locks self-session proofs and try-lock probes for rules
3–5; `getTestInfraLockAcquisitionCount()` counters; authority-mismatch,
memo-authority, and wrapper-authority blocked-waiter regressions for rules
4/7; two-run immediate-conflict, idempotent-release, and cluster-scope
rejection regressions (alien `TEST_ADMIN_DATABASE` values fail fast for BOTH
roles of the two-run scenario, deterministically before any connection
opens) plus an end-to-end conflict against the enclosing run's REAL held
lease, and the child-config fixture-only boundary regressions, for rule 8;
the two-stage
slot-reuse fixture pair for rule 2), never by timing. `TEST_INFRA_TRACE=1`
emits per-acquisition wait/hold diagnostics to stderr for future audits.

## Relationship to existing flake records

This ADR is informed by, but does not modify, `docs/standards/test-flakes.md`:

- `BUG-FLAKE-001` (scanner 5s timeout under parallel + shared schema) is the
  historical motivation for serial execution and per-file schema isolation. It
  is cited here as **background only**. This ADR does not claim it is fixed,
  and removes none of its current mitigations.
- `BUG-FLAKE-002` (turbo cross-package shared DB), `BUG-FLAKE-003` (deadline
  scanner leaked rows), `BUG-FLAKE-004` (intra-suite cross-file state leak) are
  instances of the cross-scope shared-state class this ADR targets. The
  per-worker database + per-worker Redis/Queue prefix model is designed to make
  that class of failure structurally preventable when cleanup and lifecycle
  invariants are enforced, but the existing mitigations stay until each
  follow-up phase removes them with evidence.

## Post-implementation addendum: database lifecycle ownership (S0 convergence)

The physical lifecycle of the databases this ADR introduced is now owned
explicitly and is normative in `docs/standards/testing.md` §2.8:

- The implicit local `exam_test` base database is self-provisioned by the
  test harness (`packages/db/src/testDbBootstrap.ts`, wired into both vitest
  globalSetups) — the Docker initdb bootstrap was removed. An explicit
  `TEST_DATABASE_URL` is operator-owned: verified, never auto-created.
- Physical worker databases (`exam_test_w<N>`) are named by execution slot
  (`VITEST_POOL_ID`, bounded by `maxWorkers`) and are reused run over run;
  there is deliberately NO idle sweep. The historical "unbounded
  accumulation / ~90 DBs per full API run" was wrong-cardinality persistent
  residue from the `VITEST_WORKER_ID` identity binding (root cause of the
  2026-08-26 flake audit, fixed by #335: slots, not worker instances) — not
  cumulative growth. Bounded idle residue from an earlier larger `maxWorkers`
  is acceptable; nothing drops databases merely for being idle.
- DB-routing / topology environment variables are part of the Turbo task
  cache identity for DB-backed test tasks (turbo `env`, not
  `passThroughEnv`), so cache replay cannot mask a database/topology switch.

These are lifecycle-owner clarifications; the per-worker database / schema
isolation design of this ADR is unchanged.

## References

- `docs/standards/test-flakes.md` — flake registry, including `BUG-FLAKE-001`
  through `BUG-FLAKE-004` and the PR86 / PR87 / PR88 diagnostic matrices.
- `docs/archive/known-test-isolation-issues.md` — pre-existing isolation issues.
- `docs/adr/ADR-001-redis.md` — Redis adoption triggers (optional baseline
  accepted; shared rate limiting adopted 2026-08-08; broader responsibilities
  deferred).
- `docs/adr/ADR-003-job-queue.md` — job queue adoption triggers (classification
  policy accepted; generic platform deferred).
- `apps/api/vitest.config.ts` — current `fileParallelism: false` and the
  Vitest `resolveConfig` semantics that make it unbypassable.
- `packages/db/src/testIsolation.ts` — existing per-file / per-worker schema
  isolation helper, retained as the legacy fallback.
- `docs/archive/dev/test-ci-parallelism-plan.md` — phased implementation plan.
- `docs/archive/dev/test-suite-taxonomy.md` — full test taxonomy and tagging rules.
