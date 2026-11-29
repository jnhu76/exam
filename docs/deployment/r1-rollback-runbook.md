# R1 Rollback Runbook — Candidate Identity Read Expansion (ADR-030)

> **Authority:** operator procedure for the **R1** rollback window defined by
> [ADR-030](../adr/ADR-030-candidate-identity-and-answer-lease-takeover.md)
> (D7 two-stage rollback, Q9) and the task that delivers the read-side
> expansion. It supplements, and does not replace, the general rollback
> contract in
> [`upgrade-and-uninstall.md`](./upgrade-and-uninstall.md) §2.5 and the
> backup/restore contract in
> [`mvp-deployment-runbook.md`](./mvp-deployment-runbook.md) §17.
>
> **Scope:** LAN/on-premise, single-tenant, single-node Docker Compose
> deployments. Every command runs against the deployment env file exactly as
> the main runbook documents:
> `docker compose --env-file .env.production ...`.
>
> **Window:** R1 is the period after the read-side expansion (D7 steps 1–3)
> is deployed and **before the first account-less (`candidate_profiles.user_id
> IS NULL`) row exists**. R1 ends when a roster/credential entry point creates
> its first unbound profile. This runbook MUST NOT be used after that point;
> see §6.

## 1. What this release changed

The release carrying `0048_candidate_profile_unbound_identity.sql` and the
read-side expansion:

- `candidate_profiles.user_id` became **nullable** (the FK and the
  `(organization_id, user_id)` unique index are unchanged);
- `candidate_profiles.source` was added (`NOT NULL DEFAULT 'account'`,
  `CHECK (source IN ('account','roster'))`);
- score/export/proctor/grading/recovery reads and the candidate-directory
  wire contract accept unbound profiles.

The old application release **never writes `user_id = NULL`** and never sets
`source`; it reads neither column for its account-path behavior. Migration
0048 is therefore additive and the old release is compatible with the
migrated schema **while the R1 window holds** (no unbound rows exist).

This additive premise is pinned automatically by
`packages/db/src/migrations/0048-r1-compatibility.test.ts` (nullable column,
retained FK/unique index, `source` default/CHECK, `NULLS DISTINCT`, and the
unchanged NOT NULL notification recipient):

```bash
pnpm --filter @exam/db test src/migrations/0048-r1-compatibility.test.ts
```

The same release (and the later `#645` admission slice) also carries the
`exam_admissions` queue schema. Its R1 premise is the **write path of the
previous binary**, not just a read shape:

- `exam_admissions` keeps the partial unique arbiter
  `(organization_id, exam_id, candidate_id) WHERE consumed_at IS NULL` —
  exactly the index `v0.0.17` infers with its
  `ON CONFLICT (...) WHERE consumed_at IS NULL` queue join. PostgreSQL cannot
  infer an index whose predicate is stronger, so this shape must not change
  for the duration of R1;
- a membership terminated by a session revocation (ADR-030 D3 S2) is moved to
  `exam_admission_terminations` (same admission id). The live table therefore
  holds only non-consumed memberships, terminated history stays queryable,
  and a post-revocation re-queue still inserts a fresh live membership;
- `canceled_at` is not a column of the live table (0053 moves the terminal
  fact out), and the previous binary never sees or writes it.

This is pinned by
`packages/db/src/migrations/0053-r1-admission-write-compatibility.test.ts`,
which executes the exact old queue INSERT against the migrated schema
(idempotent replay included), and by the R1 drill with the published
`ghcr.io/jnhu76/exam:v0.0.17` image (ordinary account candidate: queue →
batch release → start). **No extra rollback step is required**; the image pin
in §4 remains the only carrier.

## 2. Preconditions (all must hold)

1. The previous release image pair is available (online pull or offline
   `docker load`): `EXAM_IMAGE` / `EXAM_WEB_IMAGE` before the upgrade, or the
   published `ghcr.io/jnhu76/exam{,-web}:v<PREVIOUS>` pair.
2. A pre-change database backup exists per the general rollback contract
   (`./scripts/db-backup.sh backup ...`) — **even though R1 does not require a
   restore**, the backup remains the fallback if any assertion below fails.
3. The R1 assertion queries in §3 return the expected values.

**Stop condition:** if `candidate_profiles` contains any `user_id IS NULL`
row or any `source = 'roster'` row, the R1 window is CLOSED. Stop and follow
§6.

## 3. Pre-rollback snapshot (EV-DB)

Run against the deployed database (through the `db` service):

```bash
docker compose --env-file .env.production exec -T db \
  sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1' <<'SQL'
-- 1. R1 assertion: no account-less rows, no roster provenance.
SELECT count(*) FILTER (WHERE user_id IS NULL) AS unbound_profiles,
       count(*) FILTER (WHERE source = 'roster') AS roster_profiles,
       count(*) AS total_profiles
FROM candidate_profiles;

-- 2. Account-path counters to compare after rollback/roll-forward.
SELECT count(*) AS notifications FROM notifications;
SELECT count(*) AS email_outbox FROM email_outbox;
SELECT count(*) AS audit_logs FROM audit_logs;
SELECT count(*) AS graded_attempts FROM exam_attempts WHERE status = 'graded';

-- 3. Applied migration horizon (0048 must stay applied; never revert it).
SELECT max(created_at) AS latest_migration FROM drizzle.__drizzle_migrations;
SQL
```

Expected: `unbound_profiles = 0`, `roster_profiles = 0`; the counters and the
migration horizon are recorded for the post-rollback comparison.

## 4. Rollback (R1: image pin only — no DB restore, no migration revert)

R1 deliberately does **not** restore the pre-upgrade backup and does **not**
revert migration 0048: there are no new facts to preserve and the old binary
is schema-compatible (see §1). This is the R1-specific exception to the
general `upgrade-and-uninstall.md` §2.5 contract.

```bash
# 1. Pin the previous release pair. Use a canonical previous version tag or,
#    when the tag would follow a later init-production-env run, a digest.
sed -i 's|^EXAM_IMAGE=.*|EXAM_IMAGE=ghcr.io/jnhu76/exam:v<PREVIOUS>|' .env.production
sed -i 's|^EXAM_WEB_IMAGE=.*|EXAM_WEB_IMAGE=ghcr.io/jnhu76/exam-web:v<PREVIOUS>|' .env.production

# 2. Pull (no-op for a locally loaded offline pair) and recreate app/web.
docker compose --env-file .env.production pull
docker compose --env-file .env.production up -d

# 3. Wait for health, then confirm the old binary started without applying
#    or failing any migration.
docker compose --env-file .env.production ps
curl -fsS "http://localhost:${EXAM_PORT:-80}/api/health"
docker compose --env-file .env.production logs app | grep -i migrat
```

Expected: `web`, `app`, `db` healthy (no worker service); health returns
`{"status":"ok"}`; migration logs show no new migration applied and no error.
The `db` data volume is untouched.

## 5. Post-rollback verification (EV-MAN + EV-DB)

### 5.1 Account-path read surfaces

Log in as the bootstrapped Admin (Origin header required in production; see
runbook §11) and exercise the account-path read surfaces:

```text
[ ] GET /api/candidates                         — account directory unchanged
[ ] GET /api/exams/<id>/scores                  — rows, stats, names unchanged
[ ] GET /api/exams/<id>/export/scores           — CSV rows/columns unchanged
[ ] GET /api/admin/grading-queue?examId=<id>    — pending items unchanged
[ ] GET /api/admin/attempts/<id>/grading-details — frozen question view unchanged
[ ] GET /api/admin/exams/<id>/proctor/attempts  — active rows unchanged
[ ] GET /api/admin/recovery/incidents           — queue unchanged (if used)
[ ] Candidate login + result page               — unchanged
```

Record the responses (or a stable projection of each) before and after the
rollback; they must be **field-identical** for account-backed candidates.

### 5.2 Database assertions

Re-run the §3 snapshot. Expected:

- `unbound_profiles = 0`, `roster_profiles = 0` (unchanged);
- `notifications`, `email_outbox`, `graded_attempts` counters **unchanged**
  (rollback does not delete or revive facts);
- `audit_logs` loses no rows and no historical action changes. Verification
  logins and sensitive-read audits performed by this checklist APPEND new
  rows — a higher count is expected, a lower count or rewritten actions is
  not;
- the migration horizon is **unchanged** (0048 stays applied);
- no `attempt_leases` generation/state change (if a future W3 release added
  leases, rows stay exactly as they were — never deleted or revived).

## 6. Window closure / stop conditions

R1 no longer applies when **any** of the following is true:

- a `candidate_profiles` row has `user_id IS NULL` or `source = 'roster'`;
- a roster/credential entry point has created or admitted an account-less
  candidate.

At that point this runbook is void. Use the R2 obligations (ADR-030 D7/Q9):
close **new** account-less entry/credential issuance, but keep in-flight
candidates' save/restore/submit, grading, and result delivery available. A
full database restore-based rollback remains governed by
`upgrade-and-uninstall.md` §2.5 and requires an explicit decision; never drop
or rewrite unbound rows, and never revert migration 0048 to “clean up”.

## 7. Roll-forward (restore the new release)

```bash
sed -i 's|^EXAM_IMAGE=.*|EXAM_IMAGE=ghcr.io/jnhu76/exam:v<NEW>|' .env.production
sed -i 's|^EXAM_WEB_IMAGE=.*|EXAM_WEB_IMAGE=ghcr.io/jnhu76/exam-web:v<NEW>|' .env.production
docker compose --env-file .env.production pull
docker compose --env-file .env.production up -d
docker compose --env-file .env.production ps
curl -fsS "http://localhost:${EXAM_PORT:-80}/api/health"
```

Then re-run §5.1 and §5.2. The migration journal is already at 0048, so the
new release applies nothing and starts on the same data.

## 8. The R1 “switch”

R1 has no application code switch and no per-request feature flag: the
read-side expansion is schema/query compatible in both directions during this
window. The rollback carrier is the **deployment image pin** described in §4.
The future roster/credential entry gate belongs to the S4 capability
registration and MUST be delivered there (ADR-022: one product resolver, no
parallel switch); do not introduce a second switch or an env-only bypass for
this runbook.
