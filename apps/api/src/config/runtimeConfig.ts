/**
 * Centralized runtime configuration — policy facade (#370).
 *
 * Primitive env parsing, defaults, and requiredness are owned by
 * `./settings.ts` (the ONE application semantic settings model). This
 * module layers the cross-field and runtime-mode POLICY on top of the
 * resolved primitives and assembles the frozen {@link AppRuntimeConfig}:
 *
 *   process.env → resolveSettings() → primitive typed settings
 *               → runtime policy (this file) → AppRuntimeConfig
 *
 * Policy that lives here (NOT in settings — it must stay primitive):
 *   - API bind-port ownership switch (APP_PORT vs DEV_API_PORT by mode);
 *   - CORS_ORIGIN / PUBLIC_WEB_ORIGIN dev defaults derived from VITE_PORT
 *     (dependent defaults) and the CORS comma-list split;
 *   - heartbeat divisibility + DEADLINE_SCAN_INTERVAL_MS ← scan interval;
 *   - REDIS mode ⇄ URL relation;
 *   - EMAIL_TRANSPORT=smtp ⇒ SMTP_HOST required, and the test-like hard
 *     guard forcing smtp → fake;
 *   - email worker lease-sanity inequality;
 *   - DATABASE_URL / APP_MODE resolution — delegated to the @exam/db deep
 *     module, never re-implemented here.
 *
 * Design rules (Phase 1.7 CONFIG-BASELINE):
 * - Only infrastructure + mode config lives here.
 * - Business rules, RBAC matrices, and per-route settings are NOT config.
 * - APP_MODE is the authoritative run-mode; NODE_ENV is a fallback/build signal.
 * - production must fail fast on missing JWT_SECRET / DATABASE_URL / CORS_ORIGIN
 *   (error precedence pinned by tests: DATABASE_URL before JWT_SECRET, which
 *   is why the delegated DB resolution runs before resolveSettings).
 */

import {
  parseAppMode as parseAppModeCore,
  resolveDatabaseUrl as resolveDatabaseUrlCore,
  type AppMode as AppModeCore,
} from "@exam/db";
import { RuntimeConfigError } from "@exam/domain";
import ipaddr from "ipaddr.js";
import { resolveSettings, type ResolvedSettings } from "./settings.js";
import { API_REFERENCE_UI_PATH } from "../openapi/docsPaths.js";

// AppMode is sourced from the single-source resolver in @exam/db. Re-exported
// here for backward compatibility with existing importers.
export type AppMode = AppModeCore;
export type AppEnv = "development" | "test" | "production";

/**
 * Runtime deployment mode.
 *
 * The current deployment contract is single-tenant: one internal default
 * organization, no tenant switcher, no SuperAdmin product path. `multiTenant`
 * remains a future platformization capability and is NOT a runnable mode;
 * setting `DEPLOYMENT_MODE=multiTenant` fails fast at startup.
 */
export type DeploymentMode = "singleTenant";

export interface ApiReferenceConfig {
  enabled: boolean;
  uiPath: string;
  staticCSP: boolean;
}

export interface TenancyConfig {
  mode: DeploymentMode;
  defaultTenantSlug: string;
  exposeTenantSwitcher: boolean;
  exposeSuperAdmin: boolean;
}

export interface AuthConfig {
  exposeSuperAdmin: boolean;
}

export interface RateLimitConfig {
  enabled: boolean;
  max: number;
  timeWindow: number;
}

/**
 * Bounded trusted-proxy model (#546): the CIDRs whose sockets may rewrite
 * the client identity (`X-Forwarded-For`). Empty list ⇒ `trustProxy: false`
 * — `request.ip` stays the kernel socket peer and forwarding headers are
 * ignored. This feeds the single Fastify `request.ip` derivation consumed
 * by the rate limiter and the audit trail.
 */
export interface TrustedProxyConfig {
  cidrs: string[];
}

export interface SecurityConfig {
  cspEnabled: boolean;
}

/**
 * Runtime timezone config (display/log/diagnostics only — NOT a business-time
 * authority). ADR-006: APP_TIMEZONE does not change instant-comparison
 * semantics; openAt/closeAt/deadlineAt are absolute instants.
 */
export interface TimezoneConfig {
  timezone: string;
}

export interface DatabaseConfig {
  url: string;
  /**
   * #1109 bounded-failure budget for the DB dependency. The values come from
   * the `DB_*` settings leaves and are passed to `createPostgresDatabase`;
   * the enforcement mechanism (driver `connect_timeout`, server-side
   * `statement_timeout` startup parameter, client-side dispatch deadline)
   * lives in @exam/db. Every outage family fails within these budgets —
   * see docs/contracts/observability.md §DB timeout budgets.
   */
  connectTimeoutMs: number;
  statementTimeoutMs: number;
  queryDeadlineMs: number;
}

/**
 * Redis runtime mode (P7 — Redis first real adoption).
 *
 * - `off`: Redis client is never created; the rate limiter uses the local
 *   in-memory store; diagnostics report `disabled`. Preserves pre-P7
 *   behavior for deployments without Redis.
 * - `optional`: Redis is used when healthy (shared rate limiting); when
 *   unavailable the app keeps running and rate limiting degrades to the
 *   local store. Startup never hangs and never crashes on Redis loss.
 * - `required`: Redis must be reachable within the bounded startup window;
 *   otherwise startup fails deterministically. At runtime, Redis loss makes
 *   affected requests fail closed (503 RATE_LIMIT_UNAVAILABLE) — never a
 *   silent switch to local counters.
 */
export type RedisMode = "off" | "optional" | "required";

export interface RedisConfig {
  mode: RedisMode;
  url: string | null;
  keyPrefix: string;
  /** Bounded TCP connect timeout (ms). */
  connectTimeoutMs: number;
  /** Bounded per-command timeout (ms) — a slow Redis must not hang requests. */
  commandTimeoutMs: number;
  /** Bounded startup window (ms) for optional/required readiness. */
  startupTimeoutMs: number;
}

export interface AuthSecretConfig {
  jwtSecret: string;
}

export interface CorsConfig {
  origin: string | string[];
}

/**
 * Public web origin used to build absolute URLs in server-generated content
 * `PUBLIC_WEB_ORIGIN` combined with a validated site-relative
 * path. Consumers include the identity one-time links (invitation
 * acceptance, password reset) and the grade_notification Email renderer,
 * which produces a link back to the candidate result page.
 *
 * Validated at boot to an absolute origin (scheme + host[+port], no path).
 * Defaults in non-production to `http://localhost:${VITE_PORT}` (VITE_PORT
 * owns the dev web port; default 5173) so a bare dev run still works;
 * production requires the env var (fail-fast).
 *
 * This is ALSO the single transport-policy authority: {@link isSecure} is
 * derived from the canonical origin's scheme and decides every
 * HTTPS-specific behavior (auth-cookie `Secure`, HSTS,
 * `upgrade-insecure-requests`). TLS is an ingress/deployment property —
 * APP_MODE never implies HTTPS, so `APP_MODE=production` supports both
 * HTTP and HTTPS canonical origins.
 */
export interface PublicWebOriginConfig {
  origin: string;
  /** True iff the canonical browser-visible origin is `https:`. */
  isSecure: boolean;
}

/**
 * Federated launch deployment configuration (ADR-031 D3.1 :859-869, #645
 * PR-4). The audience is the exact string LaunchGrant `aud` claims must
 * equal (D4.1); it is the ONLY authority for that comparison, never read
 * from a token or a default.
 */
export interface FederationConfig {
  /**
   * The configured federation audience, or an empty string when not
   * configured. The compose forward is `${FEDERATION_AUDIENCE:-}`, so an
   * unset operator value resolves to "" (never undefined) — the same
   * empty-semantic default as `launchpad.setupToken`. Startup FAILS when
   * `admission.federated` is appended without a non-empty audience
   * (D3.1 :868-869); without the append the empty value is normal.
   */
  audience: string;
}

export interface HeartbeatConfig {
  scanIntervalMs: number;
  timeoutMs: number;
  /** Whole seconds derived from timeoutMs; heartbeat/scanner use this. */
  heartbeatTimeoutSeconds: number;
  /**
   * Deadline scanner interval (DEADLINE_SCAN_INTERVAL_MS), falling back to the
   * heartbeat scan interval when unset.
   */
  deadlineScanIntervalMs: number;
}

/** Email transport selection (M3 — Email Outbox). */
export type EmailTransport = "fake" | "smtp";
/** Fake-sender deterministic behavior (M3 — tests/dev only). */
export type EmailFakeMode = "success" | "failure";

/** SMTP-specific options. Present only when transport is `smtp`. */
export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  password: string;
  requireTls: boolean;
  tlsRejectUnauthorized: boolean;
  tlsServername: string | null;
  connectionTimeoutMs: number;
  greetingTimeoutMs: number;
  socketTimeoutMs: number;
}

/**
 * Email runtime config (M3). Disabled by default so a bare deployment sends
 * nothing, needs no SMTP secret, and touches no network. See
 * `docs/operations/email-config.md`.
 */
export interface EmailConfig {
  enabled: boolean;
  transport: EmailTransport;
  from: string;
  fromName: string;
  fakeMode: EmailFakeMode;
  /** Simulated transport latency for the fake sender (0 = immediate). */
  fakeDelayMs: number;
  /**
   * Fake-transport-only witness path (#482): when non-empty, the fake sender
   * writes this file on entry to send(), BEFORE the simulated delay — a
   * happens-before "send entered" signal for deployment tests, which a
   * queue-claim observation (status=processing) cannot provide. Empty
   * disables; production deployments never set it.
   */
  fakeSendEnteredFile: string;
  maxAttempts: number;
  retryBaseSeconds: number;
  smtp: SmtpConfig | null;
}

/**
 * Email delivery worker runtime configuration. Env names and defaults are
 * owned by `settings.ts` (`emailWorker` group); the cross-field lease guard is
 * applied below.
 */
export interface EmailWorkerConfig {
  pollIntervalMs: number;
  batchSize: number;
  lockTimeoutMs: number;
  heartbeatStaleThresholdMs: number;
  shutdownTimeoutMs: number;
  concurrency: number;
}

/**
 * External result delivery deployment configuration (ADR-031 D3.1 :870-873
 * + D8.4 :1641-1650, #645 PR-5). The signing key is the deployment's
 * outbound result-JWS private key (secret, environment-injected, never
 * version-controlled); `signingAlgorithm` is an asymmetric closed-set member
 * or "" when unset; `signingKid` is what upstream trust stores select by
 * (D8.5). `webhookAllowedCidrs` defaults to [] — only public webhook targets
 * pass; private targets must fall inside an explicitly listed subnet
 * (loopback/link-local/metadata stay rejected regardless, D8.4 :1651-1657).
 * All three signing values are REQUIRED when `integration.external_result`
 * is appended (D3.1 fail-closed guard below, keyed on the append list, never
 * the run mode) and empty-semantic otherwise — a deployment that never
 * appends the capability starts normally with ""/[] and the design-default
 * loop tunables.
 */
export interface ExternalResultConfig {
  signingPrivateKey: string;
  signingAlgorithm: "RS256" | "ES256" | "";
  signingKid: string;
  webhookAllowedCidrs: readonly string[];
  /** Bounded exponential backoff (D8.4 :1641-1642): base seconds. */
  retryBaseSeconds: number;
  /** Backoff multiplier per retry. */
  retryMultiplier: number;
  /** Backoff cap seconds. */
  retryCapSeconds: number;
  /** Max delivery attempts per row before `dead` (D8.4 :1641). */
  maxAttempts: number;
  /** Outbound per-send timeout (D8.4 :1656: default 10s, no unbounded try). */
  sendTimeoutMs: number;
  /** Convergence scan cadence — the visible→enqueue latency bound. */
  scanIntervalMs: number;
  /**
   * Per-issuer in-flight delivery cap (D8.4 :1658-1666): a claim-side
   * filter semantic, never an out-of-row lock.
   */
  maxProcessingPerIssuer: number;
  batchSize: number;
  lockTimeoutMs: number;
  /** One term of the #351 shutdown budget (see emailWorker above). */
  shutdownTimeoutMs: number;
}

/**
 * Launchpad first-install configuration.
 *
 * The setup token is a deployment bootstrap secret: high entropy, body-only
 * (never in a URL), never audit-logged in plaintext, and required for the
 * initial first-Admin setup via `/api/launchpad/bootstrap`. An unset/empty
 * value means launchpad is refused (no token-validation oracle). The token
 * is read from the `LAUNCHPAD_SETUP_TOKEN` env var and is intentionally
 * NOT fail-fast at boot: an unset token simply disables launchpad, so a
 * bare `docker compose up` without launchpad configured starts normally.
 */
export interface LaunchpadConfig {
  /**
   * The configured setup token, or an empty string when not configured.
   * Comparison against a request token MUST be constant-time and MUST be
   * preceded by the installation-initialized check so a completed
   * installation cannot become a token-validity oracle.
   */
  setupToken: string;
}

export interface AppRuntimeConfig {
  app: {
    mode: AppMode;
    isProduction: boolean;
    isTestLike: boolean;
  };
  env: AppEnv;
  mode: DeploymentMode;
  /**
   * Static deployment product configuration (ADR-022 Phase 3 + the #645 /
   * ADR-030 D7 bootstrap append channel, bootstrap-only until Phase 4).
   * Consumed ONLY by the product composition root, which validates the
   * append list through the one domain resolver module and resolves the
   * final configuration; no other module may read it to branch semantics.
   */
  product: {
    preset: "standard" | "minimal";
    appendCapabilities: readonly string[];
  };
  port: number;
  host: string;
  database: DatabaseConfig;
  redis: RedisConfig;
  authSecret: AuthSecretConfig;
  cors: CorsConfig;
  heartbeat: HeartbeatConfig;
  apiReference: ApiReferenceConfig;
  tenancy: TenancyConfig;
  auth: AuthConfig;
  rateLimit: RateLimitConfig;
  trustedProxy: TrustedProxyConfig;
  security: SecurityConfig;
  timezone: TimezoneConfig;
  email: EmailConfig;
  emailWorker: EmailWorkerConfig;
  externalResult: ExternalResultConfig;
  publicWebOrigin: PublicWebOriginConfig;
  federation: FederationConfig;
  launchpad: LaunchpadConfig;
}

/**
 * Resolve the application runtime mode from `APP_MODE`, delegating to the
 * single-source resolver in `@exam/db` and wrapping any error as a
 * {@link RuntimeConfigError}.
 */
function parseAppMode(env: NodeJS.ProcessEnv): AppMode {
  try {
    return parseAppModeCore(env);
  } catch (err) {
    throw new RuntimeConfigError((err as Error).message);
  }
}

/**
 * Resolve the database connection URL — delegated to the single-source
 * resolver in `@exam/db` (mode routing, constructed local URLs, test
 * name-safety). The `mode` argument is retained for signature clarity;
 * the core resolver re-derives mode from env so the two cannot diverge.
 */
function resolveDatabaseUrl(env: NodeJS.ProcessEnv, _mode: AppMode): string {
  try {
    return resolveDatabaseUrlCore(env);
  } catch (err) {
    throw new RuntimeConfigError((err as Error).message);
  }
}

/**
 * Parse `TRUSTED_PROXY_CIDRS` (#546) into the bounded trusted-proxy CIDR
 * list. Entries are comma-separated CIDRs or bare IPs (a bare IP means exact
 * single-host trust). Validation is strict and fails fast:
 *
 * - unparseable entries are rejected with the offender named;
 * - entries with host bits set are REJECTED rather than normalized — an
 *   operator writing "10.0.0.1/8" means one host, and silently trusting all
 *   of 10/8 would widen the spoof-relevant trust boundary (INVARIANT);
 * - trust-all entries (`0.0.0.0/0`, `::/0`) are REJECTED: trusting every
 *   address has no bounded-proxy reading and would let any untrusted direct
 *   client control the forwarded identity (INVARIANT).
 *
 * Parsing uses the same ipaddr.js semantics as Fastify's `proxy-addr`
 * matcher, so what validates here is exactly what will match at request
 * time.
 */
export function parseTrustedProxyCidrs(raw: string | undefined): string[] {
  return parseCidrList(raw, "TRUSTED_PROXY_CIDRS");
}

/**
 * Parse `EXTERNAL_RESULT_WEBHOOK_ALLOWED_CIDRS` (#645 PR-5, ADR-031 D3.1
 * :872-873) into the outbound webhook target allow list. Same parsing
 * discipline as the trusted-proxy list (shared `parseCidrList`), with this
 * leaf's name in every failure. Empty ⇒ [] — only public webhook targets
 * pass; private targets must fall inside an explicitly listed subnet.
 */
export function parseExternalResultWebhookAllowedCidrs(
  raw: string | undefined,
): string[] {
  return parseCidrList(raw, "EXTERNAL_RESULT_WEBHOOK_ALLOWED_CIDRS");
}

/**
 * Parse `PRODUCT_CAPABILITIES_APPEND` (#645 / ADR-030 D7) into the raw
 * bootstrap append list: comma-separated entries, trimmed, empty entries
 * skipped (the TRUSTED_PROXY_CIDRS parsing discipline). Vocabulary, the
 * appendable groups, the per-group pairing rule and duplicates are
 * deliberately NOT judged here — the domain resolver module owns that single
 * authority and fails closed at startup, naming the offending entry.
 */
export function parseProductCapabilitiesAppend(
  raw: string | undefined,
): string[] {
  if (raw === undefined || raw.trim() === "") return [];
  const entries: string[] = [];
  for (const part of raw.split(",")) {
    const entry = part.trim();
    if (entry === "") continue;
    entries.push(entry);
  }
  return entries;
}

function assertCidrEntry(entry: string, envName: string): void {
  let address: ipaddr.IPv4 | ipaddr.IPv6;
  let prefixLength: number;
  try {
    if (entry.includes("/")) {
      [address, prefixLength] = ipaddr.parseCIDR(entry);
    } else {
      address = ipaddr.parse(entry);
      prefixLength = address.kind() === "ipv4" ? 32 : 128;
    }
  } catch {
    throw new RuntimeConfigError(
      `${envName}: "${entry}" is not a valid IP or CIDR entry`,
    );
  }
  // INVARIANT (#546 bounded trusted-proxy model; the same bounded reading
  // applies to the webhook allow list): a /0 entry trusts every address, so
  // there is no bounded reading of 0.0.0.0/0 or ::/0 — machine-reject both
  // instead of leaving it to operator discipline. A webhook allow-all entry
  // cannot admit loopback anyway (that is rejected regardless, D8.4
  // :1651-1657), but private targets must be enumerated, not wildcarded.
  if (prefixLength === 0) {
    throw new RuntimeConfigError(
      `${envName}: "${entry}" trusts every address — trust-all CIDRs (prefix /0) are forbidden because they allow untrusted direct clients to control forwarded identity`,
    );
  }
  const bytes = address.toByteArray();
  const totalBits = bytes.length * 8;
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  const hostBits = BigInt(totalBits - prefixLength);
  const masked = (value >> hostBits) << hostBits;
  if (masked !== value) {
    const byteCount = totalBits / 8;
    const baseBytes = Array.from({ length: byteCount }, (_, i) =>
      Number((masked >> BigInt((byteCount - 1 - i) * 8)) & 0xffn),
    );
    throw new RuntimeConfigError(
      `${envName}: "${entry}" has host bits set — use the subnet base "${ipaddr.fromByteArray(baseBytes).toString()}/${prefixLength}"`,
    );
  }
}

/**
 * Shared comma-list CIDR parsing: empty/blank ⇒ [], empty fragments skipped,
 * each surviving entry validated with the calling leaf's name in every
 * failure so the operator sees the offending surface.
 */
function parseCidrList(raw: string | undefined, envName: string): string[] {
  if (raw === undefined || raw.trim() === "") return [];
  const entries: string[] = [];
  for (const part of raw.split(",")) {
    const entry = part.trim();
    if (entry === "") continue;
    assertCidrEntry(entry, envName);
    entries.push(entry);
  }
  return entries;
}

/**
 * The `trustProxy` option handed to the Fastify constructor (#546). Empty
 * CIDR list ⇒ `false` (socket-peer identity — the default DIRECT_LAN model);
 * a non-empty list enables the bounded trusted-proxy walk over forwarding
 * headers. server.ts and the topology tests must both derive the option
 * through this function so the wiring cannot drift.
 */
export function resolveTrustProxyOption(
  config: AppRuntimeConfig,
): false | string[] {
  return config.trustedProxy.cidrs.length > 0
    ? config.trustedProxy.cidrs
    : false;
}

/**
 * Derive the default dev web origin from the resolved VITE_PORT (the single
 * owner of the dev web port). Used only when CORS_ORIGIN / PUBLIC_WEB_ORIGIN
 * are unset in non-production modes; explicit values always win.
 */
function defaultDevWebOrigin(s: ResolvedSettings): string {
  return `http://localhost:${s.app.VITE_PORT}`;
}

/**
 * Resolve the API bind port, selecting the owner by runtime mode.
 *
 * Single-source port ownership: a stale `APP_PORT` left in a legacy dev `.env`
 * must never hijack the local dev API, and a stale `DEV_API_PORT` must never
 * override the container identity in production. The owner is therefore
 * mode-aware:
 *   - development → DEV_API_PORT. APP_PORT is deliberately ignored — it is
 *     container-internal only (Compose sets it; a bare `pnpm dev` must bind
 *     DEV_API_PORT even when a leftover APP_PORT=3000 exists).
 *   - production  → APP_PORT. Container identity (every Compose file fixes
 *     it at 3000; host publishing is EXAM_PORT).
 *   - test/e2e/ci → TEST_API_BIND_PORT ?? APP_PORT ?? DEV_API_PORT.
 *     TEST_API_BIND_PORT is the managed-test single write entry (#1119 T1):
 *     an explicit value binds EXACTLY that port (occupied = loud EADDRINUSE,
 *     never a silent migration), and `0` asks the kernel to allocate at the
 *     real listener — the only port ownership without a probe-release-bind
 *     window. Runners that keep their own explicit ports (E2E shards) simply
 *     leave it unset and keep APP_PORT semantics.
 */
function resolveApiBindPort(s: ResolvedSettings, mode: AppMode): number {
  if (mode === "production") {
    return s.app.APP_PORT ?? 3000;
  }
  if (mode === "development") {
    return s.app.DEV_API_PORT ?? 3000;
  }
  return (
    s.app.TEST_API_BIND_PORT ?? s.app.APP_PORT ?? s.app.DEV_API_PORT ?? 3000
  );
}

/**
 * Resolve the CORS origin(s): comma-list split/trim/filter over the raw
 * value, defaulting (non-production only — the settings leaf fails fast in
 * production) to the Vite dev origin derived from VITE_PORT.
 */
function resolveCorsOrigin(s: ResolvedSettings): string | string[] {
  const raw = s.app.CORS_ORIGIN || defaultDevWebOrigin(s);
  if (raw.includes(",")) {
    const parts = raw
      .split(",")
      .map((v) => v.trim())
      .filter((v) => v.length > 0);
    if (parts.length === 1) return parts[0]!;
    return parts;
  }
  return raw;
}

/**
 * Resolve the Redis runtime config from resolved settings (P7):
 * `REDIS_MODE=optional|required` without `REDIS_URL` fails fast; an unset
 * mode derives from URL presence (optional when a URL exists, else off).
 */
function resolveRedisConfig(s: ResolvedSettings): RedisConfig {
  const url = s.redis.REDIS_URL;
  const mode = s.redis.REDIS_MODE ?? (url !== null ? "optional" : "off");
  if (mode !== "off" && url === null) {
    throw new RuntimeConfigError(
      `REDIS_MODE=${mode} requires REDIS_URL to be set`,
    );
  }
  return {
    mode: mode === "off" || url === null ? "off" : mode,
    url,
    keyPrefix: s.redis.REDIS_KEY_PREFIX,
    connectTimeoutMs: s.redis.REDIS_CONNECT_TIMEOUT_MS,
    commandTimeoutMs: s.redis.REDIS_COMMAND_TIMEOUT_MS,
    startupTimeoutMs: s.redis.REDIS_STARTUP_TIMEOUT_MS,
  };
}

/**
 * Resolve the email runtime config (M3 — Email Outbox) from resolved
 * settings. Cross-field policy: `EMAIL_TRANSPORT=smtp` requires SMTP_HOST;
 * test-like modes force smtp → fake (see the guard below).
 */
function resolveEmailConfig(
  s: ResolvedSettings,
  opts: { isTestLike: boolean },
): EmailConfig {
  let transport = s.email.EMAIL_TRANSPORT;

  // Test-mode hard guard: NEVER honor smtp in test/e2e/ci, even if a stale
  // or misconfigured env says so. This prevents tests from accidentally
  // constructing a real nodemailer transport (and potentially sending real
  // mail via POST /api/email/test) when a dev .env with EMAIL_TRANSPORT=smtp
  // leaks into the test runtime. See docs/operations/email-config.md §6.
  if (opts.isTestLike && transport === "smtp") {
    // WHY: config resolution runs before the fastify app (and its logger)
    // exists, so this diagnostic writes to stderr and stays fastify-free.
    process.stderr.write(
      "[runtimeConfig] EMAIL_TRANSPORT=smtp ignored in test/e2e/ci mode; forcing 'fake' to prevent real SMTP/network use in tests.\n",
    );
    transport = "fake";
  }

  let smtp: SmtpConfig | null = null;
  if (transport === "smtp") {
    const host = s.email.SMTP_HOST;
    if (host.length === 0) {
      throw new RuntimeConfigError(
        "EMAIL_TRANSPORT=smtp requires SMTP_HOST to be set",
      );
    }
    smtp = {
      host,
      port: s.email.SMTP_PORT,
      secure: s.email.SMTP_SECURE,
      user: s.email.SMTP_USER,
      password: s.email.SMTP_PASSWORD,
      requireTls: s.email.SMTP_REQUIRE_TLS,
      tlsRejectUnauthorized: s.email.SMTP_TLS_REJECT_UNAUTHORIZED,
      tlsServername:
        s.email.SMTP_TLS_SERVERNAME.length > 0
          ? s.email.SMTP_TLS_SERVERNAME
          : null,
      connectionTimeoutMs: s.email.SMTP_CONNECTION_TIMEOUT_MS,
      greetingTimeoutMs: s.email.SMTP_GREETING_TIMEOUT_MS,
      socketTimeoutMs: s.email.SMTP_SOCKET_TIMEOUT_MS,
    };
  }

  return {
    enabled: s.email.EMAIL_ENABLED,
    transport,
    from: s.email.EMAIL_FROM,
    fromName: s.email.EMAIL_FROM_NAME,
    fakeMode: s.email.EMAIL_FAKE_MODE,
    fakeDelayMs: s.email.EMAIL_FAKE_DELAY_MS,
    fakeSendEnteredFile: s.email.EMAIL_FAKE_SEND_ENTERED_FILE,
    maxAttempts: s.email.EMAIL_MAX_ATTEMPTS,
    retryBaseSeconds: s.email.EMAIL_RETRY_BASE_SECONDS,
    smtp,
  };
}

function resolveEmailWorkerConfig(
  s: ResolvedSettings,
  email: EmailConfig,
): EmailWorkerConfig {
  const lockTimeoutMs = s.emailWorker.EMAIL_WORKER_LOCK_TIMEOUT_MS;

  // Lease sanity guard (fail-fast, SMTP transport only):
  //
  //   EMAIL_WORKER_LOCK_TIMEOUT_MS
  //     > SMTP_CONNECTION_TIMEOUT_MS + SMTP_GREETING_TIMEOUT_MS
  //       + SMTP_SOCKET_TIMEOUT_MS
  //
  // Nodemailer v9.0.1 timer model (verified against the installed
  // smtp-connection implementation, `apps/api/node_modules/nodemailer`):
  //
  //   DNS resolution      dnsTimeout, default 30000ms — SERIAL, runs before
  //                       any connection attempt, NOT modeled by this check
  //   TCP/TLS connect     connectionTimeout — SERIAL, bounded
  //   SMTP greeting       greetingTimeout — SERIAL, bounded
  //   mail conversation   socketTimeout — INACTIVITY only; reset on traffic,
  //                       so a slow-but-active session can last arbitrarily
  //                       longer than the sum
  //
  // The check is therefore a BEST-EFFORT lease sanity guard, not a proof:
  // it catches gross misconfiguration (a lease that cannot even cover the
  // modeled serial phases), but an alive worker can still be reclaimed
  // (recoverAbandoned / a second instance) mid-send via the unmodeled DNS
  // phase or a slow-but-active conversation. That residual window is the
  // documented at-least-once delivery boundary (duplicate mail possible,
  // bounded by retry/maxAttempts policy), not a config error.
  if (
    email.transport === "smtp" &&
    email.smtp &&
    lockTimeoutMs <=
      email.smtp.connectionTimeoutMs +
        email.smtp.greetingTimeoutMs +
        email.smtp.socketTimeoutMs
  ) {
    throw new RuntimeConfigError(
      `EMAIL_WORKER_LOCK_TIMEOUT_MS (${lockTimeoutMs}) must be greater than ` +
        `SMTP_CONNECTION_TIMEOUT_MS + SMTP_GREETING_TIMEOUT_MS + ` +
        `SMTP_SOCKET_TIMEOUT_MS (` +
        `${email.smtp.connectionTimeoutMs} + ${email.smtp.greetingTimeoutMs} + ` +
        `${email.smtp.socketTimeoutMs} = ` +
        `${email.smtp.connectionTimeoutMs + email.smtp.greetingTimeoutMs + email.smtp.socketTimeoutMs}` +
        `): best-effort lease sanity guard — a lease below the modeled SMTP ` +
        `phase sum makes mid-send reclaim (duplicate at-least-once delivery) ` +
        `all but certain. Note the guard is not a reclaim-safety proof: ` +
        `nodemailer's DNS phase (dnsTimeout, default 30000ms) is not modeled ` +
        `and socketTimeout is inactivity-only.`,
    );
  }

  return {
    pollIntervalMs: s.emailWorker.EMAIL_WORKER_POLL_INTERVAL_MS,
    batchSize: s.emailWorker.EMAIL_WORKER_BATCH_SIZE,
    lockTimeoutMs,
    heartbeatStaleThresholdMs: s.emailWorker.EMAIL_WORKER_HEARTBEAT_STALE_MS,
    // #351 shutdown budget contract: this value is one term of a hierarchy
    // bounded by the container's stop_grace_period. Raising it without raising
    // that budget turns a stuck in-flight email send into SIGKILL (exit 137).
    // Term source: docker-compose.yml stop_grace_period (45s); the in-app
    // default is pinned by runtimeConfig.test.ts.
    shutdownTimeoutMs: s.emailWorker.EMAIL_WORKER_SHUTDOWN_TIMEOUT_MS,
    // Fixed at 1: no consumer reads this field today (single worker instance).
    // It exists so the shape does not change when a multi-worker mode lands.
    concurrency: 1,
  };
}

/**
 * Public helper for callers (e.g. migration scripts) that only need the
 * database URL without forcing the full runtime config validation
 * (which requires JWT_SECRET / CORS_ORIGIN in production).
 */
export function resolveDatabaseUrlFromEnv(env: NodeJS.ProcessEnv): string {
  try {
    return resolveDatabaseUrlCore(env);
  } catch (err) {
    throw new RuntimeConfigError((err as Error).message);
  }
}

/**
 * Pure function: build config from an explicit env object.
 * All validation and fail-fast logic lives here.
 */
export function loadRuntimeConfig(
  env: NodeJS.ProcessEnv = process.env,
): AppRuntimeConfig {
  const mode = parseAppMode(env);
  const isProduction = mode === "production";
  const isTestLike = mode === "test" || mode === "e2e" || mode === "ci";

  // Delegated DB resolution runs FIRST: a missing production DATABASE_URL is
  // reported before any settings leaf (historic precedence, pinned by tests).
  const databaseUrl = resolveDatabaseUrl(env, mode);

  let s: ResolvedSettings;
  try {
    s = resolveSettings(env, isProduction);
  } catch (err) {
    if (err instanceof Error && err.name === "SettingsError") {
      throw new RuntimeConfigError(err.message);
    }
    throw err;
  }

  // API_DOCS_ENABLED is a non-production dev/docs control only (dev-only
  // binding); production ignores it regardless of any ambient env value.
  const apiReferenceEnabled = s.app.API_DOCS_ENABLED && !isProduction;

  const scanIntervalMs = s.app.HEARTBEAT_SCAN_INTERVAL_MS;
  const deadlineScanIntervalMs =
    s.app.DEADLINE_SCAN_INTERVAL_MS ?? scanIntervalMs;
  const timeoutMs = s.app.HEARTBEAT_TIMEOUT_MS;
  if (timeoutMs % 1000 !== 0) {
    throw new RuntimeConfigError(
      `HEARTBEAT_TIMEOUT_MS must be a multiple of 1000, got ${timeoutMs}`,
    );
  }
  const heartbeatTimeoutSeconds = Math.floor(timeoutMs / 1000);

  const email = resolveEmailConfig(s, { isTestLike });
  const appendCapabilities = parseProductCapabilitiesAppend(
    s.app.PRODUCT_CAPABILITIES_APPEND,
  );
  const publicWebOrigin = resolvePublicWebOrigin(s);
  const federation = resolveFederationConfig(
    s,
    appendCapabilities,
    publicWebOrigin,
  );
  const externalResult = resolveExternalResultConfig(s, appendCapabilities);

  return {
    app: { mode, isProduction, isTestLike },
    env: s.app.NODE_ENV,
    mode: s.app.DEPLOYMENT_MODE,
    product: {
      preset: s.app.PRODUCT_PRESET,
      appendCapabilities,
    },
    port: resolveApiBindPort(s, mode),
    host: s.app.HOST,
    database: {
      url: databaseUrl,
      connectTimeoutMs: s.database.DB_CONNECT_TIMEOUT_MS,
      statementTimeoutMs: s.database.DB_STATEMENT_TIMEOUT_MS,
      queryDeadlineMs: s.database.DB_QUERY_DEADLINE_MS,
    },
    redis: resolveRedisConfig(s),
    authSecret: {
      jwtSecret: s.auth.JWT_SECRET,
    },
    cors: { origin: resolveCorsOrigin(s) },
    heartbeat: {
      scanIntervalMs,
      timeoutMs,
      heartbeatTimeoutSeconds,
      deadlineScanIntervalMs,
    },
    apiReference: {
      enabled: apiReferenceEnabled,
      // Single runtime authority for the docs path identity (I6): the value
      // comes from openapi/docsPaths.ts; the machine-readable spec route
      // ({uiPath}/json) is derived in the public projection, never stored as
      // an independently configurable field.
      uiPath: API_REFERENCE_UI_PATH,
      staticCSP: true,
    },
    tenancy: {
      mode: s.app.DEPLOYMENT_MODE,
      defaultTenantSlug: "default",
      // Single-tenant product boundary (docs/SPEC.md §2.8.1 / §3.1): one
      // internal default organization, no tenant switcher, no SuperAdmin
      // product path — both flags are structurally false, never env-derived.
      exposeTenantSwitcher: false,
      exposeSuperAdmin: false,
    },
    auth: {
      // Same boundary: no SuperAdmin product path exists.
      exposeSuperAdmin: false,
    },
    rateLimit: {
      // Production rate limiting cannot be globally disabled by env.
      // RATE_LIMIT_DISABLED is a non-production dev/test control only.
      enabled:
        mode === "production" || (mode !== "e2e" && !s.app.RATE_LIMIT_DISABLED),
      max: s.app.RATE_LIMIT_MAX,
      timeWindow: s.app.RATE_LIMIT_WINDOW_MS,
    },
    trustedProxy: {
      cidrs: parseTrustedProxyCidrs(s.app.TRUSTED_PROXY_CIDRS),
    },
    security: {
      cspEnabled: true,
    },
    timezone: { timezone: s.app.APP_TIMEZONE },
    email,
    emailWorker: resolveEmailWorkerConfig(s, email),
    externalResult,
    publicWebOrigin,
    federation,
    launchpad: {
      // Unset/empty LAUNCHPAD_SETUP_TOKEN disables launchpad (the
      // bootstrap endpoint refuses). NOT fail-fast — a bare `docker compose
      // up` without launchpad configured must start normally.
      setupToken: s.app.LAUNCHPAD_SETUP_TOKEN,
    },
  };
}

/**
 * Resolve the canonical browser-visible origin and derive the single
 * transport-policy fact from its scheme: an `https:` origin means the
 * external transport is secure (cookie `Secure`, HSTS,
 * `upgrade-insecure-requests` apply); an `http:` origin (e.g. a LAN IP or
 * `*.lan` hostname) means they must NOT be emitted — a browser discards
 * `Secure` cookies delivered over plain HTTP, and HSTS/UIR are HTTPS-only
 * semantics. The origin is already validated to an absolute http(s) origin
 * by the settings leaf, so `new URL` cannot fail here.
 */
function resolvePublicWebOrigin(s: ResolvedSettings): PublicWebOriginConfig {
  const origin = s.app.PUBLIC_WEB_ORIGIN ?? defaultDevWebOrigin(s);
  return { origin, isSecure: new URL(origin).protocol === "https:" };
}

/**
 * Federation deployment guard (ADR-031 D3.1 :859-869, #645 PR-4, P11
 * ruling). LaunchGrant is a bearer assertion delivered through the browser,
 * so a deployment appending `admission.federated` fails startup unless BOTH
 * hold:
 *   - FEDERATION_AUDIENCE is non-empty — the exact `aud` claim authority
 *     (D3.1 :868-869);
 *   - publicWebOrigin is `https:` (D3.1 :861-862) — with the P11 carve-out
 *     that a PURE loopback origin (host exactly localhost / 127.0.0.1 /
 *     [::1], port-independent) is treated as meeting the transport
 *     requirement, matching the browser's secure-context treatment of
 *     http://localhost; the interception surface D3.1 defends against does
 *     not exist on loopback. Non-loopback http (LAN included) always fails
 *     closed, keeping D3.1's Mode A example true.
 *
 * INVARIANT: the guard keys on the append list, never on the run mode — no
 * NODE_ENV / APP_MODE value engages or bypasses it, so the pilot lane
 * exercises the real startup validation path (P11). Cookie `Secure`
 * semantics stay derived from `publicWebOrigin.isSecure` and are
 * deliberately untouched here.
 *
 * The origin is already validated to an absolute http(s) origin by the
 * settings leaf, so `new URL` cannot fail here.
 */
function resolveFederationConfig(
  s: ResolvedSettings,
  appendCapabilities: readonly string[],
  publicWebOrigin: PublicWebOriginConfig,
): FederationConfig {
  const audience = s.app.FEDERATION_AUDIENCE;
  if (!appendCapabilities.includes("admission.federated")) {
    return { audience };
  }
  if (audience === "") {
    throw new RuntimeConfigError(
      "FEDERATION_AUDIENCE is required when admission.federated is appended " +
        "(ADR-031 D3.1): LaunchGrant aud claims must equal the deployment " +
        "federation audience",
    );
  }
  const url = new URL(publicWebOrigin.origin);
  const isLoopback =
    url.hostname === "localhost" ||
    url.hostname === "127.0.0.1" ||
    url.hostname === "[::1]";
  if (url.protocol !== "https:" && !isLoopback) {
    throw new RuntimeConfigError(
      `PUBLIC_WEB_ORIGIN must be https (or a pure loopback origin) when ` +
        `admission.federated is appended (ADR-031 D3.1): LaunchGrant is a ` +
        `bearer assertion delivered through the browser and ` +
        `${publicWebOrigin.origin} is plain non-loopback http`,
    );
  }
  return { audience };
}

/**
 * External result deployment guard (ADR-031 D3.1 :870-873, #645 PR-5).
 * Appending `integration.external_result` makes a NEW product commitment
 * (configuring issuer webhooks and enqueueing deliveries), so the signing
 * prerequisites fail startup unless ALL hold:
 *   - EXTERNAL_RESULT_SIGNING_PRIVATE_KEY is non-empty — the deployment's
 *     outbound result-JWS signing key (D8.5; environment-injected, never
 *     version-controlled);
 *   - EXTERNAL_RESULT_SIGNING_ALGORITHM is set — the settings enum leaf
 *     already confines it to the asymmetric closed set RS256 | ES256
 *     (D3.1 :828 ruling), so "" here means unset;
 *   - EXTERNAL_RESULT_SIGNING_KID is non-empty — upstream trust stores
 *     select the verification key by this kid (D8.5), so an unnamed key
 *     cannot be rotated against.
 *
 * INVARIANT: the guard keys on the append list, never on the run mode (the
 * federation guard's P11 invariant) — no NODE_ENV / APP_MODE value engages
 * or bypasses it. Without the append the empty-semantic defaults are normal:
 * a deployment that never appends the capability starts with ""/[] values.
 */
function resolveExternalResultConfig(
  s: ResolvedSettings,
  appendCapabilities: readonly string[],
): ExternalResultConfig {
  const config: ExternalResultConfig = {
    signingPrivateKey: s.externalResult.EXTERNAL_RESULT_SIGNING_PRIVATE_KEY,
    signingAlgorithm: s.externalResult.EXTERNAL_RESULT_SIGNING_ALGORITHM ?? "",
    signingKid: s.externalResult.EXTERNAL_RESULT_SIGNING_KID,
    webhookAllowedCidrs: parseExternalResultWebhookAllowedCidrs(
      s.externalResult.EXTERNAL_RESULT_WEBHOOK_ALLOWED_CIDRS,
    ),
    retryBaseSeconds: s.externalResult.EXTERNAL_RESULT_RETRY_BASE_SECONDS,
    retryMultiplier: s.externalResult.EXTERNAL_RESULT_RETRY_MULTIPLIER,
    retryCapSeconds: s.externalResult.EXTERNAL_RESULT_RETRY_CAP_SECONDS,
    maxAttempts: s.externalResult.EXTERNAL_RESULT_MAX_ATTEMPTS,
    sendTimeoutMs: s.externalResult.EXTERNAL_RESULT_SEND_TIMEOUT_MS,
    scanIntervalMs: s.externalResult.EXTERNAL_RESULT_SCAN_INTERVAL_MS,
    maxProcessingPerIssuer:
      s.externalResult.EXTERNAL_RESULT_MAX_PROCESSING_PER_ISSUER,
    batchSize: s.externalResult.EXTERNAL_RESULT_BATCH_SIZE,
    lockTimeoutMs: s.externalResult.EXTERNAL_RESULT_LOCK_TIMEOUT_MS,
    shutdownTimeoutMs: s.externalResult.EXTERNAL_RESULT_SHUTDOWN_TIMEOUT_MS,
  };
  if (!appendCapabilities.includes("integration.external_result")) {
    return config;
  }
  if (config.signingPrivateKey === "") {
    throw new RuntimeConfigError(
      "EXTERNAL_RESULT_SIGNING_PRIVATE_KEY is required when " +
        "integration.external_result is appended (ADR-031 D3.1): the " +
        "deployment result-signing key signs every outbound result JWS " +
        "(D8.5) and must be injected via the environment",
    );
  }
  if (config.signingAlgorithm === "") {
    throw new RuntimeConfigError(
      "EXTERNAL_RESULT_SIGNING_ALGORITHM is required when " +
        "integration.external_result is appended (ADR-031 D3.1): the " +
        "signing algorithm must be an asymmetric member of the closed set " +
        '("RS256" or "ES256")',
    );
  }
  if (config.signingKid === "") {
    throw new RuntimeConfigError(
      "EXTERNAL_RESULT_SIGNING_KID is required when " +
        "integration.external_result is appended (ADR-031 D3.1): upstream " +
        "trust stores select the verification key by this kid (D8.5), so a " +
        "deployment key cannot rotate without one",
    );
  }
  return config;
}

let cachedConfig: AppRuntimeConfig | null = null;

export function getRuntimeConfig(): AppRuntimeConfig {
  if (!cachedConfig) {
    cachedConfig = loadRuntimeConfig(process.env);
  }
  return cachedConfig;
}

/** Test-only: reset cached config so the next `getRuntimeConfig()` re-reads env. */
export function resetRuntimeConfigForTest(): void {
  cachedConfig = null;
}

/**
 * Build a minimal, non-sensitive subset of config for the frontend.
 * NEVER include secrets, internal rate-limit details, or security policy.
 *
 * Multi-tenant / SuperAdmin capability fields are omitted entirely rather than
 * emitted as `false`, so the frontend cannot infer a capability that does not
 * exist (docs/SPEC.md §2.8.1 / §3.1).
 */
export function buildPublicConfig() {
  const config = getRuntimeConfig();
  return {
    deploymentMode: config.mode,
    features: {
      apiReference: config.apiReference.enabled,
    },
    apiReference: {
      enabled: config.apiReference.enabled,
      uiPath: config.apiReference.uiPath,
      // Derived from the single uiPath authority (I6) — the spec route
      // @fastify/swagger-ui actually registers under the UI path.
      specPath: `${config.apiReference.uiPath}/json`,
    },
  };
}
