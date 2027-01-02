# MVP Deployment & Operations Runbook

> **Authority:** canonical deployment and operations document for the
> implemented MVP subset (single deployment / single default organization /
> Admin + Teacher + Candidate MVP roles / `timed_window` exams / objective +
> manual grading / result publication / Inbox + Email outbox with the
> in-process email delivery loop (#320) / LAN-on-premise).
>
> **Companion documents:**
>
> - [`docs/archive/audits/P6-MVP-READY-REALITY-AUDIT.md`](../archive/audits/P6-MVP-READY-REALITY-AUDIT.md)
>   — release-readiness audit (acceptance matrix, finding register, evidence).
> - [`docs/adr/ADR-011-notification-and-email-delivery.md`](../adr/ADR-011-notification-and-email-delivery.md)
>   — Notification and Email architecture authority.
> - [`docs/operations/email-config.md`](../operations/email-config.md)
>   — Email configuration operational guide.
> - [`docs/adr/ADR-001-redis.md`](../adr/ADR-001-redis.md) — Redis decision
>   (optional in the implemented MVP).
> - [`docs/deployment/upgrade-and-uninstall.md`](./upgrade-and-uninstall.md)
>   — operator upgrade & uninstall lifecycle (canonical guide).
>
> **Scope:** LAN/on-premise, single-tenant. Do NOT use this runbook for any
> multi-tenant, cloud, or Phase 4 deployment — those modes are not
> implemented.

---

## 1. Prerequisites

```text
Hardware:  single host (LAN/on-premise). Single-instance operation.
           Multi-instance deployment is NOT supported by the implemented MVP
           (the in-process scanners and admission queue assume one API owner).
OS:        Linux (Docker host). Windows/macOS via Docker Desktop acceptable
           for evaluation only.
Software:  Docker Engine ≥ 25.x, Docker Compose v2.
Network:   internal LAN only. The platform has no external service
           dependencies and runs without internet access ("offline-capable"
           describes the LAN deployment, not an offline exam client —
           candidates need a live connection to the server; unsent
           in-browser edits can be lost on refresh).
           Public ingress is the `web` service — one nginx serving the
           static SPA and routing /api/** to the API (#585): host EXAM_PORT
           (default 80). The app does not terminate TLS; HTTPS is a
           commented template baked into deploy/nginx/web.conf (mount
           /etc/nginx/certs/fullchain.pem + privkey.pem plus an overriding
           nginx conf, publish 443 — no ACME/Certbot is bundled; see
           docs/deployment/README.md "Network / TLS").
Postgres:  provided by the 'db' service (postgres:18.4-bookworm). The
           bundled docker-compose.yml composes DATABASE_URL for the app
           from POSTGRES_USER / POSTGRES_PASSWORD / POSTGRES_DB, so the
           bundled 'db' service is REQUIRED for the supported MVP path.
           External Postgres is NOT a supported MVP deployment — DATABASE_URL
           is composed, not read from an external source. Do NOT remove the
           'db' service.
Redis:     OPTIONAL — a bare 'docker compose up' starts no Redis and needs
           no Redis configuration (P7 review P1). When enabled (the 'redis'
           profile, P6-010), Redis owns the shared rate-limit state (P7):
           production requires REDIS_PASSWORD — the redis container refuses
           to start without it — plus an authenticated REDIS_URL (P7 review
           P1-1). See §10.
SMTP:      OPTIONAL. Leave EMAIL_ENABLED=false to drain the outbox to 'sent'
           status without external delivery. Set EMAIL_ENABLED=true +
           EMAIL_TRANSPORT=smtp + SMTP_* to enable real Email delivery.
Backups:   operator-supplied pg_dump schedule against the bundled 'db'
           service; PostgreSQL data lives in the bind-mounted data root
           (${EXAM_DATA_ROOT:-./data}/postgres), not a named volume
           (see §17).
```

---

## 2. Environment variables

Deployment and development settings are SEPARATE files:

- `.env.production` (from `.env.production.example`, filled by
  `node scripts/init-production-env.mjs`) — deployment only. Compose reads it via the
  explicit `--env-file .env.production` flag; passing the flag replaces the default
  `.env` as Compose's interpolation file, so the dev `.env` is never read for
  deployment (host shell environment variables can still override individual
  values). Every `docker compose` command in this runbook includes it.
- `.env` (from `.env.example`) — local development only. No dev tooling
  (`pnpm dev` / Vite / Drizzle / vitest) ever reads `.env.production` — the
  web production build reads no env file at all, and this separation is
  pinned by `pnpm lint:env-surface` (#741). No deployment secret ever lands
  in `.env`.

Set the production-required values in `.env.production`. The
bundled `docker-compose.yml` uses Compose `${VAR:?...}` required-expansion
for the production-required variables below — Compose itself fails to start
if any is unset. There is NO default database password in production
(P6-007).

### Production-required (Compose `${VAR:?...}` expansion fails if unset)

| Variable | Purpose | Validation |
|---|---|---|
| `POSTGRES_PASSWORD` | Database superuser password; composed into `DATABASE_URL` for the API | required, no default (P6-007) — generate with `node scripts/init-production-env.mjs` |
| `JWT_SECRET` | Signs the `auth-token` cookie JWT | non-empty; no default in production — generate with `node scripts/init-production-env.mjs` |
| `DATABASE_URL` | PostgreSQL connection for the API | application-level connection string; in the supported deployment Compose composes it from `POSTGRES_*` for the bundled `db` service (Prerequisites) — external Postgres is NOT a supported path, so there is no supported manual override |

### Optional (with safe defaults)

| Variable | Default | Notes |
|---|---|---|
| `CORS_ORIGIN` | `http://localhost` | Browser origin allowlist (credentials:true); comma-separated → array. #585: web owns public :80, so the default carries no port suffix; a remapped `EXAM_PORT` or LAN/hostname access MUST set it to the exact origin users browse |
| `PUBLIC_WEB_ORIGIN` | `http://localhost` | The canonical browser-visible origin and the ONE transport-policy authority: used to build Email action links AND to decide cookie `Secure`, HSTS, and CSP `upgrade-insecure-requests` by its scheme. Validated as absolute origin (scheme+host[+port], no path). Same #585 default; set explicitly for remapped/LAN/HTTPS access. See "Transport modes (HTTP LAN / HTTPS ingress)" below |
| `EXAM_PORT` | 80 | Host port published by the `web` nginx edge (`${EXAM_PORT:-80}:80`) — the only published service (#585). The container API stays on 3000 (`APP_PORT` is container-internal only; never host-published). Local dev uses `DEV_API_PORT` instead — see docs/development/ports.md |
| `HOST` | 0.0.0.0 | API bind host |
| `APP_MODE` / `NODE_ENV` | compose-pinned `production` | `docker-compose.yml` fixes both to `production` (values in `.env.production` are not read): CSRF origin enforcement and fail-fast required env are always on. HTTPS-specific behavior (cookie `Secure`, HSTS, CSP `upgrade-insecure-requests`) is NOT mode-owned — it follows the `PUBLIC_WEB_ORIGIN` scheme (see "Transport modes (HTTP LAN / HTTPS ingress)" below) |
| `DEPLOYMENT_MODE` | singleTenant | `multiTenant` is rejected at boot (Phase 4 only) |
| `PRODUCT_PRESET` | `standard` | Static deployment product ceiling (ADR-022 Phase 3, #678): `standard` = full shipped catalog, `minimal` = single_choice / true_false / Plain text_response + basic manual grading / account admission / result publication. Bootstrap-only (no in-app write path until Phase 4). The API startup preflight (server composition root, one resolver) rejects an invalid value at boot and refuses to serve when the preset would cut an accepted execution obligation (pending grading, published-awaiting exams, queued/resumable attempts, unpublished finalized results, historical reads) — the boot log line `deployment product preflight` records the enumeration |
| `PRODUCT_CAPABILITIES_APPEND` | unset (no append) | Static bootstrap capability append list (#645 / ADR-030 D7, ADR-031 D11.1): optional comma-separated capabilities appended to the preset's default set on top of `PRODUCT_PRESET` — the only explicit configuration channel beside the preset (ADR-022 D4). Appendable ids are `admission.roster` + `attempt.single_device` (one roster group: a roster exam needs both the admission mechanism and its single-device answering constraint, so the pair must be declared together), `admission.provisional` (independently appendable; it reuses the existing admission entities and commands), `admission.federated` (independently appendable; federated launch additionally requires `FEDERATION_AUDIENCE` and a `PUBLIC_WEB_ORIGIN` that is https or a pure loopback origin — the cross-field startup guard fails closed otherwise; see `FEDERATION_AUDIENCE` below and ADR-031 D3.1) and `integration.external_result` (independently appendable, no group member; it DEPENDS on `admission.federated` — a final capability set containing it without `admission.federated` fails API startup naming the missing dependency, and appending it additionally requires the external result signing leaves, see below). Unknown values, catalog values not open for append, duplicates and a half-declared roster pair fail API startup naming the offending entry. Takes effect on restart; there is no runtime write path. Registering an id does not by itself ship its feature surfaces — external result delivery consumes this registration from the #645 delivery slices onward |
| `FEDERATION_AUDIENCE` | unset (empty) | The deployment federation audience: the exact string federated LaunchGrant `aud` claims must equal (ADR-031 D3.1/D4.1). Operator-supplied with an empty semantic default (compose forwards `${FEDERATION_AUDIENCE:-}`); startup fails ONLY when `PRODUCT_CAPABILITIES_APPEND` contains `admission.federated` without it — a non-federated deployment never sets it and starts normally |
| `EXTERNAL_RESULT_SIGNING_PRIVATE_KEY` / `EXTERNAL_RESULT_SIGNING_ALGORITHM` / `EXTERNAL_RESULT_SIGNING_KID` | unset (empty) | External result delivery signing prerequisites (ADR-031 D3.1 :870-871, #645 PR-5): ALL three are required ONLY when `PRODUCT_CAPABILITIES_APPEND` contains `integration.external_result` — the API startup guard fails closed naming the missing leaf; a deployment that never appends the capability starts normally without them. The private key signs every outbound result JWS (D8.5): a PEM deployment secret — inject via `.env.production`, never commit it to version control. The algorithm is the asymmetric closed set `RS256` / `ES256` (anything else, including `HS256`, is rejected at boot). `kid` is what the upstream trust store selects the verification key by — rotation means a new deployment value plus a restart, and the upstream must trust both keys during the overlap window |
| `EXTERNAL_RESULT_WEBHOOK_ALLOWED_CIDRS` / `EXTERNAL_RESULT_RETRY_BASE_SECONDS` / `EXTERNAL_RESULT_RETRY_MULTIPLIER` / `EXTERNAL_RESULT_RETRY_CAP_SECONDS` / `EXTERNAL_RESULT_MAX_ATTEMPTS` / `EXTERNAL_RESULT_SEND_TIMEOUT_MS` / `EXTERNAL_RESULT_SCAN_INTERVAL_MS` / `EXTERNAL_RESULT_MAX_PROCESSING_PER_ISSUER` / `EXTERNAL_RESULT_BATCH_SIZE` / `EXTERNAL_RESULT_LOCK_TIMEOUT_MS` / `EXTERNAL_RESULT_SHUTDOWN_TIMEOUT_MS` | unset (D8.4 design defaults: backoff 30s ×2 capped at 1h, at most 24 attempts, 10s per-send timeout; scan cadence and batch/lease/shutdown mirror the sibling heartbeat/email loops; per-issuer in-flight cap 4) | Outbound webhook target allow list (comma-separated CIDRs/bare IPs; empty = only public targets pass — private targets must fall inside a listed subnet, and loopback/link-local/cloud-metadata/the reserved 0.0.0.0/8 segment are rejected regardless, ADR-031 D3.1 :872-873 + D8.4 :1651-1657) and the delivery loop tunables (ADR-031 D8.4 :1641-1666, defaults owned by `apps/api/src/config/settings.ts`). Delivery itself is consumed by the #645 delivery loop: the retry/backoff and timeout leaves take effect on restart, and `EXTERNAL_RESULT_MAX_ATTEMPTS` is frozen onto each row at enqueue time (rows already enqueued keep their frozen value — a changed ceiling applies to newly enqueued deliveries) |
| `APP_TIMEZONE` / `TZ` | Asia/Shanghai | display/log/diagnostics only; does not change business-time comparison semantics |
| `REDIS_URL` | unset (disabled) | optional; see §10 (enable with `--profile redis`; authenticated URL required) |
| `REDIS_PASSWORD` | unset (redis profile disabled) | optional at Compose parse time — a bare `docker compose up` needs no Redis config (P7 review P1); REQUIRED when the `redis` profile is enabled: the redis container refuses to start without it and runs with `requirepass` (P7 review P1-1) |
| `HEARTBEAT_SCAN_INTERVAL_MS` / `HEARTBEAT_TIMEOUT_MS` | 30000 / 60000 | in-process heartbeat scanner |
| `DEADLINE_SCAN_INTERVAL_MS` | (inherits HEARTBEAT) | in-process deadline scanner |
| `RATE_LIMIT_*` | 100 / 60000 / disabled in e2e | IP-keyed rate limiter; Redis-backed shared state when the `redis` profile is enabled and the runtime is ready — local in-memory fallback only in `optional` mode; `required` mode fails closed with 503 `RATE_LIMIT_UNAVAILABLE` (never falls back to local). See §10 |
| `EXAM_DOCKER_SUBNET` | `172.28.0.0/24` | The bundled stack's Docker bridge subnet (`exam-net`) — the ONE topology fact from which the bundled `TRUSTED_PROXY_CIDRS` default is also derived, so overriding it moves both together. Change it only on collision: overlap with another Docker network fails at `up` ("Pool overlaps..."), but overlap with a host LAN/VPN route may succeed and then silently break container networking — pick a free RFC1918 subnet in `.env.production` and re-run `up` |
| `TRUSTED_PROXY_CIDRS` | bundled-topology default: derived from `EXAM_DOCKER_SUBNET` (default `172.28.0.0/24`) | CIDRs whose sockets may rewrite the client IP via `X-Forwarded-For` (comma-separated; bare IP = one host; malformed/host-bits entries fail fast). `docker-compose.yml` derives the default from the same `EXAM_DOCKER_SUBNET` value that names the bridge subnet, so the bundled #585 topology is correct with no operator lookup. Override ONLY for an external-proxy topology (see "Rate-limit identity, trusted proxies, and sizing" below) |

### Email (in-process outbox loop + sender)

Defaults for every `EMAIL_*` / `SMTP_*` variable are defined ONCE by the
application semantic settings model (`apps/api/src/config/settings.ts`); the
production Compose file forwards them all with empty fallbacks, so the full
default list is not repeated here (a second copy would only drift). The rows
below are the ones whose behavior an operator actually needs to reason about:

| Variable | Behavior an operator needs |
|---|---|
| `EMAIL_ENABLED` | master switch; false → DisabledEmailSender drains outbox to 'sent' |
| `EMAIL_TRANSPORT` | `fake` or `smtp`; `smtp` is force-overridden to `fake` in test/e2e/ci |
| `EMAIL_WORKER_LOCK_TIMEOUT_MS` | abandoned-lock recovery threshold (default 5 min) |
| `EMAIL_WORKER_SHUTDOWN_TIMEOUT_MS` | SIGTERM bound for the in-process loop; rows left `processing` are redelivered via lock-timeout recovery. One term of the shutdown budget contract: background loop hooks (email loop included) share 8s + audit drain (10s) + DB close (10s) + exit assist (2s) = 30s, below `stop_grace_period` (45s) |
| `SMTP_HOST` | **required** when transport=smtp (fail-fast) |
| `SMTP_TLS_REJECT_UNAUTHORIZED` | strict bool; warns but does not hard-fail if false |
| `SMTP_USER` / `SMTP_PASSWORD` | auth block omitted if both empty; password is scrubbed from logs/errors |

For the full annotated leaf list (port/TLS guidance per provider), see
`docs/operations/email-config.md`; for the authoritative defaults, the
settings model is the single source.

> **dotenv gotcha:** dotenv does NOT overwrite inherited `process.env`. Stale
> shell `EMAIL_*` / `SMTP_*` values silently override `.env.production`. Use
> `env -u EMAIL_ENABLED -u SMTP_HOST ... docker compose --env-file .env.production up`
> to start cleanly
> when a stale shell env is suspected.

### Transport modes (HTTP LAN / HTTPS ingress)

There is ONE application runtime (`APP_MODE=production`); TLS is a property
of the ingress, never an application mode. The canonical browser-visible
origin (`PUBLIC_WEB_ORIGIN`) decides every HTTPS-specific behavior:

| Canonical origin | Cookie `Secure` | HSTS | CSP `upgrade-insecure-requests` |
|---|---|---|---|
| `http://192.168.1.20` (LAN IP) | no | no | no |
| `http://exam.school.lan` / `:8080` | no | no | no |
| `https://exam.example.edu` | yes | yes | yes |

**Mode A — controlled / isolated LAN HTTP (`http://...`). SUPPORTED.** No
certificate is required. On HTTP, transport confidentiality and integrity
are absent: an attacker able to observe or modify LAN traffic can capture
login credentials and session cookies, read exam questions and candidate
answers in transit, and tamper with submissions. Suitability is a network
property:

- controlled / physically isolated exam LAN → supported operating point;
- ordinary semi-trusted institution LAN → supported with that exposure in
  mind (prefer Mode B where certificates are available);
- shared or student-controlled Wi-Fi / hostile LAN → use HTTPS (Mode B) or
  network isolation.

**Mode B — HTTPS ingress (`https://...`).** TLS terminates at the `web`
nginx edge; the application stays `APP_MODE=production` and the internal
app hop remains HTTP. Certificate provisioning is an operator/ingress
concern — see the "Network / TLS" section of `docs/deployment/README.md`
for the activation mount layout (no ACME/Certbot is bundled).

**HSTS downgrade constraint (Mode B → Mode A).** If a hostname has ever
been served over HTTPS, browsers may have stored its HSTS policy (up to one
year, `includeSubDomains`). Switching that hostname to HTTP-only afterwards
makes browsers refuse the plain-HTTP site until the policy expires — an
HTTP-delivered header CANNOT clear stored HSTS state. Plan hostname/transport
changes accordingly (use a different hostname for a permanent HTTP-only
deployment, or restore HTTPS).

### Rate-limit identity, trusted proxies, and sizing (#546)

The rate limiter keys on `request.ip`, and the audit trail records the same
value as `ip_address` — one IP authority, two consumers. What `request.ip` is
depends on the deployment topology:

| Topology | `request.ip` | Verdict |
| --- | --- | --- |
| Bundled web nginx edge (#585 default compose, unmodified) | each candidate's real IP (the edge replaces `X-Forwarded-For` with `$remote_addr`) | Supported default, correct out of the box: Compose pins `exam-net` via `EXAM_DOCKER_SUBNET` (default `172.28.0.0/24`) and derives the `TRUSTED_PROXY_CIDRS` default from the same value — no lookup needed. The bundled trust set is the whole `exam-net` bridge (every stack container is a trusted peer), never the candidate network |
| Bundled web nginx edge with `TRUSTED_PROXY_CIDRS` overridden to empty | the edge's bridge IP (all candidates collapse) | Misconfigured — do not clear the default for the bundled topology |
| Shared NAT (many candidates behind one egress IP) | the shared IP | Supported with sizing: the whole cohort shares one identity; size `RATE_LIMIT_MAX` by the rule below and stagger logins (the login budget is 10/min/IP) |
| Reverse proxy WITH trusted client-IP wiring | per-candidate IP | Supported: set `TRUSTED_PROXY_CIDRS` to the proxy's addresses |
| Reverse proxy WITHOUT trusted client-IP wiring | the proxy IP (all candidates collapse) | Degraded by config — wire `TRUSTED_PROXY_CIDRS` (below) |

**Reverse proxy wiring (HTTPS deployments).** The app does not terminate TLS;
a reverse proxy is the supported way to add it. To keep per-candidate rate
limit and audit identity behind a proxy:

1. Set `TRUSTED_PROXY_CIDRS` to the proxy's socket addresses — **and only
   those** (comma-separated CIDRs; a bare IP means that one host; malformed
   entries or entries with host bits set fail fast at startup). Typical
   single-host TLS terminator: `TRUSTED_PROXY_CIDRS=127.0.0.1/32`.
2. Configure the proxy to **overwrite** `X-Forwarded-For` with the real
   client address (nginx: `proxy_set_header X-Forwarded-For
   $remote_addr;`) — this is what the bundled edge does. **Appending**
   (`$proxy_add_x_forwarded_for`) is NOT safe for a directly client-facing
   proxy: the client-supplied chain would sit inside the app's trusted
   walk, letting a candidate choose its audit/rate-limit identity (this
   replace-not-append contract was validated against a real ingress during
   #585 acceptance). Append remains correct only
   for CHAINED trusted proxies where every hop in front of the app is
   itself trusted and overwrites. A pass-through proxy that forwards the
   client's header untouched is NOT supported either way.
3. Also overwrite `X-Forwarded-Host` and `X-Forwarded-Proto` on the proxy
   (nginx: `proxy_set_header Host $host;`, `X-Forwarded-Proto $scheme;`).
   The API reads neither today, but a trusted socket lets these headers
   through; overwriting keeps future consumers safe.

With the wiring in place, the client IP is the first address scanning
`X-Forwarded-For` from the right that is NOT one of the configured proxies —
entries a candidate injects are skipped **provided no configured CIDR covers
a candidate client network**; each configured CIDR should name forwarding
infrastructure only (the over-broad hazard is pinned by
`rateLimit.topology.test.ts`). The bundled default already holds that line:
it names the stack's own bridge — peers are stack infrastructure, never
candidates — and the edge replaces the header before the app sees it.

> **Load-bearing precondition:** never include the candidate client network
> in `TRUSTED_PROXY_CIDRS`. The walk skips EVERY address matching a trusted
> CIDR — including the genuine client entry the proxy appended — so an
> over-broad CIDR (trusting 10.0.0.0/8 while candidates sit on 10.x) lets a
> candidate choose their rate-limit and audit identity with a forged
> `X-Forwarded-For`. Trust-all CIDRs (`0.0.0.0/0`, `::/0`) have no bounded
> reading and are rejected at startup. The over-broad hazard is pinned as
> executable knowledge in `rateLimit.topology.test.ts` ("over-broad trusted
> CIDR hazard").

**Sizing rule (per candidate ≈ 6.6 requests/min steady, measured in the
production-reality audit):**

```text
RATE_LIMIT_MAX ≥ candidates × 7 × 2      # measured steady × headroom ×2
RATE_LIMIT_WINDOW_MS = 60000
```

The login route keeps a fixed 10/min/IP budget (independent of
`RATE_LIMIT_MAX`): exam start must stagger logins per IP, or the deployment
needs the trusted-proxy wiring so per-candidate IPs restore per-candidate
budgets.

---

## 3. First installation

```bash
# 1. Clone and enter the repository
git clone <repo-url> exam && cd exam

# 2. Configure the deployment environment. The generator creates .env.production
#    from .env.production.example and fills the empty JWT_SECRET and
#    POSTGRES_PASSWORD with random values (an existing value is never
#    rotated). To set secrets manually instead:
#    cp .env.production.example .env.production, then set both (openssl rand -hex 32).
node scripts/init-production-env.mjs

# 3. (Optional) Enable real Email delivery — edit .env.production:
# EMAIL_ENABLED=true
# EMAIL_TRANSPORT=smtp
# SMTP_HOST=smtp.your-org.internal
# SMTP_USER=...
# SMTP_PASSWORD=...

# 4. Pull and start the default stack (web + app + db) from the
#    prebuilt release images. Compose runs the images pinned in .env.production
#    as EXAM_IMAGE / EXAM_WEB_IMAGE, which step 2 derived from
#    .release-version (see "Image acquisition" below). No local build
#    happens; Redis is NOT started by default (P6-010); see §10 to enable it.
docker compose --env-file .env.production up -d

# 5. Watch the API come up (migration runs inside the container entrypoint).
docker compose --env-file .env.production logs --tail=50 -f app
# Look for: 'Running database migrations...', 'Server listening at http://0.0.0.0:3000'

# 6. Verify the default stack — web (healthy), app / db (healthy).
#    The in-process email outbox loop waits for the first organization
#    to be bootstrapped (step 7).
docker compose --env-file .env.production ps
# Expected: web (healthy, publishes EXAM_PORT), app (healthy),
#           db (healthy)
#
# Health layers (#547) — read them separately:
#   /api/health = LIVENESS (process responsive; stays 200 through DB loss).
#   /api/ready  = READINESS (the app healthcheck's API leg; 503 when a
#                 mandatory dependency — PostgreSQL, or Redis when
#                 REDIS_MODE=required — is unusable).
# `app (unhealthy)` therefore means the deployment readiness state is violated
# (typically: PostgreSQL down). It is an orchestration/visibility signal, NOT
# a traffic block — nothing in this topology routes on Docker health status.
# Recovery is automatic once the dependency returns (same container, no
# restart required). For machine paging, consume the operability.* transition
# events from the app logs — see docs/operations/README.md "Active Alerting".
```

`CORS_ORIGIN` / `PUBLIC_WEB_ORIGIN` default to `http://localhost` (web
owns public 80); set both in `.env.production` to your machine's address for
LAN access (e.g. `http://192.168.1.5:80`), or to
`http://localhost:<EXAM_PORT>` when you remap the port.

# 7. Bootstrap the first Admin (production path — see §5). This also
#    creates the internal default organization, which unblocks the in-process
#    email outbox loop.
#    Two equivalent paths share one canonical atomic mutation body:
#
#    (a) CLI fallback (operator path):
docker compose --env-file .env.production exec app \
  node dist/scripts/bootstrap-admin.js \
  --username admin --password '<STRONG_OPERATOR_PASSWORD>' \
  --name 'System Admin' --organization-name 'My Organization'
#
#    (b) Launchpad first-install page (browser path): set
#        LAUNCHPAD_SETUP_TOKEN=<openssl rand -hex 32> in the deployment env
#        file (.env.production) BEFORE step 4,
#        then navigate to http://<host>:<EXAM_PORT>/launchpad and complete
#        the first-Admin setup form. Once initialized, /launchpad redirects
#        to /login and never reopens.

# 8. The in-process outbox loop detects the new organization, resolves it,
#    and starts polling without restarting. Verify:
docker compose --env-file .env.production logs --tail=20 app
# Look for: 'resolved default organization',
#           'in-process email outbox loop started'
```

> **First-boot bootstrap-pending state (expected):** on a fresh migrated
> database the in-process outbox loop cannot resolve the internal default
> organization until `bootstrap-admin` creates it. The loop does not crash
> the API: it writes a `bootstrap_pending` heartbeat and sleeps until the
> organization appears. This is the documented first-boot behavior, NOT a
> defect. Once bootstrap creates the org (step 7), the loop resolves it and
> starts polling. The `app` and `db` services are healthy throughout; only
> email consumption is gated on the org existing.

The image ENTRYPOINT is `docker-entrypoint.sh`: it runs
`node dist/scripts/migrate.js` once on boot, then `exec node dist/server.js`.
The app container is the SOLE migration owner and the sole outbox consumer
(#320 CONVERGE — the duplicate worker migrate path and its
`app: service_healthy` serialization were removed with the dedicated
container).

### Image acquisition (#321)

One Exam release publishes a **version-matched image pair**: the API image
(`ghcr.io/jnhu76/exam:vX.Y.Z`) and the Web image
(`ghcr.io/jnhu76/exam-web:vX.Y.Z`). A normal install never chooses between
them — `init-production-env.mjs` fills both pins and Compose starts the pair
together. The `app` and `web` services run the pair
pinned in `.env.production` as `EXAM_IMAGE` / `EXAM_WEB_IMAGE`.
`node scripts/init-production-env.mjs` derives both pins from the repository's
`.release-version` (`ghcr.io/jnhu76/exam{,-web}:vX.Y.Z`); an explicit
non-canonical pin value wins (private registry mirrors, offline loads),
while a canonical `ghcr.io/jnhu76/exam{,-web}:vX.Y.Z` pin follows
`.release-version` on the next init-production-env run (the upgrade path). Both images are published automatically
by the release workflow (`.github/workflows/release.yml`) when the release
tag is cut — same commit as the GitHub Release, the enforced-immutable git
tag, and per-image `sha-<commit>` alias tags. There is deliberately NO `latest` tag;
the semantic-version pin is the authority. Compose `${EXAM_IMAGE:?...}`
refuses to start the stack when the pin is missing. If the pinned tag has
not been published yet, use the source-build path below.

#### Online pull (default)

`docker compose --env-file .env.production up -d` pulls the pinned images once
(outbound access to ghcr.io at install/upgrade time only); afterwards both
images are cached locally and the platform runtime has no network dependency.

Two one-time registry facts (maintainer side, not per-install):

- **First publish creates a PRIVATE GHCR package** even though the
  repository is public. After the first release, flip
  `ghcr.io/jnhu76/exam` to Public in GitHub → Packages → package settings
  (one-way); until then anonymous operator pulls fail with an opaque
  403/denied. The release closeout must verify an anonymous pull works.
- Published images are **linux/amd64**. On other architectures use the
  source-build path below.

#### Offline / air-gapped transfer

On any machine with registry access:

```bash
docker pull ghcr.io/jnhu76/exam:vX.Y.Z
docker pull ghcr.io/jnhu76/exam-web:vX.Y.Z
docker save ghcr.io/jnhu76/exam:vX.Y.Z | gzip > exam-image-vX.Y.Z.tar.gz
docker save ghcr.io/jnhu76/exam-web:vX.Y.Z | gzip > exam-web-image-vX.Y.Z.tar.gz
sha256sum exam-image-vX.Y.Z.tar.gz exam-web-image-vX.Y.Z.tar.gz   # record; verify after transfer
```

Transfer the archive (plus the repository checkout, for
`init-production-env.mjs`) by removable media, then on the air-gapped host:

```bash
sha256sum exam-image-vX.Y.Z.tar.gz exam-web-image-vX.Y.Z.tar.gz  # must match
docker load < exam-image-vX.Y.Z.tar.gz
docker load < exam-web-image-vX.Y.Z.tar.gz
node scripts/init-production-env.mjs                      # derives the same pins
docker compose --env-file .env.production up -d        # local images, no pull
```

Keep the loaded references identical to `EXAM_IMAGE` / `EXAM_WEB_IMAGE` —
Compose matches by reference, not digest.

#### Contributor source build (not the operator path)

Contributors and PR acceptance verify THIS checkout by building it
explicitly and running the canonical operator Compose against the local
pin (`EXAM_IMAGE` / `EXAM_WEB_IMAGE`). When the checkout is also a dev
checkout, `EXAM_DATA_ROOT` must point outside it (#631): the `./data`
default would let the postgres container (uid 999) create root-owned
runtime state inside the source tree and break `pnpm format:check`:

```bash
# explicit source builds (both targets), then the canonical operator
# Compose consumes the pinned local images:
docker build --target runner -t exam-local:dev .
docker build --target web-runner -t exam-local:web-dev .
EXAM_IMAGE=exam-local:dev EXAM_WEB_IMAGE=exam-local:web-dev \
  EXAM_DATA_ROOT="${TMPDIR:-/tmp}/exam-prod-rehearsal" \
  docker compose --env-file .env.production -f docker-compose.yml up -d
```

The explicit builds pin `exam-local:dev` / `exam-local:web-dev`, so no
registry image can be pulled under the acceptance tags; a stale registry
image can never satisfy acceptance.

---

## 4. Migration

Migrations are managed by drizzle-kit (`packages/db/drizzle.config.ts`). The
production migration entrypoint is `node dist/scripts/migrate.js`, run once
by the `app` container's `docker-entrypoint.sh` before
`node dist/server.js`. There is exactly ONE migration runner since #320
CONVERGE (the former duplicate worker self-migrate path is gone), so the
P6-009 serialization concern no longer arises in the default deployment:

```text
db healthy → app entrypoint migrates → API binds + becomes healthy
           → in-process outbox loop starts (after bootstrap)
```

```bash
# Run migrations manually (rarely needed; containers do this automatically)
docker compose --env-file .env.production exec app node dist/scripts/migrate.js

# Inspect the drizzle journal. NOTE: $POSTGRES_USER / $POSTGRES_DB are
# expanded INSIDE the db container (the postgres image exports them as
# env vars), not by the host shell — so wrap the psql call in sh -c and
# run it via 'docker compose exec db'.
docker compose --env-file .env.production exec db sh -c \
  'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT count(*) FROM drizzle.__drizzle_migrations;"'

# Inspect table count
docker compose --env-file .env.production exec db sh -c \
  'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "\dt"'
```

**Failed migration recovery:** inspect the drizzle journal for the last
applied migration; re-running migrate is safe. If the schema is corrupted,
restore from the latest `pg_dump` backup (§17) and re-run migrate.

---

## 5. Bootstrap admin (production)

The first admin account is created by the **production bootstrap CLI**
(`dist/scripts/bootstrap-admin.js`), NOT the baseline dev/test seed. The
baseline seed (`packages/db/src/seed.ts`) ships known default credentials
(admin/admin123, candidate/candidate123) and refuses to run when
`APP_MODE=production` (P6-008). It must not be used as the production
bootstrap path.

```bash
# Production first-Admin bootstrap (P6-008). Run once against a fresh
# migrated database. The password is ALWAYS explicitly supplied; there is
# no default.
docker compose --env-file .env.production exec app \
  node dist/scripts/bootstrap-admin.js \
  --username admin \
  --password '<STRONG_OPERATOR_PASSWORD>' \
  --name 'System Admin' \
  --organization-name 'My Organization'
```

The bootstrap:

1. locates the internal organization with slug `default`; if it does not
   exist, creates it (using `--organization-name` or the documented
   non-secret default `Default Organization`);
2. creates the first Admin with the explicit `--password` (hashed; never
   stored plaintext);
3. creates the primary Admin role assignment;
4. writes an `admin.bootstrap` audit row (actor `system`).

Steps 1–4 run in **one transaction** (`bootstrapAdminOnFreshDb`): they
commit atomically, so a failure in any step leaves no orphan org, user,
assignment, or audit row. The bootstrap also refuses a second active Admin
unless `--force` is supplied.

It does **not** create Candidate accounts. Candidates are created later by
the Admin via `POST /api/admin/candidates`.

### Optional CLI arguments

```text
--username <admin-username>             (required)
--password '<strong-password>'          (required, never defaulted)
--name '<display-name>'                 (required)
--organization-name '<org-name>'        (optional; default 'Default Organization')
--organization-display-name '<name>'    (optional; falls back to org name)
--force                                 (allow a second active Admin)
```

### Reset admin password later (without re-seeding)

```bash
docker compose --env-file .env.production exec app node dist/scripts/reset-admin-password.js
```

### Dev/test seed (NOT for production)

The baseline seed is dev/test infrastructure only. There is no image-based
seed path: the container entrypoint accepts no seed flags — it **rejects any
non-empty `RUN_SEED` / `FORCE_APP_MODE` before migration or any data write**
(the former automatic-seed interface was removed in #636; unset/empty values
start normally: migrate → serve). Host-local and CI E2E seed by calling the
canonical seed command (`pnpm --filter @exam/api db:seed:e2e`) against the
e2e database themselves; the production first admin comes from
`bootstrap-admin` above. The seed refuses to run when `APP_MODE=production`.
For full demo data (courses, questions, exams, attempts), use
`pnpm db:seed:demo` against the dev DB only — never against the production
DB.

> **Custom seed credentials** (optional, dev/test only): `SEED_ORG_NAME`,
> `SEED_ORG_DISPLAY_NAME`, `SEED_ADMIN_USERNAME`, `SEED_ADMIN_PASSWORD`,
> `SEED_CANDIDATE_*`. Set in `.env` before the first seed. These are
> ignored in production (the seed refuses to run).

---

## 6. Start services

```bash
# Normal start (default stack: web + app + db; Redis is optional — §10)
docker compose --env-file .env.production up -d

# Verify
docker compose --env-file .env.production ps
# Expected: web (healthy, publishes EXAM_PORT), app (healthy),
#           db (healthy)

# API health (liveness — process alive)
curl -s http://localhost:${EXAM_PORT:-80}/api/health
# Expected: {"status":"ok"}

# Admin / Maintainer system health (DB ping + CPU/memory)
# (requires authentication; obtain the auth-token cookie via the login page)
# Maintainer is a read-only system observer under ADR-017; this endpoint
# requires system.health.view.
curl -s -b "auth-token=<JWT>" http://localhost:${EXAM_PORT:-80}/api/system/health
# Expected: {"cpu":..,"memory":..,"dbResponseMs":..,"status":"ok"}
```

Service dependency ordering is enforced by Compose `depends_on` with
`condition: service_healthy`. Migration ordering (P6-009) is serialized by
chaining these dependencies — the drizzle migration journal tracks state,
it does NOT lock concurrent runners:

```text
default topology (#585; #320 CONVERGE):
  db (healthy) ← app (healthy)   # app entrypoint migrates before binding
  app (healthy) ← web (the ONLY public ingress)
                   # web = one nginx: /api/** → app:3000, everything else
                   # → local SPA files (try_files deep-link fallback).
                   # NOT an app→web proxy chain.

optional redis profile (--profile redis):
  db (healthy) ← app
  redis (healthy)   # NOT a dependency of app (P6-010)
```

The scanners (heartbeat + deadline) AND the email outbox delivery loop run
**in-process** inside the `app` container — there is no separate worker or
scanner service (#320 CONVERGE removed the dedicated email-worker
container). Their liveness is covered by the `app` healthcheck and surfaced
in `/api/system/diagnostics`.

---

## 7. Verify health

The implemented MVP separates **liveness**, **readiness**, and
**diagnostics** (#547 — the same table lives in
[`docs/operations/README.md`](../operations/README.md)):

| Endpoint | Auth | Layer | What it checks |
|---|---|---|---|
| `GET /api/health` | none | Liveness | process alive only — dependency-blind BY DESIGN |
| `GET /api/ready` | none | Readiness (the Compose gate) | mandatory serving dependencies (PostgreSQL; Redis when `REDIS_MODE=required`) — `200 ready` / `503 not_ready` |
| `GET /api/system/health` | admin (`SystemHealthView`) | Diagnostics | DB ping latency + CPU/memory |
| `GET /api/system/diagnostics` | admin (`SystemDiagnosticsView`) | Diagnostics | DB latency, Redis (if configured), scanner metrics + stall state, outbox loop heartbeat, outbox backlog, oldest pending age, dead rows |
| `GET /api/system/info` | none | — | Version + uptime |
| `GET /api/system/public-config` | none | — | Public config (deployment mode, feature flags) |

The Compose `app` healthcheck polls `GET /api/ready` every 30s (5s timeout,
3 retries, 30s start period) — the API leg ONLY. The SPA HTML proof is NOT
part of it: the `web` service carries its own healthcheck
(`curl -fsS http://127.0.0.1:80/healthz`), so `web (healthy)` is the
public-edge + SPA-servable signal (#585). The `web` service depends on the
app health state: `depends_on` holds web startup until `app` is healthy.

```text
healthcheck:
  - marks each container healthy / unhealthy (visible via 'docker compose ps',
    'docker inspect', and Compose UI);
  - gates STARTUP of dependent services: web waits for app healthy
    (#585). Health state does NOT route runtime traffic — once started,
    web routes API requests to app and serves the SPA from its local
    filesystem unconditionally — and does NOT by itself restart
    anything.
```

A healthcheck does **not**, by itself, restart a still-running container.
The `restart: unless-stopped` policy restarts the `app` container only when
its process **exits**. These are independent mechanisms:

```text
healthcheck = marks container health + gates dependent startup
restart     = restarts the container when the process exits, per policy
```

Do not conflate them. A container can be `unhealthy` and still running
(restart policy does not fire); a container that exits is restarted per the
policy regardless of its last health state. To force-restart an unhealthy
container, an operator must `docker compose restart app` (or use an external
watchdog that reads health state and restarts explicitly). The MVP ships no
such watchdog — the runbook documents the manual `docker compose restart`
recovery path.

**Health does not claim `ready` when a required dependency is unusable:**
`/api/system/health` reflects the DB ping, and the outbox loop's `emailStatus`
gates on dead rows + heartbeat staleness. Optional delivery degradation
(`EMAIL_ENABLED=false`) does not falsely break core availability —
`emailStatus.status` correctly reports `disabled` rather than `unavailable`.

---

## 8. Email outbox loop (in-process)

The email outbox delivery loop runs **inside the `app` container** as a
Fastify plugin (`plugins/emailOutboxLoop.ts`, #320 CONVERGE). It is the
**only** consumer of the PostgreSQL `email_outbox` table that identity and
notification flows write into. It reuses the exact poll body of the former
standalone worker (ADR-011): durable outbox, `FOR UPDATE SKIP LOCKED`
claiming, retry/backoff, lock-timeout recovery, at-least-once delivery, and
a PostgreSQL heartbeat — so diagnostics are unchanged.

```bash
# The loop starts automatically with 'docker compose up -d'. Verify.
# Use the native --tail flag (not a pipe) so failure context is preserved.
docker compose --env-file .env.production logs --tail=20 app
# Look for:
#   'resolved default organization'
#   'in-process email outbox loop started' (pollIntervalMs, batchSize,
#    lockTimeoutMs, enabled)

# Inspect the loop heartbeat (admin-only)
curl -s -b "auth-token=<JWT>" http://localhost:${EXAM_PORT:-80}/api/system/diagnostics \
  | jq .emailStatus
# Expected fields: status, enabled, worker.{status,lastPollAt,lastSuccessAt,
#                  lastErrorAt,lastError}, outbox.{pending,processing,
#                  retryWait,sent,dead}, oldestPendingAge,
#                  oldestDuePendingAgeSeconds,
#                  lastSuccessfulDeliveryAt
```

The loop:

- polls every `EMAIL_WORKER_POLL_INTERVAL_MS` (default 5s),
- claims up to `EMAIL_WORKER_BATCH_SIZE` rows atomically
  (`SELECT … FOR UPDATE SKIP LOCKED` + `UPDATE … RETURNING`),
- finalizes each row (markSent / markRetryWait / markDead), all
  ownership-fenced on `locked_by`,
- writes a heartbeat row to `worker_heartbeats` every poll cycle,
- recovers abandoned processing rows at the top of every poll cycle
  (`recoverAbandoned`),
- is supervised: a loop crash (e.g. a database hiccup) is retried after the
  poll interval with an error heartbeat instead of crashing the API,
- shuts down bounded: on SIGTERM the loop stops within
  `EMAIL_WORKER_SHUTDOWN_TIMEOUT_MS` (default 8s); rows still `processing`
  are redelivered via lock-timeout recovery (documented at-least-once).

With `EMAIL_ENABLED=false` (default), `DisabledEmailSender` drains outbox
rows to `sent` status without any network call. This **does not** prove
external mailbox delivery.

### Reading worker liveness vs delivery health

Stdout is **not** a liveness signal for this loop. A `poll cycle completed`
line is emitted only when the cycle processed at least one row, so an
empty-but-healthy queue and a dead loop are indistinguishable in the logs.
The persisted heartbeat (`worker_heartbeats`, one row per process) plus the
`emailStatus` projection above are the liveness signal; there is
deliberately no always-on per-cycle log line (one line per 5s poll would be
≈17,280 lines/day/instance — #1010 reuse decision).

Read the projection as two independent layers:

- **Worker liveness — `emailStatus.worker.status`.** `available` means: a
  heartbeat row exists, `now - worker.lastPollAt <= EMAIL_WORKER_HEARTBEAT_STALE_MS`,
  the row carries a non-null `lastSuccessAt`, and `lastError` is null. Any
  existing row failing one of those reads `degraded`; no row at all reads
  `unknown`.
- **Delivery health — the `outbox` counts plus `lastSuccessfulDeliveryAt`.**
  `worker.lastSuccessAt` is the last **successful poll** stamp, not a
  delivery signal: `processDueEmails` never throws for a single email's
  send failure (failures transition the row to `retry_wait`/`dead` and are
  counted), so `lastSuccessAt` keeps advancing while every send is failing.
  `lastSuccessfulDeliveryAt` is read from the newest `sent` row of the
  requesting organization — with `EMAIL_ENABLED=false` those `sent` rows
  are `DisabledEmailSender` drains, not mailbox deliveries (see above).

Two consequences to read deliberately:

- `outbox.retryWait` growing while `worker.status` is `available` and
  `lastSuccessfulDeliveryAt` stalls ⇒ the worker is alive but sends are
  failing (SMTP-side). Note that the overall `emailStatus.status` stays
  `available` in this state — only `outbox.dead > 0` (retry budget
  exhausted), a degraded/unknown worker flips it to `degraded`.
- Thresholds follow the deployment config, not this page: staleness is
  judged as `now - lastPollAt > EMAIL_WORKER_HEARTBEAT_STALE_MS` (default
  60000 ms) and the cadence is `EMAIL_WORKER_POLL_INTERVAL_MS` (default
  5000 ms), both defined by the settings model. The production Compose
  file forwards each variable with an empty fallback, so the app default
  applies unless the deployment's `.env.production` overrides it.

Field values by scenario (all produced by `buildEmailStatus`,
`apps/api/src/routes/system.ts`):

| Scenario | `status` | `enabled` | `worker.status` | `worker` fields | `outbox` | `lastSuccessfulDeliveryAt` |
| --- | --- | --- | --- | --- | --- | --- |
| Email disabled (`EMAIL_ENABLED=false`) | `disabled` | `false` | `disabled` | all null — the projection short-circuits without reading any row (the loop itself still runs and writes heartbeats; they are simply not read) | all 0 | `null` |
| Bootstrap pending (email enabled, initial organization not bootstrapped yet) | `degraded` | `true` | `degraded` | `lastPollAt` fresh; `lastSuccessAt` `null`; `lastError` = the fixed `bootstrap_pending: initial organization not initialized` label | as stored (typically all 0 on a fresh deploy) | from history, else `null` |
| Healthy, empty queue | `available` | `true` | `available` | `lastPollAt` fresh; `lastSuccessAt` non-null; `lastError` `null` | all 0, or only historical `sent` | newest `sent` row's time, or `null` if none ever sent |
| Stale (loop not polling — process dead or wedged) | `degraded` | `true` | `degraded` | `lastPollAt` older than `EMAIL_WORKER_HEARTBEAT_STALE_MS`; `lastError` reflects the last written cycle (`null` when the last poll succeeded) | as stored — `pending`/`processing` accumulate | as stored |
| No heartbeat row yet (first poll interval after boot) | `degraded` | `true` | `unknown` | all null | as stored | as stored |
| Diagnostics read failed (e.g. the email-status DB read throws) | `unavailable` | `true` | `unknown` | all null | all 0 | `null` |

`unavailable` means the diagnostics read path failed — it is not evidence
about the email loop process itself. The bootstrap-pending heartbeat row is
written every poll interval while the initial organization is missing;
before bootstrap completes there is no admin session to call the API, so
via the API that label is visible only within one poll cycle after
bootstrap completes (direct `psql` on `worker_heartbeats` shows the row
anytime).
The restart path for a stale/unknown worker is §13 ("Stale loop
heartbeat"). Known blind spots of this projection are recorded in §16.

---

## 9. Run scanner

The scanner is **not a separate process**. It runs as in-process Fastify
plugins inside the `app` container:

- `apps/api/src/plugins/heartbeat.ts` — detects disconnected candidates and
  marks their attempts `disrupted`.
- `apps/api/src/plugins/deadlineScanner.ts` — auto-submits attempts whose
  deadline has expired.

Both scanners are `unref()`'d so they do not keep the process alive. They
are single-instance by design (no distributed lock) — the implemented MVP
assumes a single API process.

```bash
# Inspect scanner metrics (admin-only)
curl -s -b "auth-token=<JWT>" http://localhost:${EXAM_PORT:-80}/api/system/diagnostics \
  | jq '.heartbeatStatus, .deadlineScannerStatus'
# Expected: interval, timeout, lastScanAt, disruptedCount / autoSubmitCount
```

Scanner tuning env vars: `HEARTBEAT_SCAN_INTERVAL_MS`,
`HEARTBEAT_TIMEOUT_MS`, `DEADLINE_SCAN_INTERVAL_MS`. Changes require an
`app` container restart (`docker compose restart app`).

---

## 10. Redis (optional profile)

**Redis is OPTIONAL** in the implemented MVP (ADR-001). When enabled it owns
ONE production responsibility: the **shared rate-limit state** (P7 — first
real business adoption). PostgreSQL remains the exam fact authority; Redis
holds only ephemeral coordination state:

- Email delivery queue = PostgreSQL `email_outbox` (frozen by ADR-011).
- Inbox persistence = PostgreSQL `notifications` (frozen by ADR-011).
- Admission queue = in-process / DB-backed (ADR-001).
- Shared rate limiter = Redis when `REDIS_MODE=optional|required` and the
  runtime is `ready`; local in-memory store when Redis is off or
  optional-degraded (per-process best-effort — no strict global N while
  degraded); fail closed (503 `RATE_LIMIT_UNAVAILABLE`) in `required` mode.
- Session/JWT = stateless cookie + JWT (no Redis session store).

The default topology is `web + app + db`. The `redis` Compose
service is gated behind the `redis` profile (P6-010): a bare
`docker compose up` does NOT start it, and the `app` service does NOT
depend on redis health. The API defaults `REDIS_URL` to empty (disabled).
Diagnostics reports `redisStatus.connected=false` when Redis is
unconfigured — this is expected and does not degrade the MVP path.

### Enabling the optional Redis profile

Production Redis MUST be authenticated (P7 review P1-1): the redis
container refuses to start without a non-empty `REDIS_PASSWORD` (startup
guard) and the server runs with `requirepass`. The check lives at
container startup, not Compose expansion, so a bare `docker compose up`
without the profile needs no Redis configuration (P7 review P1). Set both
the password and the authenticated URL:

```bash
# 1. In .env (production):
#    REDIS_PASSWORD=<secret>
#    REDIS_URL=redis://:<same-secret>@redis:6379
#    (URL-encode the password if it contains reserved characters)

# 2. Start the stack with the redis profile:
docker compose --env-file .env.production --profile redis up -d

# 3. Verify all four services:
docker compose --env-file .env.production ps
# Expected: web (healthy, publishes EXAM_PORT), app (healthy),
#           db (healthy), redis (healthy)
```

The `redis` service exists for the optional shared rate limiter and
forward-compatibility with the Phase 2 baseline (ADR-001). Enabling it does
NOT move Inbox or Email queues to Redis — those remain PostgreSQL-backed
(frozen by ADR-011).

Redis becomes `REQUIRED` (`REDIS_MODE=required`) only when a documented,
measured trigger is met (multi-instance, strict global rate limit,
distributed presence, cross-process scanner coordination, persistent
admission queue). **None of these triggers is met by the implemented MVP
subset; `REDIS_MODE=required` is an explicit operator choice for
deployments that need strict shared limits.**

---

## 11. Perform smoke test

After first install:

```bash
# 1. API liveness
curl -s http://localhost:${EXAM_PORT:-80}/api/health

# 2. Public config
curl -s http://localhost:${EXAM_PORT:-80}/api/system/public-config

# 3. Admin login via the web UI (https://exam.your-org.internal/login)
#    Log in with the bootstrapped admin credentials (§5 — never the
#    default-credential dev/test seed).

# 3b. Scripted no-browser login + cookie-transport check (optional): in
#     production every POST must carry the browser-equivalent Origin header —
#     CSRF Origin enforcement rejects other origins with 403
#     CSRF_ORIGIN_REJECTED (browsers send Origin automatically, so the UI
#     path above needs nothing). The value must be the configured
#     CORS_ORIGIN. This check must PROVE the emitted auth cookie is usable
#     under the deployment's transport — "Set-Cookie exists" alone is not
#     enough (a Secure cookie delivered from an http:// canonical origin is
#     discarded by browsers, which is what once broke LAN HTTP login).
ORIGIN='<CORS_ORIGIN value, e.g. http://192.168.1.5>'
curl -s -o /dev/null -w 'HTTP %{http_code}\n' -c /tmp/exam-smoke-jar -X POST \
  "http://localhost:${EXAM_PORT:-80}/api/auth/login" \
  -H 'Content-Type: application/json' \
  -H "Origin: ${ORIGIN}" \
  -d '{"username":"<admin-username>","password":"<strong-password>"}'
#    Expect HTTP 200 and a Set-Cookie: auth-token=... header.
#    Transport check: capture the emitted attributes and compare them with
#    PUBLIC_WEB_ORIGIN —
curl -s -D - -o /dev/null -X POST \
  "http://localhost:${EXAM_PORT:-80}/api/auth/login" \
  -H 'Content-Type: application/json' -H "Origin: ${ORIGIN}" \
  -d '{"username":"<admin-username>","password":"<strong-password>"}' \
  | grep -i 'set-cookie: auth-token'
#      origin is http://...  → the cookie must NOT carry `Secure`
#      origin is https://... → the cookie MUST carry `Secure`
#    Then prove the cookie is actually usable (authenticated roundtrip):
curl -s -b /tmp/exam-smoke-jar \
  "http://localhost:${EXAM_PORT:-80}/api/auth/me"
#    Expect HTTP 200 with the logged-in user's profile JSON (401 means the
#    browser-equivalent cookie flow is broken — do not accept the deployment).

# 4. In the admin console:
#    - Create a Candidate
#    - Create or import a Course
#    - Create or import Questions
#    - Create a timed_window Exam
#    - Enroll the Candidate
#    - Publish and open the Exam

# 5. Candidate logs in via the web UI, takes the exam, submits.
#    Verify objective grading completes and the result is visible.

# 6. Admin publishes manual results.
#    Verify the Candidate sees the Inbox badge, can open the notification,
#    and that it navigates to the authoritative frozen result page.

# 7. (If EMAIL_ENABLED=true) Verify the outbox loop drained the queue:
curl -s -b "auth-token=<JWT>" http://localhost:${EXAM_PORT:-80}/api/system/diagnostics \
  | jq .emailStatus.outbox
#    Expect sent to increase; pending/processing to return to 0.

# 8. Inspect the audit log for the publication event.
```

For the full automated browser suite (Playwright), use the ONE host-native
entry: `pnpm e2e`, which is exactly `bash scripts/e2e/run.sh`
(`package.json`). It is a non-production stack by construction — the
application runs on the host with `APP_MODE=e2e` against the isolated
`exam_e2e*` databases, and Compose supplies only the PostgreSQL/Redis
dependencies. There is no Docker-app-image E2E path (issue #636).
**Never** run E2E against the production database.

### Production transport rehearsal (browser-visible)

The e2e stack above runs `APP_MODE=e2e` on `http://localhost`, which is a
browser secure context — it cannot see transport regressions (a `Secure`
auth cookie is discarded by browsers on plain-HTTP NON-localhost origins).
The ONE browser-level production check lives in
`apps/e2e/e2e/production-lan-http.spec.ts` and runs against a real
production Compose stack rehearsed from this checkout (source build):

```bash
docker build --target runner -t exam-local:dev .
docker build --target web-runner -t exam-local:web-dev .
# .env.production: EXAM_IMAGE=exam-local:dev EXAM_WEB_IMAGE=exam-local:web-dev
#   EXAM_PORT=<free port, e.g. 18080>
#   CORS_ORIGIN=http://exam.test:18080
#   PUBLIC_WEB_ORIGIN=http://exam.test:18080   (http scheme = LAN HTTP mode)
#   LAUNCHPAD_SETUP_TOKEN=<token>
#   EXAM_DATA_ROOT="${TMPDIR:-/tmp}/exam-prod-rehearsal"
docker compose --env-file .env.production -f docker-compose.yml up -d

E2E_BASE_URL=http://exam.test:18080 \
E2E_HOST_MAP=exam.test=127.0.0.1 \
E2E_PROD_LAUNCHPAD_TOKEN=<token> \
E2E_TRACE=1 \
pnpm --filter @exam/e2e exec playwright test production-lan-http --trace retain-on-failure
```

`E2E_HOST_MAP` maps the non-localhost canonical origin to the loopback
inside the BROWSER only — so the cookie policy sees the real thing (an
`http://exam.test` origin is NOT a secure context) while the stack stays
on the local machine. The spec asserts the persisted cookie state
(non-`Secure`, `HttpOnly`, `SameSite=Strict`) and a real authenticated
roundtrip; failure artifacts land in `apps/e2e/test-results/`.
CI runs this same rehearsal on every PR as the
`production-transport-regression` workflow job — the regular E2E shards
cannot run this spec (they are `APP_MODE=e2e` on `http://localhost`, a
browser secure context), so this job is the only automated browser-level
transport gate.

### Release artifact evidence

The production smoke above validates deployment and selected business
workflows. It is NOT certification of the full browser suite, production
security policy, upgrade, or platform — and it must not be presented as
such. When recording acceptance against a released image, identify the
complete artifact identity; a Git tag or source SHA alone is NOT image
identity:

- the source SHA and the Git release tag;
- the image tags AND the actual digests of BOTH `EXAM_IMAGE` and
  `EXAM_WEB_IMAGE` (the release workflow records tags + digest + source per
  image in its step summary);
- the platform (published images are `linux/amd64`);
- the Compose/ingress configuration used for acceptance.

Rebuilding the same source SHA produces different image digests (no
reproducible-build guarantee), so acceptance of one digest pair never
transfers to a rebuild at the same tag or SHA.

---

## 12. Normal shutdown

```bash
# Graceful shutdown: SIGTERM is propagated to each container.
docker compose --env-file .env.production stop    # stops containers without removing them
# or
docker compose --env-file .env.production down    # stops and removes containers (keeps data)
# or
docker compose --env-file .env.production down -v # with bind mounts there are no named
                       # volumes, so -v removes NOTHING extra — data under
                       # ./data/* (PGDATA, Redis dir, backup spools) is
                       # retained either way. Deleting data is an explicit
                       # rm — see upgrade-and-uninstall.md §3.2.
```

Graceful shutdown behavior (#351 budget contract, extended by #1055):

```text
app container (SIGTERM, stop_grace_period: 45s):
  - auditWrites.stopAccepting() (no new audit writes accepted)
  - app.close() runs onClose hooks serially in reverse registration order:
    - every background loop hook (operability monitor, email outbox,
      client-event retention, deadline scanner, heartbeat) stops within ONE
      shared 8s window; an in-flight tick still blocked on the DB past the
      window is abandoned and its transaction settles under its own owner.
      The email loop's own bound is the smaller of
      EMAIL_WORKER_SHUTDOWN_TIMEOUT_MS (default 8s) and the remaining
      window; abandoned queue rows redeliver via lock-timeout recovery
    - sender / redis close
    - in-flight audit writes drain (10s timeout, best-effort, overlapping)
    - DB pool released (sql.end, 10s timeout; destroys connections still
      blocked in a query)
  - whole-shutdown worst case: 8s (shared loop window) + 10s + 10s + 2s
    (bounded exit assist) = 30s < stop_grace_period 45s
  - exit is then NATURAL on the clean path; if work abandoned by the
    bounded shutdown (the in-flight send or a blocked loop tick) still
    holds the event loop, a bounded assist (2s) logs the remaining owners
    and exits with the settled code — never a Docker SIGKILL
  - any processing row left behind is recovered by the next app start
    via recoverAbandoned after EMAIL_WORKER_LOCK_TIMEOUT_MS (default 300s)
```

A container exit code of **137 after `docker stop` is a FAILURE**, not
normal: it means Docker SIGKILLed the app because graceful shutdown
exceeded the grace period (budget regression — raise `stop_grace_period` if
any component budget grows).

---

## 13. Restart / recovery

```bash
# Restart a single service
docker compose --env-file .env.production restart app
docker compose --env-file .env.production restart db
docker compose --env-file .env.production restart redis       # optional profile; not started by default
                                    # (P6-010 / ADR-001)

# Stuck Email processing recovery
# The outbox loop recovers abandoned rows at the top of every poll cycle
# after EMAIL_WORKER_LOCK_TIMEOUT_MS (default 300s). To force immediate
# recovery, restart the app:
docker compose --env-file .env.production restart app

# Dead email summary (Host Operator with database access). $POSTGRES_USER / $POSTGRES_DB
# are expanded INSIDE the db container (postgres image env), not by the
# host shell — wrap in sh -c.
# Column notes: there is NO last_attempt_at column. updated_at is the
# row-update time — every state transition (claim / markSent / markRetryWait
# / markDead / abandoned-lock recovery) rewrites it, so on a dead row it
# holds the markDead time (the final failed attempt's finalization), not a
# dedicated last-attempt clock. next_attempt_at is NULL on terminal rows
# (sent/dead) — it schedules retries and is NOT a last-attempt timestamp.
# attempt_count >= max_attempts indicates that the retry budget is exhausted.
docker compose --env-file .env.production exec db sh -c \
  'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT id, attempt_count, max_attempts, created_at, updated_at FROM email_outbox WHERE status = '\''dead'\'' ORDER BY created_at DESC LIMIT 100;"'

# Replay a dead email (advanced — inspect the selected row first)
# Restrict any recipient, subject or last_error inspection to that row and
# the authorized host session. Historical last_error values may be raw text.
# ⚠️  This re-attempts delivery. Confirm the recipient and content first.
# The UPDATE does not write updated_at: after a replay the column keeps the
# dead-letter time until the loop's claim rewrites it. next_attempt_at=now()
# makes the row immediately due (a pending row is due when next_attempt_at
# is NULL or in the past).
docker compose --env-file .env.production exec db sh -c \
  'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "UPDATE email_outbox SET status='\''pending'\'', locked_at=NULL, locked_by=NULL, next_attempt_at=now(), last_error=NULL WHERE id = '\''<UUID>'\'';"'

# Stale loop heartbeat
# /api/system/diagnostics emailStatus.worker.status=degraded when
# now - last_poll_at > EMAIL_WORKER_HEARTBEAT_STALE_MS (default 60s).
# Restart the app:
docker compose --env-file .env.production restart app

# Failed migration. Use the native --tail flag instead of a pipe so failure
# context is preserved.
docker compose --env-file .env.production logs --tail=100 app
# Re-running migrate is idempotent:
docker compose --env-file .env.production exec app node dist/scripts/migrate.js
# If schema is corrupted, restore from backup (§17 backup/restore) and
# re-run migrate.

# Admin password reset
docker compose --env-file .env.production exec app node dist/scripts/reset-admin-password.js

# Candidate interrupted attempt
# REC-I3 implements direct-entry candidate restore: the Web client calls the
# explicit restore command and reloads the authoritative take snapshot.
# ADR-013 recovery policy is implemented: strict is the default and
# bounded_grace follows the frozen caps. Admin operator time grants are a
# separate audited command; use the Dashboard action only when the Attempt's
# frozen policy is operator_incident.

# Log / requestId investigation
docker compose --env-file .env.production logs app | jq 'select(.reqId == "<REQ_ID>")'
```

---

## 14. Log and diagnostics lookup

All logs are pino JSON to stdout. Every request log carries `reqId`. The
API redacts sensitive fields via a `REDACT_CONFIG`; SMTP passwords are
additionally scrubbed by `sanitizeEmailError`.

```bash
# Tail all services
docker compose --env-file .env.production logs -f

# Filter by service
docker compose --env-file .env.production logs -f app

# Filter by the server-issued UUIDv4 from an error envelope (replace this example).
# Historical logs may still contain Fastify's old req-<base36> IDs.
docker compose --env-file .env.production logs app | jq 'select(.reqId == "550e8400-e29b-41d4-a716-446655440000")'

# Filter by log level
docker compose --env-file .env.production logs app | jq 'select(.level >= 40)'   # warn and above

# Live diagnostics (admin-only)
watch -n 5 'curl -s -b "auth-token=<JWT>"
  http://localhost:${EXAM_PORT:-80}/api/system/diagnostics | jq'
```

Diagnostic fields (see `GET /api/system/diagnostics`):

```text
version, uptime
dbLatency                         — PostgreSQL ping latency
redisStatus.{connected,latencyMs} — conditional on Redis being configured
heartbeatStatus                   — in-process heartbeat scanner metrics
deadlineScannerStatus             — in-process deadline scanner metrics
emailStatus.status                — overall: available / degraded / disabled
emailStatus.worker                — worker heartbeat (last_poll_at, last_success_at,
                                    last_error_at, last_error)
emailStatus.outbox                — pending / processing / retry_wait / sent / dead
emailStatus.oldestDuePendingAgeSeconds — age of the oldest DUE pending row in
                                    whole seconds (floor); on a successful
                                    read, null = no row is due (a
                                    future-scheduled row may still exist —
                                    null is not an empty backlog); null also
                                    when email is disabled or the read failed
                                    (emailStatus.status tells which)
emailStatus.oldestPendingAge      — deprecated: identical value from the same
                                    query during the compatibility window
                                    (safe only for clients that tolerate
                                    additional fields — the schema pins
                                    additionalProperties: false, so strict
                                    validators must update their schema
                                    first); removed once no consumer reads it
emailStatus.lastSuccessfulDeliveryAt — timestamp, or null
config                            — heartbeatInterval / heartbeatTimeout / deadlineScanInterval
```

---

## 15. Upgrade checklist

> **Canonical lifecycle guide:** see
> [`upgrade-and-uninstall.md`](./upgrade-and-uninstall.md) — supported
> path, version-skipping policy, rollback contract, and the uninstall
> guide (preserve vs. full removal) live there, with the executable
> evidence suite. The checklist below is the operator's short form.

```text
[ ] Read CHANGELOG / release notes for breaking changes (version-skip
    restrictions / db major bumps are always announced there).
[ ] Back up the database: ./scripts/db-backup.sh backup <path>.dump
[ ] ADR-023 deployments only: if the five backup-evidence tables hold
    rows, complete the preservation gate (upgrade-and-uninstall.md §2.7)
    BEFORE `up -d` — otherwise the app intentionally fails to start on
    migration 0045's evidence-preservation gate.
[ ] Pull the new code: git pull.
[ ] Run pnpm verify:static locally.
[ ] Re-pin the images: .env.production EXAM_IMAGE / EXAM_WEB_IMAGE follow
    .release-version on the next `node scripts/init-production-env.mjs` run
    (canonical ghcr.io/jnhu76/exam{,-web}:vX.Y.Z pins are re-derived;
    explicit mirror values must be updated by hand), then pull both:
    docker compose --env-file .env.production pull.
[ ] docker compose --env-file .env.production up -d (migrate runs on app start).
[ ] Watch migration logs: docker compose --env-file .env.production logs app
    | grep -i migrat.
[ ] Verify /api/health and /api/system/health; log in as an existing Admin;
    open a candidate + a recent result.
[ ] Rollback (if needed): restore the pre-upgrade backup + redeploy the
    previous image tags (upgrade-and-uninstall.md §2.5 — canonical
    EXAM_IMAGE / EXAM_WEB_IMAGE pins follow .release-version on the next
    init-production-env run, so edit .env.production AFTER it, or pin by digest).
```

Migrations are forward-only by default. drizzle-kit does not auto-generate
down migrations. Rollback is via DB restore from backup.

---

## 16. Known limitations

See `docs/archive/audits/P6-MVP-READY-REALITY-AUDIT.md` §23 (accepted limitations)
and §24 (deferred capabilities). Highlights:

```text
- Frontend candidate disrupted-recovery UI IS productized (REC-I3, PR #219):
  self-service restore from the `canResume` snapshot capability, with
  restoring/failed/retry states and authoritative snapshot reload. The
  Admin operator time-grant action is also productized (REC-I4-I3B2): it uses
  an Attempt-scoped API with a frozen operation ID and authoritative refresh.
  The Admin and Proctor Recovery Centers are productized (`/admin/recovery`,
  `/admin/proctor/recovery`), and the REC-I6 incident authority is live
  (J3/J4/#303/#304; see `docs/contracts/admin-recovery-center.md` §13.1 for
  the current projection semantics). Proctor time grants remain Admin-only by
  design (ADR-015 §13). (Older P6-era docs list recovery as not-productized —
  that predates REC-I3 / REC-I4-I3B2.)
- Multi-instance deployment is NOT supported (the in-process scanners assume
  a single API owner).
- Email liveness diagnostics reuse the persisted `worker_heartbeats` row and
  the `emailStatus` projection only — no always-on per-cycle log (#1010; a
  `poll cycle completed` line only appears when a cycle processed ≥1 row).
  Known blind spots of that projection (see §8 for the field semantics):
  1. A single failed poll cycle overwrites the heartbeat's `lastSuccessAt`
     with `null` (the error heartbeat replaces the previous stamp). If the
     process dies right after, the stored row cannot distinguish "succeeded
     before" from "never succeeded" — read `lastErrorAt` next to
     `lastSuccessAt` (a non-null `lastErrorAt` marks the last written cycle
     as the failing one).
  2. The standalone worker (`apps/api/src/workers/emailDeliveryWorker.ts`
     — an escape hatch, not the production topology) stamps a successful
     poll at cycle START, so the just-written row is born aged by the poll
     duration: a full batch of sends each burning one 10s SMTP timeout
     (batch default 20) already exceeds the default 60s staleness threshold
     and reads `degraded` while the worker is still working. The in-process
     loop stamps at poll completion, so a written row is fresh (during a
     long poll both hosts' rows age, but only the standalone row is born
     stale). Thresholds follow the deployment config (§8).
  3. The projection reads the single newest heartbeat row per worker name
     (`ORDER BY last_poll_at DESC LIMIT 1`), so a fresh row from one
     instance masks a stalled/erroring row from another; in the supported
     single-instance deployment this is the restart window (each process
     start mints a new instance id whose fresh row wins). The same
     latest-row semantics also means deleting the newest row (e.g. a
     degraded instance's error row) makes the read flip to the
     next-newest row — the deletion itself fabricates recovery.
- Timing modes: `timed_window`, `deadline`, and `untimed` are implemented
  (#291 Phase A); `timed_sync` remains NOT ACTIVATED pending the B2 product
  decision (the mode core and the admission runtime exist — see
  `docs/contracts/exam-policy-authority.md` §4).
- Queue admission (requireQueue + batchSize + batchInterval) is SUPPORTED via
  the #292 durable admission runtime: fail-closed start gate, restart-safe
  durable `exam_admissions` rows, atomic membership consume.
- IP/CIDR exam restrictions, device binding, single-session enforcement NOT implemented.
- multiTenant / SuperAdmin / organizationSlug login NOT implemented (Phase 4).
- pass-to-proceed API / service tokens / API keys / webhooks NOT implemented (Phase 4).
- Staff invitation / Email password reset / account lifecycle are implemented
  (#297); additional account-recovery surfaces are not.
- NotificationType values: `result_published` and `exam_assigned` are
  implemented; further operational events (schedule change, cancellation,
  grading assignment, announcements) are NOT implemented and require separate
  evidence (P5-N2 future).
- Email bodies render through per-flow pure zh-CN renderer functions (#300);
  a generic template engine and multi-locale backend i18n are NOT implemented
  (by design — see ADR-011 §24).
- Generic final-answer submit barrier — ADR-008 Option D (answer-type-independent) NOT implemented and NOT planned: #302 closed not_planned / superseded (normal-submit correctness is owned by the pre-submit flush plus the server-side locked submit/freeze path). The separate Exam 2.0 confirmation-barrier work (#1173, OPEN) is tracked independently.
- Live backup validation (pg_dump/restore) was not executed in the P6 audit;
  this runbook documents the supported procedure. Validate on first
  production deploy.
```

---

## 17. Backup / restore (canonical: `pg_dump` / `pg_restore`)

Authoritative state is the PostgreSQL data directory under
`${EXAM_DATA_ROOT:-./data}/postgres` (a host bind mount). **Host persistence
is not backup** — a copy on the same failing disk is a weak local copy, not
disaster recovery.

The ONE supported mechanism is a custom-format dump (`pg_dump -Fc`) restored
with `pg_restore`, wrapped by the operator tool `scripts/db-backup.sh`
(runs against the production stack; DB identity is resolved from the running
db container, not re-parsed from the env file):

```bash
# Backup (online — PostgreSQL stays up; the app may keep running):
./scripts/db-backup.sh backup /mnt/nas/exam-$(date +%Y%m%d).dump

# Restore (typed confirmation; stops the app, DROP + CREATE from template0,
# pg_restore, restarts the app, waits for health):
./scripts/db-backup.sh restore /mnt/nas/exam-20260926.dump
```

Schedule backups with cron/systemd on the Docker host and copy the dumps
off-host; retention is operator policy. The platform ships no backup
scheduler, catalog, or retention engine, and no filesystem-level, physical
(`pg_basebackup`), or WAL-archive/PITR mechanism.

### 17.1 Operator obligations (retained; ADR-023)

The product no longer owns backup evidence, RPO/RTO projection, or an
ops-policy record (ADR-023 removed the backup-evidence subsystem and PR-C
dropped its tables). The following obligations stay with the operator and
have no product representation — record the deployment's profile and the
drill/audit trail in the operator's own documentation:

- **Scheduling & retention**: backup cadence, off-host copy destination, and
  the retention horizon are operator decisions, enforced by host tooling.
- **Recovery verification**: verification means an **actual restore into a
  scratch database** using the isolated one-off container drill (§17.2) —
  `pg_dump` exit 0 or dump-file existence alone proves nothing.
  `db-backup.sh restore` is **not** a drill tool: it resolves its target
  from the running production db container and DROP + CREATEs that
  production database (`scripts/db-backup.sh` is production-stack-bound by
  design and has no disposable-target mode), so running it "as a drill"
  destroys production data. Database-level and application-level restore
  acceptance are separate checks with separate evidence lines (§17.2);
  neither implies the other.
- **Recurring restore drills**: run the §17.2 drill on a cadence the
  deployment profile commits to (the operator sets the cadence; the
  product neither stores nor renders it).
- **Profile record**: write down the deployment's RPO, RTO, retention
  horizon, and drill cadence, and measure the drills against that record.
- **Evidence honesty**: historical backup/restore evidence must not be
  rendered greener than reality; absence of a recent verified drill is
  reported as such in operator documentation, not silently elided.
- **Scope of this program**: only the PostgreSQL database path is documented
  (§17). Attachments, deployment settings files, and release/version
  metadata have no deployment-side backup documentation — a known host-side
  gap, outside product scope, for the operator's own profile record.

### 17.2 Restore drill — isolated one-off container

The drill restores a dump into a throwaway PostgreSQL container that has no
connection to the production stack, runs database-level acceptance against
it, then destroys the container. The script is **fail-closed**: any
failing step — container startup, readiness, `pg_restore`, acceptance
SQL, or a negative control — aborts with a nonzero exit before anything
can be recorded as verified. Cleanup is **ownership-scoped**: a run may
remove only the container that this exact run successfully created. The
EXIT trap deletes by container ID (from a run-private cidfile written by
Docker itself at creation) and only after verifying that ID still names
this run's container — a name collision with a preexisting container
makes `docker run` fail before anything is registered as created, so the
preexisting container is never touched. A drill that cannot fail proves
nothing: before trusting an operator adaptation of this procedure, run it
once against a known-bad dump (a truncated or corrupted copy) and confirm
it refuses to report success, and once against a name collision and
confirm the preexisting container survives.

Isolation is enforced by the boundary itself, not by after-the-fact
checks: the drill container shares no network, volume, env file, or
compose project with the production stack, publishes no ports, and every
command targets it by name through its local socket. Two scripted
negative controls are tripwires on top of that boundary; both must stay
in any operator adaptation of this procedure:

1. **In-target identity assertion** — before any `pg_restore`, assert
   `SELECT current_database()` in the drill target equals `exam_drill`.
   If the drill is ever rerouted to the production db container (e.g.
   "simplified" into `docker compose exec db …`), the assertion fails and
   the drill aborts before writing anything.
2. **Production canary, before and after** — a read-only fingerprint of
   the production database taken before the drill and re-checked after
   the drill must be identical. This is a **limited detection signal,
   not a proof that production was untouched** — equal counts do not
   exclude writes that leave the counted values unchanged; the actual
   guarantee is the container/connection/storage boundary above. The
   canary catches gross accidents: a drill that restored over production
   resets it to dump-time values and fails here. On a system taking
   writes during the drill this check fails conservatively — rerun the
   canary pair in a quiet window rather than weakening the check.

```bash
DUMP=/mnt/nas/exam-20261025.dump            # the dump under test
PROD="docker compose --env-file .env.production -f docker-compose.yml"

# --- fail-closed harness: any failing step aborts before a pass can be
#     recorded, and ONLY resources this exact run created are removed on
#     the way out (paste and run the block as a whole, in bash)
set -Eeuo pipefail

# Run identity: seconds-resolution names collide (two drills in one
# second, or a leftover container from a killed run); add the PID and a
# random nonce so this run's name is effectively unique.
RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)-$$-$(od -An -N4 -tx4 /dev/urandom | tr -d ' \n')"
DRILL="exam-drill-$RUN_ID"                  # throwaway container name
RUN_DIR="$(mktemp -d "${TMPDIR:-/tmp}/exam-drill.XXXXXX")"  # this run's private dir
CIDFILE="$RUN_DIR/container.cid"            # Docker writes the ID on creation

# OWNERSHIP cleanup: delete by container ID, only what this run created,
# only if that ID still names this run's container. The cidfile IS the
# ownership registration: it lives in a directory freshly mktemp'd for
# this run (so it can never be another run's stale file) and Docker writes
# it only when THIS `docker run` created a container — including the window
# where the container exists but `docker run` has not returned yet. No
# cidfile (e.g. a name-collision failure, where creation never happened)
# means nothing is removed, so a same-named preexisting container is never
# a deletion target.
cleanup() {
  if [ -s "$CIDFILE" ]; then
    CID="$(cat "$CIDFILE")"
    NAME_NOW="$(docker inspect -f '{{.Name}}' "$CID" 2>/dev/null || true)"
    if [ -z "$NAME_NOW" ]; then
      : # already gone (an --rm container that exited was reaped) — nothing to do
    elif [ "$NAME_NOW" = "/$DRILL" ]; then
      docker rm -fv "$CID" >/dev/null 2>&1 || true
    else
      echo "REFUSE: container $CID is not this run's ($DRILL) — NOT removing" >&2
    fi
  fi
  rm -rf "$RUN_DIR"
}
trap cleanup EXIT
# Make SIGINT/SIGTERM run the EXIT trap (instead of killing the shell
# outright and leaking the drill container).
trap 'exit 130' INT
trap 'exit 143' TERM

# --- negative control 2a: production canary BEFORE the drill (read-only)
DRILL_PGUSER="$($PROD exec -T db printenv POSTGRES_USER < /dev/null)"
DRILL_PGDB="$($PROD exec -T db printenv POSTGRES_DB < /dev/null)"
canary() {
  $PROD exec -T db psql -U "$DRILL_PGUSER" -d "$DRILL_PGDB" -tAc \
    "SELECT count(*) FROM users"
  $PROD exec -T db psql -U "$DRILL_PGUSER" -d "$DRILL_PGDB" -tAc \
    "SELECT count(*) FROM exams"
  $PROD exec -T db psql -U "$DRILL_PGUSER" -d "$DRILL_PGDB" -tAc \
    "SELECT max(id) FROM audit_logs"
}
canary > "$RUN_DIR/canary-before.txt"

# --- start the isolated one-off container (no shared network, volume,
#     env file, or compose project with the production stack; the image
#     refuses to boot without POSTGRES_PASSWORD — throwaway value, the
#     container publishes no ports and all drill commands run via its
#     local socket). --cidfile has Docker itself record the container ID:
#     once `docker run` has created the container, the ID is on disk even
#     if the shell is interrupted before it regains control — so cleanup
#     (keyed on the cidfile, not on shell bookkeeping) still owns the
#     container.
docker run --rm -d --name "$DRILL" --cidfile "$CIDFILE" \
  -e POSTGRES_PASSWORD=drill-disposable postgres:18.4-bookworm
# Wait for the SECOND "ready to accept connections" log line: the image's
# first-boot entrypoint starts a temporary initdb server that also accepts
# connections before shutting down — a pg_isready loop alone can race that
# window and fail on the socket gap. The wait is bounded and watches the
# container state: a container that exits during startup (bad image,
# entrypoint crash) or never becomes ready is an abort, not a hang.
deadline=$((SECONDS + 120))
until [ "$(docker logs "$DRILL" 2>&1 | grep -c \
  'database system is ready to accept connections')" -ge 2 ]; do
  if ! docker inspect -f '{{.State.Running}}' "$DRILL" 2>/dev/null \
      | grep -q true; then
    # --rm has already reaped the exited container, so its logs are gone;
    # to diagnose a startup crash, rerun `docker run` without --rm.
    echo "ABORT: drill container exited during startup (logs not kept by --rm)" >&2
    exit 1
  fi
  if [ "$SECONDS" -ge "$deadline" ]; then
    echo "ABORT: drill container not ready within 120s" >&2
    exit 1
  fi
  sleep 1
done
docker exec "$DRILL" createdb -U postgres exam_drill

# --- negative control 1: identity assertion BEFORE any restore
[ "$(docker exec "$DRILL" psql -U postgres -d exam_drill -tAc \
     'SELECT current_database()')" = "exam_drill" ] || {
  echo "ABORT: drill target is not exam_drill — isolation broken"
  exit 1
}

# --- restore (stdin restore mirrors db-backup.sh; parallel restore -j>1
#     would need the dump as a real file inside the container). A corrupt
#     or truncated dump fails here and the drill aborts — nonzero exit,
#     container removed by the trap, nothing recorded as verified.
if ! docker exec -i "$DRILL" pg_restore -U postgres --no-owner -d exam_drill \
  < "$DUMP"; then
  echo "DRILL FAILED: pg_restore rejected the dump (corrupt, truncated, or not a custom-format archive?)" >&2
  exit 1
fi

# --- database-level acceptance (ON_ERROR_STOP + set -e: a failing query
#     aborts the drill instead of printing an empty result)
docker exec "$DRILL" psql -U postgres -d exam_drill -v ON_ERROR_STOP=1 -tAc \
  "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public'"
docker exec "$DRILL" psql -U postgres -d exam_drill -v ON_ERROR_STOP=1 -tAc \
  "SELECT count(*) FROM users"
docker exec "$DRILL" psql -U postgres -d exam_drill -v ON_ERROR_STOP=1 -tAc \
  "SELECT count(*) FROM exam_attempts"
docker exec "$DRILL" psql -U postgres -d exam_drill -v ON_ERROR_STOP=1 -tAc \
  "SELECT count(*) FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND contype = 'f'"

# (The §2.7 ADR-023 upgrade gate inserts its evidence-preservation
#  manifest capture + compare here, before the run ends.)

# --- teardown is the EXIT trap: the single ownership-checked removal
#     path above also removes the anonymous data volume and is idempotent
#     on failure paths — there is deliberately no second, by-name `docker rm`.

# --- negative control 2b: production canary AFTER the drill — identical
canary > "$RUN_DIR/canary-after.txt"
diff "$RUN_DIR/canary-before.txt" "$RUN_DIR/canary-after.txt" || {
  echo "ABORT: production canary changed — the drill touched production"
  exit 1
}
```

Acceptance is recorded as two separate evidence lines; a pass on one line
must never be recorded as the other. A drill that aborted at any step —
container startup, readiness timeout, `pg_restore`, an acceptance query,
or a negative control — is recorded as **FAILED with the failing step**;
the abort message and nonzero exit are the failure evidence, and the run
must not be softened into a partial pass.

- **Database-level acceptance (every drill)**: `pg_restore` exit 0; the
  restored `public` schema contains the table set of the release the dump
  came from; the foreign-key count matches that release's schema;
  spot-check tables (`users`, `exam_attempts`) hold the row counts
  expected at dump time. `pg_restore` warnings about ownership or ACLs
  are normal with `--no-owner`; errors are not.
- **Application-level acceptance (separate, heavier, optional per
  drill)**: start a throwaway app instance pointed at a drill-restored
  copy — never the production app, and never a `DATABASE_URL` that names
  the production database — and verify application startup, the
  healthcheck (`/api/health`), and one critical business invariant (e.g.
  an admin login against restored credentials, or an exam-attempt
  read-back). A dump taken before a schema-changing release restores to
  that release's schema; verifying an old dump with a newer app means
  letting the throwaway instance migrate forward deliberately, and
  recording that the acceptance covered the migrated state, not the
  dumped state.

Notes:

- Match the drill image's major version to the production server
  (`postgres:18.4-bookworm` in the shipped `docker-compose.yml`); a newer
  major "restores" through an unsupported in-place upgrade and proves
  less.
- The drill reads no production secrets beyond the compose-level env the
  canary queries already require; the dump file is its only data input.
