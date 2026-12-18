# Auth & Access Troubleshooting Runbook

> Day-2 procedure for triaging authentication and access anomalies (401 /
> 403 / 429 / authority failures) on an Exam deployment. Evidence shapes,
> jq recipes, and the response-code tables live in
> [`../contracts/observability.md`](../contracts/observability.md) — the
> single authority for what these responses leave in stdout; this runbook
> owns the procedure and references it without copying.

## Audience and boundaries

Three roles with distinct reach (ADR-017, ADR-018 D6). Know which one you
are before touching evidence:

| Role | Reach in this runbook |
| --- | --- |
| **Admin** (Exam login, `audit_log.view`) | The product audit-log UI (`/admin/audit-logs`) — interactive login failures and audit-worthy identity mutations. No host access implied. |
| **Maintainer** (Exam login, read-only operational window) | `/admin/operations` and `/admin/system` projections only. stdout, psql, Docker are NOT reachable and NOT permitted from this role. |
| **Host Operator** (host CLI: SSH / Docker / psql) | stdout (`docker compose logs`), process restarts, dependency health. Independent of Exam RBAC in both directions (ADR-017 D12). |

If the auth surface itself is broken (Admin cannot log in at all), the
runbook remains executable by a Host Operator alone — every step below that
does not require an Exam login is marked **[HOST]**.

## Evidence inventory (as-built)

- **stdout request trace** — every request yields `incoming request`
  (route template, `reqId`, remote address) and `request completed`
  (status code, `responseTime`) lines; `x-request-id` is stamped on every
  response, including 401/429, so a caller-reported id is directly
  greppable. Key-spelling caveat: request-bound lines carry `reqId`;
  root-logger events carry `requestId` / `correlation.requestId`. Recipes:
  observability.md §"stdout jq recipes".
- **`security.authentication` events** — interactive login outcomes with a
  closed `reason` enum (`unknown_organization`, `unknown_user`,
  `disabled_user`, `invalid_password`, `no_active_assignments`,
  `admin_maintainer_exclusion`, `non_login_role`). Recipe: the
  "Login denial reasons" entry inside observability.md §"stdout jq
  recipes" (payload key is `requestId`, not `reqId`).
- **Audit rows** — `login.failure` / `login.success` and identity
  mutations (`auth.password_reset*`, `user.invitation_accepted`, …) in the
  `audit_logs` table, browsable at `/admin/audit-logs` with
  action + date + actor filters (Admin only).
- **Operations entry** — `/admin/operations` 「认证与访问」section: the
  viewer's own access state per source plus pointers into this runbook. It
  deliberately exposes NO 401/403/429 counters (#1005 DEFER) and no
  anonymous org attribution.
- **No counters exist.** Quantifying "how many 401s in window X" is a
  stdout query, never a dashboard read.

## Attribution decision tree

Classify by the response the caller saw (code tables: observability.md
§"401 vs 403 vs 429 response shapes"):

```text
401 AUTH_INVALID_CREDENTIALS   → interactive login failure → S1
401 AUTH_REQUIRED              → unified anonymous surface → S2 (UNKNOWN-prone)
403 PERMISSION_DENIED          → authenticated, unauthorized → S3
403 CSRF_ORIGIN_REJECTED       → reverse-proxy / Origin config → S4 (NOT RBAC)
403 AUTH_REGISTER_DISABLED     → deployment state, not caller fault
429 RATE_LIMITED               → global /api budget → S5
503 AUTHZ_UNAVAILABLE          → authority loader fail-closed → S6
503 RATE_LIMIT_UNAVAILABLE     → Redis-required limiter fail-closed → S6
```

## Scenarios

Each scenario follows the same skeleton — 影响范围 (scope) → 证据定位
(evidence: `x-request-id` join, `reqId` trace join, or audit rows) → 归因
(attribution) → UNKNOWN 标注 → 下一步与责任人 (act, per-role):

### S1 — Interactive login failure (`AUTH_INVALID_CREDENTIALS`)

1. **Scope** [ADMIN]: how many users, since when — filter
   `/admin/audit-logs` by `action=login.failure` + date; each row carries
   actor, ip, user agent, and metadata.
2. **Reason split** [HOST]: aggregate
   `security.authentication` reasons for the window (the "Login denial
   reasons" recipe above). A single-user `invalid_password` cluster is a
   user problem; an `unknown_user` cluster is probing. `no_active_assignments`
   on this LOGIN path means the password verified but no ACTIVE role
   assignment resolves — a different mechanism from the request-path WARN in
   observability.md §"The no-active-assignment WARN and its missing reqId"
   (a JWT that already verified, denied per request; carries `actorId`, no
   `reqId`).
3. **Act**: per-user credential issue → standard reset flow
   (`auth.password_reset_requested` audit trail). Assignment loss → Admin
   reinstates the role assignment. The denial WARN for the
   no-active-assignment case is documented in observability.md §"The
   no-active-assignment WARN and its missing reqId".

### S2 — Anonymous 401, single or burst (`AUTH_REQUIRED`)

The four anonymous exits (missing cookie, invalid/expired JWT, unknown or
inactive user, `auth_epoch` mismatch) are byte-identical by design. A
single reported 401 and a synchronized burst take the same procedure —
only the scope step differs. What you CAN do:

1. **Scope** [HOST]: for one caller-reported 401, grep stdout by its
   `x-request-id` directly; for a suspected burst, histogram 401s by route
   template over the window (jq recipes). Correlate timestamps with deploy
   events.
2. **Distinguish** (bounded): a deployment restart with a changed
   `JWT_SECRET`, or a deactivate/reactivate cycle (epoch bump), produces a
   synchronized burst starting at one timestamp across many users; ambient
   probing does not. This is timestamp correlation only — log evidence
   CANNOT prove which exit fired, and that is accepted (unified surface,
   observability.md §"Unified anonymous 401 surface").
3. **Record as UNKNOWN**: which anonymous exit caused each 401. Do not
   fabricate attribution.
4. **Act**: deploy-caused → communicate re-login; if bursts recur without
   deploy correlation, escalate per S6 checks (authority loader health).

### S3 — Permission denied (`PERMISSION_DENIED`)

1. **Scope**: which actor, which route. The frontend classifies proven 403s
   on `/admin/operations` per source; the audit log does NOT record API 403s
   (they are stdout-only).
2. **Check** [ADMIN]: the actor's active assignments vs the route's
   required capability — `/admin/permissions` (registry) and the UsersPage
   assignment dialogs.
3. **Act**: correct assignment, or confirm the denial is intended and tell
   the reporter the access boundary.

### S4 — CSRF origin rejection (`CSRF_ORIGIN_REJECTED`)

An onRequest-stage rejection BEFORE authentication: check the reverse
proxy `Origin` / domain configuration first (deployment topology,
`docs/deployment/`), NOT role assignments. Burst across all users at once
right after a domain/proxy change is the signature.

### S5 — Rate limited (`RATE_LIMITED`)

1. **Scope** [HOST]: 429 histogram by route + timestamp (jq recipe).
2. **NAT check**: if the burst maps to ONE exam-site subnet, it is likely the
   shared-NAT exit IP exhausting the single global `/api` budget
   (`RATE_LIMIT_MAX` / `RATE_LIMIT_WINDOW_MS` settings leaves); distinguish
   single-site concentration from a site-wide anomaly before touching
   budgets.
3. **Act**: budget changes are a settings decision with the exam owner —
   do not tune mid-exam.

### S6 — Authority / limiter dependency unavailable

- `AUTHZ_UNAVAILABLE`: the authority loader failed closed. [HOST] check
  PostgreSQL reachability first (`docker compose ps`, `/api/ready`),
  then app logs for the operational error line (they carry `requestId`).
- `RATE_LIMIT_UNAVAILABLE`: `REDIS_MODE=required` and Redis unusable — the
  limiter fails closed. [HOST] restore Redis; `/api/ready` returns 503 in
  this state by contract (operations README, Health and Diagnostics).
- Both mean the auth plane is down, not merely a caller error.

## UNKNOWN boundaries (do not paper over)

- Anonymous 401 exits are indistinguishable from logs and responses —
  garbage-credential scans and legitimate epoch-revocation lockouts look
  identical. That is the accepted cost of the #1005 DEFER disposition
  (unified anonymous surface, observability.md §"Unified anonymous 401
  surface"); attribution beyond timestamp correlation is UNKNOWN.
- The `no_active_assignments` WARN carries no `reqId` (root logger) —
  correlation is timestamp-proximity + `actorId` only.
- There are no 401/403/429 counters; every "how many / how fast" answer is
  a bounded stdout export. If a window's export is incomplete, say so —
  zero matches in an incomplete export is not evidence of absence.

## Drill protocol

Run on a local prod-topology deployment (`docker-compose.yml` +
`.env.production`); record per scenario: command, evidence excerpt,
attribution, UNKNOWNs, and the responsible role.

| Scenario | Trigger | Expected evidence |
| --- | --- | --- |
| Single 401 | expired/garbage token against `/api/system/health` | unified 401 envelope + `x-request-id` join |
| 401 burst | deactivate/reactivate a user (epoch bump), replay old token | synchronized 401s; attribution UNKNOWN recorded |
| Login failure | wrong password on `/api/auth/login` | 401 `AUTH_INVALID_CREDENTIALS` + `security.authentication` log + audit row visible via `/admin/audit-logs` (`action=login.failure`) |
| 403 | Maintainer calls an Admin-only endpoint | `PERMISSION_DENIED`; frontend chip 无权访问 |
| 429 | exceed `RATE_LIMIT_MAX` in one window | `RATE_LIMITED` + rate headers |
| Dependency down | DB down (`compose stop` = refused; `compose pause` = hang, gateway 504) — `/api/ready` fails in both; or Redis down under `REDIS_MODE=required` | Redis: 503 `RATE_LIMIT_UNAVAILABLE` (contract envelope). DB: see the reality note below |
| Operator locked out (role revoke) | revoke the operator's assignment (`PATCH {role}` — authority reloads per request) | old session `403 PERMISSION_DENIED`; frontend denied classification / `AccessDeniedPage` + nav entry hidden |
| Operator locked out (session loss) | deactivate/reactivate the operator (`isActive` — epoch bump) | old session `401 AUTH_REQUIRED` → login redirect |
| Operator lacks capability | Maintainer without a capability opens its gated route | route guard blocks / nav entry hidden (no request for a capability-off source) |

**Current-reality note (DB-down shape, #1032 drill S6):** with the DB down,
authenticated requests currently return `500 INTERNAL_ERROR` (redacted
`drizzle_query_error` after pool retries; under `pause` the request hangs to a
gateway 504) — NOT the `503 AUTHZ_UNAVAILABLE` envelope documented in
observability.md. The deviation is tracked in a follow-up issue; until it
lands, attribute DB-down auth failures by the stdout `drizzle_query_error` +
`requestId` join, never by the envelope.

Record template (keep in the drill PR / issue closeout — history lives in
Git/Issue, not in this document):

```text
SCENARIO / DATE / HEAD SHA
COMMAND: …
EVIDENCE: <stdout excerpt or screenshot path>
ATTRIBUTION: <conclusion>   UNKNOWN: <what could not be proven>
NEXT / OWNER: <action, role>
```
