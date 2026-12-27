import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { readFileSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import { join, resolve } from "node:path";
import {
  getRuntimeConfig,
  buildPublicConfig,
  resetRuntimeConfigForTest,
  loadRuntimeConfig,
  parseTrustedProxyCidrs,
  resolveTrustProxyOption,
} from "./runtimeConfig.js";

const REPO_ROOT = resolve(__dirname, "../../../..");

const ENV_KEYS = [
  "DEPLOYMENT_MODE",
  "NODE_ENV",
  "APP_MODE",
  "API_DOCS_ENABLED",
  "APP_PORT",
  "DEV_API_PORT",
  "TEST_API_BIND_PORT",
  "VITE_PORT",
  "DB_HOST_PORT",
  "HOST",
  "DATABASE_URL",
  "TEST_DATABASE_URL",
  "JWT_SECRET",
  "CORS_ORIGIN",
  "HEARTBEAT_SCAN_INTERVAL_MS",
  "HEARTBEAT_TIMEOUT_MS",
  "RATE_LIMIT_MAX",
  "RATE_LIMIT_WINDOW_MS",
  "RATE_LIMIT_DISABLED",
  "APP_TIMEZONE",
  "EMAIL_ENABLED",
  "EMAIL_TRANSPORT",
  "EMAIL_FROM",
  "EMAIL_FROM_NAME",
  "EMAIL_MAX_ATTEMPTS",
  "EMAIL_RETRY_BASE_SECONDS",
  "EMAIL_FAKE_MODE",
  "EMAIL_FAKE_DELAY_MS",
  "EMAIL_FAKE_SEND_ENTERED_FILE",
  "SMTP_HOST",
  "SMTP_PORT",
  "SMTP_SECURE",
  "SMTP_USER",
  "SMTP_PASSWORD",
  "SMTP_REQUIRE_TLS",
  "SMTP_TLS_REJECT_UNAUTHORIZED",
  "SMTP_TLS_SERVERNAME",
  "SMTP_CONNECTION_TIMEOUT_MS",
  "SMTP_GREETING_TIMEOUT_MS",
  "SMTP_SOCKET_TIMEOUT_MS",
  "PUBLIC_WEB_ORIGIN",
  "REDIS_URL",
  "REDIS_MODE",
  "REDIS_KEY_PREFIX",
  "REDIS_CONNECT_TIMEOUT_MS",
  "REDIS_COMMAND_TIMEOUT_MS",
  "REDIS_STARTUP_TIMEOUT_MS",
  "EMAIL_WORKER_POLL_INTERVAL_MS",
  "EMAIL_WORKER_BATCH_SIZE",
  "EMAIL_WORKER_LOCK_TIMEOUT_MS",
  "EMAIL_WORKER_HEARTBEAT_STALE_MS",
  "EMAIL_WORKER_SHUTDOWN_TIMEOUT_MS",
] as const;

/**
 * DATABASE_URL for dev-mode `loadRuntimeConfig` fixtures. P2/P3 removed the
 * hardcoded localhost fallback, so DATABASE_URL is required in dev too; these
 * config tests exercise NON-DB fields and spread this rather than repeating
 * the URL. The dev-throws-when-missing contract is covered in
 * packages/db/src/databaseUrl.test.ts.
 */
const DEV_DB = { DATABASE_URL: "postgresql://exam:exam@localhost:15432/exam" };

describe("runtimeConfig", () => {
  // Snapshot the true entry env once at file load. Vitest 4 / Vite 6 leaves
  // NODE_ENV="production" at test entry, and the test command may pass
  // APP_MODE=test. Tests below set these explicitly and rely on a deterministic
  // clean baseline (mode keys unset) — NOT on whatever the runner leaves
  // behind — so we capture entry values once and restore only those.
  const entryEnv: Record<string, string | undefined> = {};

  beforeAll(() => {
    for (const key of ENV_KEYS) {
      entryEnv[key] = process.env[key];
    }
  });

  afterAll(() => {
    for (const key of ENV_KEYS) {
      if (entryEnv[key] === undefined) delete process.env[key];
      else process.env[key] = entryEnv[key];
    }
    resetRuntimeConfigForTest();
  });

  beforeEach(() => {
    // Start every test from a clean baseline: no leaked mode secrets. Tests
    // set the exact env they need; nothing should depend on the runner's env.
    for (const key of ENV_KEYS) {
      delete process.env[key];
    }
    // DATABASE_URL is required in dev mode now (P7-E review P2/P3 removed the
    // hardcoded localhost fallback). These config tests exercise NON-DB fields
    // in the default dev baseline, so provide a dev DATABASE_URL here — this
    // mirrors a real `pnpm dev` that has read DATABASE_URL from .env. The
    // DB-resolution contract itself (incl. dev-throws-when-missing) is covered
    // in packages/db/src/databaseUrl.test.ts. Tests that need DATABASE_URL
    // absent delete it explicitly (e.g. the production-throws case).
    process.env.DATABASE_URL = "postgresql://exam:exam@localhost:15432/exam";
  });

  afterEach(() => {
    resetRuntimeConfigForTest();
  });

  // DEPLOYMENT_MODE resolution + multiTenant fail-fast is owned by the
  // "DEPLOYMENT_MODE fail-fast" describe below (strictly stronger: trims,
  // invalid values, and no-leak assertions).

  describe("apiReference", () => {
    it("uses /_dev/api-reference as uiPath; the spec path is only derived in the public projection", () => {
      resetRuntimeConfigForTest();
      const config = getRuntimeConfig();
      expect(config.apiReference.uiPath).toBe("/_dev/api-reference");
      // The internal config stores no independent specPath (I6): the
      // machine-readable spec route is derived from uiPath at projection.
      expect(config.apiReference).not.toHaveProperty("specPath");
      expect(buildPublicConfig().apiReference.specPath).toBe(
        "/_dev/api-reference/json",
      );
      expect(config.apiReference.staticCSP).toBe(true);
    });

    // Regression: this gate previously broke when the test runner leaked a
    // stale APP_MODE (e.g. APP_MODE=test from the CI test command), because
    // parseAppMode honors APP_MODE over NODE_ENV. The gate must engage based
    // on the explicit production env, regardless of what the runner leaves in
    // process.env between tests. See beforeEach clean-baseline isolation.
    // (The #569 matrix establishes production via explicit APP_MODE; this row
    // is the NODE_ENV-fallback composition the matrix cannot express.)
    it("engages the production gate even when APP_MODE is unset (clean baseline)", () => {
      process.env.NODE_ENV = "production";
      process.env.JWT_SECRET = "test-secret";
      process.env.DATABASE_URL = "postgresql://test:test@localhost:5432/test";
      process.env.CORS_ORIGIN = "https://example.com";
      process.env.PUBLIC_WEB_ORIGIN = "https://example.com";
      process.env.API_DOCS_ENABLED = "true";
      // APP_MODE intentionally left unset (the clean-baseline contract).
      delete process.env.APP_MODE;
      resetRuntimeConfigForTest();
      const config = getRuntimeConfig();
      expect(config.app.isProduction).toBe(true);
      expect(config.apiReference.enabled).toBe(false);
    });
  });

  describe("api-reference authority matrix (#569)", () => {
    const PROD = {
      APP_MODE: "production",
      DATABASE_URL: "postgresql://p:p@h:5432/proddb",
      JWT_SECRET: "production-secret",
      CORS_ORIGIN: "https://example.com",
      PUBLIC_WEB_ORIGIN: "https://example.com",
    };

    // ── Production invariant: docs CANNOT be enabled by env ──
    // prod×true is the only production row with decision power: it kills
    // removal of the !isProduction mask and && → || widening (mutation-
    // calibrated; unset/false/1 rows pass those mutations because the
    // decision short-circuits on the mask, so they are omitted).
    it("production + API_DOCS_ENABLED=true → disabled (critical regression)", () => {
      const config = loadRuntimeConfig({
        ...PROD,
        API_DOCS_ENABLED: "true",
      });
      expect(config.apiReference.enabled).toBe(false);
    });

    // ── Development: the knob keeps its real consumer ──
    it("development + unset → disabled", () => {
      const config = loadRuntimeConfig({
        APP_MODE: "development",
        ...DEV_DB,
      });
      expect(config.apiReference.enabled).toBe(false);
    });

    it("development + false → disabled", () => {
      const config = loadRuntimeConfig({
        APP_MODE: "development",
        ...DEV_DB,
        API_DOCS_ENABLED: "false",
      });
      expect(config.apiReference.enabled).toBe(false);
    });

    it("development + true → enabled", () => {
      const config = loadRuntimeConfig({
        APP_MODE: "development",
        ...DEV_DB,
        API_DOCS_ENABLED: "true",
      });
      expect(config.apiReference.enabled).toBe(true);
    });

    it("development + 1 → enabled", () => {
      const config = loadRuntimeConfig({
        APP_MODE: "development",
        ...DEV_DB,
        API_DOCS_ENABLED: "1",
      });
      expect(config.apiReference.enabled).toBe(true);
    });

    // Test mode resolves apiReferenceEnabled through the same non-production
    // branch as development (decision and truthyLeaf parser identical), so
    // the four development rows are its decision owners.
  });

  describe("buildPublicConfig", () => {
    it("returns singleTenant shape and never exposes SuperAdmin/tenant switcher", () => {
      delete process.env.DEPLOYMENT_MODE;
      resetRuntimeConfigForTest();
      const pub = buildPublicConfig();
      expect(pub.deploymentMode).toBe("singleTenant");
      expect(pub.apiReference).toBeDefined();
      expect(pub.apiReference.uiPath).toBe("/_dev/api-reference");
      expect(pub.apiReference.specPath).toBe("/_dev/api-reference/json");
    });

    it("does not contain exposeSuperAdmin / tenantSwitcher / superAdminConsole fields", () => {
      delete process.env.DEPLOYMENT_MODE;
      resetRuntimeConfigForTest();
      const pub = buildPublicConfig();
      const serialized = JSON.stringify(pub);
      expect(serialized).not.toContain("exposeSuperAdmin");
      expect(serialized).not.toContain("tenantSwitcher");
      expect(serialized).not.toContain("superAdminConsole");
      expect(serialized).not.toContain("multiTenant");
    });

    it("never includes sensitive keys", () => {
      process.env.JWT_SECRET = "super-secret-value";
      process.env.DATABASE_URL = "postgresql://user:pass@host:5432/db";
      resetRuntimeConfigForTest();
      const pub = buildPublicConfig();
      const serialized = JSON.stringify(pub);
      expect(serialized).not.toContain("JWT_SECRET");
      expect(serialized).not.toContain("super-secret-value");
      expect(serialized).not.toContain("DATABASE_URL");
      expect(serialized).not.toContain("postgresql://");
      expect(serialized).not.toContain("pass");
    });
  });

  describe("APP_MODE authority", () => {
    it("defaults to development when APP_MODE and NODE_ENV unset", () => {
      delete process.env.APP_MODE;
      delete process.env.NODE_ENV;
      resetRuntimeConfigForTest();
      const config = getRuntimeConfig();
      expect(config.app.mode).toBe("development");
      expect(config.app.isProduction).toBe(false);
      expect(config.app.isTestLike).toBe(false);
    });

    it("respects explicit APP_MODE over NODE_ENV", () => {
      process.env.NODE_ENV = "production";
      process.env.APP_MODE = "test";
      process.env.TEST_DATABASE_URL =
        "postgresql://test:test@host:5432/test_db";
      resetRuntimeConfigForTest();
      const config = getRuntimeConfig();
      expect(config.app.mode).toBe("test");
      expect(config.app.isTestLike).toBe(true);
      expect(config.app.isProduction).toBe(false);
    });

    it("falls back to NODE_ENV when APP_MODE unset", () => {
      delete process.env.APP_MODE;
      process.env.NODE_ENV = "production";
      process.env.JWT_SECRET = "test-secret";
      process.env.DATABASE_URL = "postgresql://test:test@localhost:5432/test";
      process.env.CORS_ORIGIN = "https://example.com";
      process.env.PUBLIC_WEB_ORIGIN = "https://example.com";
      resetRuntimeConfigForTest();
      const config = getRuntimeConfig();
      expect(config.app.mode).toBe("production");
    });

    it("throws on invalid APP_MODE=staging", () => {
      delete process.env.NODE_ENV;
      process.env.APP_MODE = "staging";
      resetRuntimeConfigForTest();
      expect(() => getRuntimeConfig()).toThrow(/Invalid APP_MODE "staging"/);
    });

    it("throws on invalid APP_MODE=prod", () => {
      process.env.APP_MODE = "prod";
      resetRuntimeConfigForTest();
      expect(() => getRuntimeConfig()).toThrow(/Invalid APP_MODE "prod"/);
    });

    it("APP_MODE=production NODE_ENV=development resolves production", () => {
      process.env.APP_MODE = "production";
      process.env.NODE_ENV = "development";
      process.env.JWT_SECRET = "test-secret";
      process.env.DATABASE_URL = "postgresql://test:test@localhost:5432/test";
      process.env.CORS_ORIGIN = "https://example.com";
      process.env.PUBLIC_WEB_ORIGIN = "https://example.com";
      resetRuntimeConfigForTest();
      const config = getRuntimeConfig();
      expect(config.app.mode).toBe("production");
      expect(config.app.isProduction).toBe(true);
    });

    it("APP_MODE=ci NODE_ENV=production resolves ci", () => {
      process.env.APP_MODE = "ci";
      process.env.NODE_ENV = "production";
      process.env.TEST_DATABASE_URL =
        "postgresql://test:test@host:5432/test_db";
      resetRuntimeConfigForTest();
      const config = getRuntimeConfig();
      expect(config.app.mode).toBe("ci");
      expect(config.app.isTestLike).toBe(true);
    });

    it("APP_MODE unset + NODE_ENV=production resolves production", () => {
      delete process.env.APP_MODE;
      process.env.NODE_ENV = "production";
      process.env.JWT_SECRET = "test-secret";
      process.env.DATABASE_URL = "postgresql://test:test@localhost:5432/test";
      process.env.CORS_ORIGIN = "https://example.com";
      process.env.PUBLIC_WEB_ORIGIN = "https://example.com";
      resetRuntimeConfigForTest();
      const config = getRuntimeConfig();
      expect(config.app.mode).toBe("production");
    });

    it("APP_MODE unset + NODE_ENV=test resolves test", () => {
      delete process.env.APP_MODE;
      process.env.NODE_ENV = "test";
      process.env.TEST_DATABASE_URL =
        "postgresql://test:test@host:5432/test_db";
      resetRuntimeConfigForTest();
      const config = getRuntimeConfig();
      expect(config.app.mode).toBe("test");
    });

    it("APP_MODE unset + NODE_ENV unset resolves development", () => {
      delete process.env.APP_MODE;
      delete process.env.NODE_ENV;
      resetRuntimeConfigForTest();
      const config = getRuntimeConfig();
      expect(config.app.mode).toBe("development");
    });
  });

  describe("loadRuntimeConfig (pure function)", () => {
    it("accepts explicit env object without touching process.env", () => {
      const config = loadRuntimeConfig({
        APP_MODE: "test",
        TEST_DATABASE_URL: "postgresql://t:t@h:5432/testdb",
      });
      expect(config.app.mode).toBe("test");
      expect(config.database.url).toBe("postgresql://t:t@h:5432/testdb");
    });

    it("throws on invalid APP_MODE", () => {
      expect(() => loadRuntimeConfig({ APP_MODE: "staging" })).toThrow(
        /Invalid APP_MODE/,
      );
    });
  });

  describe("CORS origin fail-fast", () => {
    it("production missing CORS_ORIGIN throws", () => {
      process.env.APP_MODE = "production";
      process.env.JWT_SECRET = "test-secret";
      process.env.DATABASE_URL = "postgresql://test:test@localhost:5432/test";
      delete process.env.CORS_ORIGIN;
      resetRuntimeConfigForTest();
      expect(() => getRuntimeConfig()).toThrow(/CORS_ORIGIN is required/);
    });

    it("production single CORS_ORIGIN string works", () => {
      process.env.APP_MODE = "production";
      process.env.JWT_SECRET = "test-secret";
      process.env.DATABASE_URL = "postgresql://test:test@localhost:5432/test";
      process.env.CORS_ORIGIN = "https://example.com";
      process.env.PUBLIC_WEB_ORIGIN = "https://example.com";
      resetRuntimeConfigForTest();
      const config = getRuntimeConfig();
      expect(config.cors.origin).toBe("https://example.com");
    });

    it("development missing CORS_ORIGIN defaults to the Vite dev origin", () => {
      process.env.APP_MODE = "development";
      delete process.env.CORS_ORIGIN;
      delete process.env.VITE_PORT;
      resetRuntimeConfigForTest();
      const config = getRuntimeConfig();
      expect(config.cors.origin).toBe("http://localhost:5173");
    });

    it("CORS default follows VITE_PORT (web port owner test)", () => {
      process.env.APP_MODE = "development";
      delete process.env.CORS_ORIGIN;
      process.env.VITE_PORT = "5273";
      resetRuntimeConfigForTest();
      const config = getRuntimeConfig();
      expect(config.cors.origin).toBe("http://localhost:5273");
    });

    it("explicit CORS_ORIGIN wins over the VITE_PORT-derived default", () => {
      process.env.APP_MODE = "development";
      process.env.VITE_PORT = "5273";
      process.env.CORS_ORIGIN = "http://dev.example.local";
      resetRuntimeConfigForTest();
      const config = getRuntimeConfig();
      expect(config.cors.origin).toBe("http://dev.example.local");
    });
  });

  describe("JWT_SECRET fail-fast", () => {
    it("uses default in development when JWT_SECRET unset", () => {
      delete process.env.APP_MODE;
      delete process.env.NODE_ENV;
      delete process.env.JWT_SECRET;
      resetRuntimeConfigForTest();
      const config = getRuntimeConfig();
      expect(config.authSecret.jwtSecret).toBe("development-only-change-me");
    });

    it("throws in production when JWT_SECRET unset", () => {
      delete process.env.APP_MODE;
      process.env.NODE_ENV = "production";
      delete process.env.JWT_SECRET;
      process.env.DATABASE_URL = "postgresql://test:test@localhost:5432/test";
      resetRuntimeConfigForTest();
      expect(() => getRuntimeConfig()).toThrow(/JWT_SECRET is required/);
    });

    it("uses provided JWT_SECRET", () => {
      delete process.env.APP_MODE;
      process.env.JWT_SECRET = "my-secret";
      resetRuntimeConfigForTest();
      const config = getRuntimeConfig();
      expect(config.authSecret.jwtSecret).toBe("my-secret");
    });
  });

  describe("database URL resolution", () => {
    it("uses TEST_DATABASE_URL in test mode", () => {
      process.env.APP_MODE = "test";
      process.env.TEST_DATABASE_URL = "postgresql://t:t@h:5432/testdb";
      resetRuntimeConfigForTest();
      const config = getRuntimeConfig();
      expect(config.database.url).toBe("postgresql://t:t@h:5432/testdb");
    });

    it("constructs a LOCAL test URL when TEST_DATABASE_URL is unset (never DATABASE_URL)", () => {
      process.env.APP_MODE = "e2e";
      delete process.env.TEST_DATABASE_URL;
      delete process.env.TEST_DB_URL;
      process.env.DATABASE_URL = "postgresql://e:e@h:5432/e2edb";
      // No explicit test URL → the resolver builds
      // exam_test@localhost:<DB_HOST_PORT>. DATABASE_URL (the dev/e2e DB) is
      // never consulted.
      process.env.DB_HOST_PORT = "25432";
      resetRuntimeConfigForTest();
      const config = getRuntimeConfig();
      expect(config.database.url).toBe(
        "postgresql://exam:exam@localhost:25432/exam_test",
      );
    });

    it("uses DATABASE_URL in development", () => {
      process.env.APP_MODE = "development";
      process.env.DATABASE_URL = "postgresql://d:d@h:5432/devdb";
      resetRuntimeConfigForTest();
      const config = getRuntimeConfig();
      expect(config.database.url).toBe("postgresql://d:d@h:5432/devdb");
    });

    it("throws in production when DATABASE_URL unset", () => {
      delete process.env.APP_MODE;
      process.env.NODE_ENV = "production";
      delete process.env.DATABASE_URL;
      resetRuntimeConfigForTest();
      expect(() => getRuntimeConfig()).toThrow(/DATABASE_URL is required/);
    });
  });

  describe("heartbeat config", () => {
    it("defaults to 30s scan / 60s timeout", () => {
      delete process.env.APP_MODE;
      delete process.env.HEARTBEAT_SCAN_INTERVAL_MS;
      delete process.env.HEARTBEAT_TIMEOUT_MS;
      resetRuntimeConfigForTest();
      const config = getRuntimeConfig();
      expect(config.heartbeat.scanIntervalMs).toBe(30000);
      expect(config.heartbeat.timeoutMs).toBe(60000);
    });

    // Regression: this test previously threw "JWT_SECRET is required in
    // production" because a leaked NODE_ENV=production (vitest 4 / Vite 6 entry
    // state) survived into this test after APP_MODE was deleted. The
    // clean-baseline beforeEach now guarantees mode resolves to development,
    // so the JWT_SECRET fail-fast must NOT fire here.
    it("resolves to a non-production mode when mode keys are unset (clean baseline)", () => {
      delete process.env.APP_MODE;
      delete process.env.NODE_ENV;
      resetRuntimeConfigForTest();
      const config = getRuntimeConfig();
      expect(config.app.isProduction).toBe(false);
      expect(config.app.mode).toBe("development");
    });

    it("parses string to number", () => {
      process.env.HEARTBEAT_SCAN_INTERVAL_MS = "15000";
      process.env.HEARTBEAT_TIMEOUT_MS = "45000";
      resetRuntimeConfigForTest();
      const config = getRuntimeConfig();
      expect(config.heartbeat.scanIntervalMs).toBe(15000);
      expect(config.heartbeat.timeoutMs).toBe(45000);
    });
  });

  // Transport policy: the canonical browser-visible origin (PUBLIC_WEB_ORIGIN)
  // is the ONE authority for HTTPS-specific behavior (cookie Secure, HSTS,
  // CSP upgrade-insecure-requests). APP_MODE is a runtime-mode signal and
  // must NOT imply HTTPS — production supports both HTTP and HTTPS ingress.
  describe("transport policy matrix — canonical origin scheme", () => {
    const prodWithOrigin = (origin: string) => ({
      APP_MODE: "production",
      DATABASE_URL: "postgresql://p:p@h:5432/proddb",
      JWT_SECRET: "production-secret",
      CORS_ORIGIN: origin,
      PUBLIC_WEB_ORIGIN: origin,
    });

    // ── Production + HTTP canonical origin (LAN HTTP is a supported mode) ──
    it("production + http://192.168.1.20 → external transport NOT secure", () => {
      const config = loadRuntimeConfig(prodWithOrigin("http://192.168.1.20"));
      expect(config.publicWebOrigin.isSecure).toBe(false);
    });

    it("production + http://exam.school.lan → external transport NOT secure", () => {
      const config = loadRuntimeConfig(
        prodWithOrigin("http://exam.school.lan"),
      );
      expect(config.publicWebOrigin.isSecure).toBe(false);
    });

    it("production + http://exam.school.lan:8080 (non-default port) → external transport NOT secure", () => {
      const config = loadRuntimeConfig(
        prodWithOrigin("http://exam.school.lan:8080"),
      );
      expect(config.publicWebOrigin.isSecure).toBe(false);
    });

    // ── Production + HTTPS canonical origin: hardening preserved ──
    it("production + https://exam.example.edu → external transport secure", () => {
      const config = loadRuntimeConfig(
        prodWithOrigin("https://exam.example.edu"),
      );
      expect(config.publicWebOrigin.isSecure).toBe(true);
    });

    it("production + https://exam.example.edu:8443 → external transport secure", () => {
      const config = loadRuntimeConfig(
        prodWithOrigin("https://exam.example.edu:8443"),
      );
      expect(config.publicWebOrigin.isSecure).toBe(true);
    });

    // ── Non-production modes preserve their existing dev-origin behavior ──
    it("development default origin (http localhost dev web) → NOT secure", () => {
      const config = loadRuntimeConfig({
        APP_MODE: "development",
        ...DEV_DB,
      });
      expect(config.publicWebOrigin.isSecure).toBe(false);
    });

    it("development + https PUBLIC_WEB_ORIGIN → secure", () => {
      const config = loadRuntimeConfig({
        APP_MODE: "development",
        ...DEV_DB,
        PUBLIC_WEB_ORIGIN: "https://localhost:5173",
      });
      expect(config.publicWebOrigin.isSecure).toBe(true);
    });

    it("e2e default origin → NOT secure (host-native E2E stays HTTP)", () => {
      const config = loadRuntimeConfig({
        APP_MODE: "e2e",
        TEST_DATABASE_URL: "postgresql://t:t@h:5432/e2e_db",
      });
      expect(config.publicWebOrigin.isSecure).toBe(false);
    });

    // INVARIANT: the COOKIE_SECURE override was removed — production cookie
    // transport has ONE authority (the canonical origin scheme). A stale
    // COOKIE_SECURE value in the environment must be inert, never a second
    // authority that can contradict PUBLIC_WEB_ORIGIN.
    it("stale COOKIE_SECURE env is inert under an http canonical origin", () => {
      const config = loadRuntimeConfig({
        ...prodWithOrigin("http://192.168.1.20"),
        COOKIE_SECURE: "true",
      });
      expect(config.publicWebOrigin.isSecure).toBe(false);
    });
  });

  describe("bundled production proxy-trust baseline", () => {
    function readFile(rel: string): string {
      return readFileSync(join(REPO_ROOT, rel), "utf8");
    }

    // INVARIANT: the bundled production topology always puts the web nginx
    // edge in front of the API, so the default TRUSTED_PROXY_CIDRS must
    // name the exam-net subnet — otherwise every candidate collapses onto
    // the edge's bridge IP for rate-limit and audit identity. ONE topology
    // fact: compose derives both consumers from the same
    // ${EXAM_DOCKER_SUBNET:-<literal>} default; this pins the coupling so
    // the two defaults cannot drift apart.
    it("docker-compose.yml derives TRUSTED_PROXY_CIDRS and the exam-net subnet from the same EXAM_DOCKER_SUBNET default", () => {
      const compose = readFile("docker-compose.yml");
      const subnetDefault = compose.match(
        /^\s*- subnet:\s*\$\{EXAM_DOCKER_SUBNET:-(\S+)\}/m,
      )?.[1];
      expect(subnetDefault).toMatch(/^\d+\.\d+\.\d+\.\d+\/\d+$/);
      const trustDefault = compose.match(
        /TRUSTED_PROXY_CIDRS:\s*\$\{TRUSTED_PROXY_CIDRS:-\$\{EXAM_DOCKER_SUBNET:-(\S+)\}\}/,
      )?.[1];
      expect(trustDefault).toBe(subnetDefault);
    });

    it("the bundled default subnet is a bounded, parser-accepted trusted-proxy entry", () => {
      expect(parseTrustedProxyCidrs("172.28.0.0/24")).toEqual([
        "172.28.0.0/24",
      ]);
    });
  });

  describe("API port ownership", () => {
    const PROD = {
      JWT_SECRET: "s",
      DATABASE_URL: "postgresql://x",
      CORS_ORIGIN: "https://a.com",
      PUBLIC_WEB_ORIGIN: "https://a.com",
    };

    it("defaults to 3000 when APP_PORT and DEV_API_PORT are unset", () => {
      const config = loadRuntimeConfig({
        APP_MODE: "development",
        ...DEV_DB,
      });
      expect(config.port).toBe(3000);
    });

    it("DEV_API_PORT drives the dev bind port (API owner test)", () => {
      const config = loadRuntimeConfig({
        APP_MODE: "development",
        ...DEV_DB,
        DEV_API_PORT: "3100",
      });
      expect(config.port).toBe(3100);
    });

    it("a stale APP_PORT does NOT hijack the dev API (development ignores APP_PORT)", () => {
      // COMPATIBILITY: an upgrade-era `.env` may still carry APP_PORT=3000.
      // In development the API must follow DEV_API_PORT only, so an upgrade
      // user's stale value can never point Vite's proxy at the wrong process.
      const config = loadRuntimeConfig({
        APP_MODE: "development",
        ...DEV_DB,
        APP_PORT: "3000",
        DEV_API_PORT: "3100",
      });
      expect(config.port).toBe(3100);
    });

    it("production bind port follows APP_PORT (container identity)", () => {
      // DEV_API_PORT must never leak into production; compose fixes APP_PORT.
      const config = loadRuntimeConfig({
        APP_MODE: "production",
        ...PROD,
        APP_PORT: "3000",
        DEV_API_PORT: "3100",
      });
      expect(config.port).toBe(3000);
    });

    it("e2e mode: APP_PORT (container profile) wins over DEV_API_PORT", () => {
      // A container profile sets APP_PORT=3000 (production/Docker shapes).
      const config = loadRuntimeConfig({
        APP_MODE: "e2e",
        TEST_DATABASE_URL: "postgresql://exam:exam@localhost:5432/exam_e2e",
        APP_PORT: "3000",
        DEV_API_PORT: "3100",
      });
      expect(config.port).toBe(3000);
    });

    it("e2e mode: DEV_API_PORT drives the WSL runner when APP_PORT is unset", () => {
      // scripts/e2e/run.sh launches each shard with DEV_API_PORT=<port>.
      const config = loadRuntimeConfig({
        APP_MODE: "e2e",
        TEST_DATABASE_URL: "postgresql://exam:exam@localhost:5432/exam_e2e",
        DEV_API_PORT: "3100",
      });
      expect(config.port).toBe(3100);
    });

    it("fails fast on APP_PORT=65536 (#566)", () => {
      expect(() =>
        loadRuntimeConfig({
          APP_MODE: "development",
          ...DEV_DB,
          APP_PORT: "65536",
        }),
      ).toThrow(/APP_PORT must be a TCP port/);
    });

    it("fails fast on APP_PORT=-1 (#566)", () => {
      expect(() =>
        loadRuntimeConfig({
          APP_MODE: "development",
          ...DEV_DB,
          APP_PORT: "-1",
        }),
      ).toThrow(/APP_PORT must be a TCP port/);
    });

    it("fails fast on APP_PORT=1.5 (#566)", () => {
      expect(() =>
        loadRuntimeConfig({
          APP_MODE: "development",
          ...DEV_DB,
          APP_PORT: "1.5",
        }),
      ).toThrow(/APP_PORT must be a TCP port/);
    });

    it("fails fast on invalid DEV_API_PORT=abc (#566)", () => {
      expect(() =>
        loadRuntimeConfig({
          APP_MODE: "development",
          ...DEV_DB,
          DEV_API_PORT: "abc",
        }),
      ).toThrow(/DEV_API_PORT must be a TCP port/);
    });

    it("fails fast on DEV_API_PORT=0 (#566)", () => {
      expect(() =>
        loadRuntimeConfig({
          APP_MODE: "development",
          ...DEV_DB,
          DEV_API_PORT: "0",
        }),
      ).toThrow(/DEV_API_PORT must be a TCP port/);
    });

    it("fails fast on DEV_API_PORT=65536 (#566)", () => {
      expect(() =>
        loadRuntimeConfig({
          APP_MODE: "development",
          ...DEV_DB,
          DEV_API_PORT: "65536",
        }),
      ).toThrow(/DEV_API_PORT must be a TCP port/);
    });

    it("counterfactual: invalid APP_PORT must not let DEV_API_PORT win (#566)", () => {
      expect(() =>
        loadRuntimeConfig({
          APP_MODE: "development",
          ...DEV_DB,
          APP_PORT: "abc",
          DEV_API_PORT: "3101",
        }),
      ).toThrow(/APP_PORT must be a TCP port/);
    });

    // ── TEST_API_BIND_PORT — the managed-test single write entry (#1119 T1)
    const TEST_MODE_DB = {
      TEST_DATABASE_URL: "postgresql://exam:exam@localhost:15432/exam_test",
    };

    it("test mode: TEST_API_BIND_PORT wins over APP_PORT and DEV_API_PORT (single write entry)", () => {
      const config = loadRuntimeConfig({
        APP_MODE: "test",
        ...TEST_MODE_DB,
        TEST_API_BIND_PORT: "4567",
        APP_PORT: "1234",
        DEV_API_PORT: "2345",
      });
      expect(config.port).toBe(4567);
    });

    it("test mode: TEST_API_BIND_PORT=0 resolves to port 0 — the kernel-allocation sentinel reaches the real listener", () => {
      // The child asks the kernel to choose at bind time; no probe-release
      // window exists. APP_PORT=0 would still fail fast (#566).
      const config = loadRuntimeConfig({
        APP_MODE: "test",
        ...TEST_MODE_DB,
        TEST_API_BIND_PORT: "0",
      });
      expect(config.port).toBe(0);
    });

    it("test mode: unset TEST_API_BIND_PORT keeps APP_PORT ?? DEV_API_PORT ?? 3000 (runner compatibility)", () => {
      const config = loadRuntimeConfig({
        APP_MODE: "test",
        ...TEST_MODE_DB,
        APP_PORT: "1234",
        DEV_API_PORT: "2345",
      });
      expect(config.port).toBe(1234);
      const fallback = loadRuntimeConfig({
        APP_MODE: "test",
        ...TEST_MODE_DB,
      });
      expect(fallback.port).toBe(3000);
    });

    it("e2e mode: TEST_API_BIND_PORT is honored above the shard APP_PORT", () => {
      // The E2E runner sets APP_PORT per shard today and stays on that
      // contract; the precedence must still be explicit if a shard ever
      // opts into the managed-test entry.
      const config = loadRuntimeConfig({
        APP_MODE: "e2e",
        TEST_DATABASE_URL: "postgresql://exam:exam@localhost:5432/exam_e2e",
        TEST_API_BIND_PORT: "4567",
        APP_PORT: "3000",
      });
      expect(config.port).toBe(4567);
    });

    it("development ignores TEST_API_BIND_PORT — the dev bind stays DEV_API_PORT", () => {
      const config = loadRuntimeConfig({
        APP_MODE: "development",
        ...DEV_DB,
        TEST_API_BIND_PORT: "4567",
        DEV_API_PORT: "3100",
      });
      expect(config.port).toBe(3100);
    });

    it("fails fast on TEST_API_BIND_PORT=0 in production (test-only sentinel)", () => {
      expect(() =>
        loadRuntimeConfig({
          APP_MODE: "production",
          ...PROD,
          TEST_API_BIND_PORT: "0",
        }),
      ).toThrow(/TEST_API_BIND_PORT=0 is a managed-test/);
    });

    it("fails fast on TEST_API_BIND_PORT=abc (#566 shape)", () => {
      expect(() =>
        loadRuntimeConfig({
          APP_MODE: "test",
          ...TEST_MODE_DB,
          TEST_API_BIND_PORT: "abc",
        }),
      ).toThrow(/TEST_API_BIND_PORT must be a TCP port/);
    });

    it("fails fast on TEST_API_BIND_PORT=65536 (#566 shape)", () => {
      expect(() =>
        loadRuntimeConfig({
          APP_MODE: "test",
          ...TEST_MODE_DB,
          TEST_API_BIND_PORT: "65536",
        }),
      ).toThrow(/TEST_API_BIND_PORT must be a TCP port/);
    });

    it("counterfactual: invalid APP_PORT=0 must not fall back to 3000 (#566)", () => {
      expect(() =>
        loadRuntimeConfig({
          APP_MODE: "development",
          ...DEV_DB,
          APP_PORT: "0",
        }),
      ).toThrow(/APP_PORT must be a TCP port/);
    });

    it("valid explicit port values are still honored (#566)", () => {
      // Development: DEV_API_PORT drives the bind port.
      expect(
        loadRuntimeConfig({
          APP_MODE: "development",
          ...DEV_DB,
          DEV_API_PORT: "3101",
        }).port,
      ).toBe(3101);
      // Production: APP_PORT drives the bind port.
      expect(
        loadRuntimeConfig({
          APP_MODE: "production",
          ...PROD,
          APP_PORT: "3100",
        }).port,
      ).toBe(3100);
      // Boundary: port 1 and 65535 are valid.
      expect(
        loadRuntimeConfig({
          APP_MODE: "production",
          ...PROD,
          APP_PORT: "1",
        }).port,
      ).toBe(1);
      expect(
        loadRuntimeConfig({
          APP_MODE: "production",
          ...PROD,
          APP_PORT: "65535",
        }).port,
      ).toBe(65535);
    });

    it("empty APP_PORT is treated as unset → policy fallback (#566)", () => {
      const config = loadRuntimeConfig({
        APP_MODE: "development",
        ...DEV_DB,
        APP_PORT: "",
      });
      expect(config.port).toBe(3000);
    });
  });

  describe("PUBLIC_WEB_ORIGIN ownership", () => {
    it("follows VITE_PORT when unset in development (web port owner test)", () => {
      const config = loadRuntimeConfig({
        APP_MODE: "development",
        ...DEV_DB,
        VITE_PORT: "5273",
      });
      expect(config.publicWebOrigin.origin).toBe("http://localhost:5273");
    });

    it("explicit PUBLIC_WEB_ORIGIN wins over the VITE_PORT-derived default", () => {
      const config = loadRuntimeConfig({
        APP_MODE: "development",
        ...DEV_DB,
        VITE_PORT: "5273",
        PUBLIC_WEB_ORIGIN: "http://dev.example.local",
      });
      expect(config.publicWebOrigin.origin).toBe("http://dev.example.local");
    });
  });

  describe("CORS origin comma list (all modes)", () => {
    it("development comma list → string[]", () => {
      const config = loadRuntimeConfig({
        APP_MODE: "development",
        ...DEV_DB,
        CORS_ORIGIN: "http://localhost:5173,http://localhost:3000",
      });
      expect(config.cors.origin).toEqual([
        "http://localhost:5173",
        "http://localhost:3000",
      ]);
    });

    it("test comma list → string[]", () => {
      const config = loadRuntimeConfig({
        APP_MODE: "test",
        TEST_DATABASE_URL: "postgresql://t:t@h:5432/test_db",
        CORS_ORIGIN: "http://a,http://b",
      });
      expect(config.cors.origin).toEqual(["http://a", "http://b"]);
    });

    it("e2e comma list → string[]", () => {
      const config = loadRuntimeConfig({
        APP_MODE: "e2e",
        TEST_DATABASE_URL: "postgresql://t:t@h:5432/e2e_db",
        CORS_ORIGIN: "http://a,http://b",
      });
      expect(config.cors.origin).toEqual(["http://a", "http://b"]);
    });

    it("ci comma list → string[]", () => {
      const config = loadRuntimeConfig({
        APP_MODE: "ci",
        TEST_DATABASE_URL: "postgresql://t:t@h:5432/ci_db",
        CORS_ORIGIN: "http://a,http://b",
      });
      expect(config.cors.origin).toEqual(["http://a", "http://b"]);
    });

    it("production comma list → string[]", () => {
      const config = loadRuntimeConfig({
        APP_MODE: "production",
        JWT_SECRET: "s",
        DATABASE_URL: "postgresql://x",
        CORS_ORIGIN: "https://a.com,https://b.com",
        PUBLIC_WEB_ORIGIN: "https://a.com",
      });
      expect(config.cors.origin).toEqual(["https://a.com", "https://b.com"]);
    });

    it("trims whitespace and filters empty entries", () => {
      const config = loadRuntimeConfig({
        APP_MODE: "development",
        ...DEV_DB,
        CORS_ORIGIN: " http://a , , http://b ,",
      });
      expect(config.cors.origin).toEqual(["http://a", "http://b"]);
    });

    it("single value with no comma stays string", () => {
      const config = loadRuntimeConfig({
        APP_MODE: "development",
        ...DEV_DB,
        CORS_ORIGIN: "http://only",
      });
      expect(config.cors.origin).toBe("http://only");
    });

    it("comma value collapses to single string when only one survives", () => {
      const config = loadRuntimeConfig({
        APP_MODE: "development",
        ...DEV_DB,
        CORS_ORIGIN: "http://only,",
      });
      expect(config.cors.origin).toBe("http://only");
    });
    // "production missing CORS_ORIGIN still throws" is owned by the
    // "CORS origin fail-fast" describe above.
  });

  describe("DEPLOYMENT_MODE fail-fast", () => {
    it("unset -> singleTenant", () => {
      const config = loadRuntimeConfig({ APP_MODE: "development", ...DEV_DB });
      expect(config.mode).toBe("singleTenant");
    });

    it("singleTenant -> singleTenant", () => {
      const config = loadRuntimeConfig({
        APP_MODE: "development",
        ...DEV_DB,
        DEPLOYMENT_MODE: "singleTenant",
      });
      expect(config.mode).toBe("singleTenant");
    });

    it("trims whitespace before comparison", () => {
      const config = loadRuntimeConfig({
        APP_MODE: "development",
        ...DEV_DB,
        DEPLOYMENT_MODE: "  singleTenant  ",
      });
      expect(config.mode).toBe("singleTenant");
    });

    it("trims whitespace and rejects multiTenant", () => {
      expect(() =>
        loadRuntimeConfig({
          APP_MODE: "development",
          DEPLOYMENT_MODE: "  multiTenant  ",
        }),
      ).toThrow(/is not supported/);
    });

    it("multiTenant -> throws (single-tenant only)", () => {
      expect(() =>
        loadRuntimeConfig({
          APP_MODE: "development",
          DEPLOYMENT_MODE: "multiTenant",
        }),
      ).toThrow(/single-tenant \(singleTenant\)/);
    });

    it("invalid value -> throws", () => {
      expect(() =>
        loadRuntimeConfig({
          APP_MODE: "development",
          DEPLOYMENT_MODE: "saas",
        }),
      ).toThrow();
    });

    it("multiTenant error references the single-tenant deployment contract", () => {
      try {
        loadRuntimeConfig({
          APP_MODE: "development",
          DEPLOYMENT_MODE: "multiTenant",
        });
        throw new Error("expected throw");
      } catch (e) {
        const msg = String((e as Error).message);
        expect(msg).toMatch(/single-tenant/);
        expect(msg).toMatch(/singleTenant/);
      }
    });

    it("error message does not leak the raw env value", () => {
      try {
        loadRuntimeConfig({
          APP_MODE: "development",
          DEPLOYMENT_MODE: "secret-sensitive-value",
        });
        throw new Error("expected throw");
      } catch (e) {
        const msg = String((e as Error).message);
        expect(msg).not.toContain("secret-sensitive-value");
      }
    });
  });

  describe("rate limit positive integer validation", () => {
    // Enable/disable per mode is owned by the #567 matrix below; value
    // forwarding by its "RATE_LIMIT_MAX / RATE_LIMIT_WINDOW_MS are
    // forwarded" row. This describe owns only the numeric-validation
    // contract for RATE_LIMIT_MAX itself.

    it("undefined falls back to defaults", () => {
      const config = loadRuntimeConfig({ APP_MODE: "development", ...DEV_DB });
      expect(config.rateLimit.max).toBe(100);
      expect(config.rateLimit.timeWindow).toBe(60000);
    });

    it("empty string falls back", () => {
      const config = loadRuntimeConfig({
        APP_MODE: "development",
        ...DEV_DB,
        RATE_LIMIT_MAX: "",
        RATE_LIMIT_WINDOW_MS: "",
      });
      expect(config.rateLimit.max).toBe(100);
      expect(config.rateLimit.timeWindow).toBe(60000);
    });

    it("negative number fails fast", () => {
      expect(() =>
        loadRuntimeConfig({
          APP_MODE: "development",
          ...DEV_DB,
          RATE_LIMIT_MAX: "-5",
        }),
      ).toThrow(/RATE_LIMIT_MAX must be a positive integer/);
      expect(() =>
        loadRuntimeConfig({
          APP_MODE: "development",
          ...DEV_DB,
          RATE_LIMIT_WINDOW_MS: "-1000",
        }),
      ).toThrow(/RATE_LIMIT_WINDOW_MS must be a positive integer/);
    });

    it("zero fails fast", () => {
      expect(() =>
        loadRuntimeConfig({
          APP_MODE: "development",
          ...DEV_DB,
          RATE_LIMIT_MAX: "0",
        }),
      ).toThrow(/RATE_LIMIT_MAX must be a positive integer/);
      expect(() =>
        loadRuntimeConfig({
          APP_MODE: "development",
          ...DEV_DB,
          RATE_LIMIT_WINDOW_MS: "0",
        }),
      ).toThrow(/RATE_LIMIT_WINDOW_MS must be a positive integer/);
    });

    it("decimal fails fast", () => {
      expect(() =>
        loadRuntimeConfig({
          APP_MODE: "development",
          ...DEV_DB,
          RATE_LIMIT_MAX: "10.5",
        }),
      ).toThrow(/RATE_LIMIT_MAX must be a positive integer/);
      expect(() =>
        loadRuntimeConfig({
          APP_MODE: "development",
          ...DEV_DB,
          RATE_LIMIT_WINDOW_MS: "1000.7",
        }),
      ).toThrow(/RATE_LIMIT_WINDOW_MS must be a positive integer/);
    });

    it("non-numeric fails fast", () => {
      expect(() =>
        loadRuntimeConfig({
          APP_MODE: "development",
          ...DEV_DB,
          RATE_LIMIT_MAX: "abc",
        }),
      ).toThrow(/RATE_LIMIT_MAX must be a positive integer/);
      expect(() =>
        loadRuntimeConfig({
          APP_MODE: "development",
          ...DEV_DB,
          RATE_LIMIT_WINDOW_MS: "fast",
        }),
      ).toThrow(/RATE_LIMIT_WINDOW_MS must be a positive integer/);
    });
  });

  describe("rate limit authority matrix (#567)", () => {
    const PROD = {
      APP_MODE: "production",
      DATABASE_URL: "postgresql://p:p@h:5432/proddb",
      JWT_SECRET: "production-secret",
      CORS_ORIGIN: "https://example.com",
      PUBLIC_WEB_ORIGIN: "https://example.com",
    };

    // ── Production invariant: rate limiting CANNOT be disabled by env ──
    // prod×true is the #567 regression owner and the only production row
    // with decision power: the `mode === "production"` disjunct
    // short-circuits before the leaf is read, and prod×true is what kills
    // removal of that disjunct (mutation-calibrated; unset/false rows pass
    // that mutation).
    it("production + RATE_LIMIT_DISABLED=true → enabled (critical regression)", () => {
      const config = loadRuntimeConfig({
        ...PROD,
        RATE_LIMIT_DISABLED: "true",
      });
      expect(config.rateLimit.enabled).toBe(true);
    });

    // ── Development: RATE_LIMIT_DISABLED still controls the limiter ──
    it("development + unset → enabled", () => {
      const config = loadRuntimeConfig({
        APP_MODE: "development",
        ...DEV_DB,
      });
      expect(config.rateLimit.enabled).toBe(true);
    });

    it("development + false → enabled", () => {
      const config = loadRuntimeConfig({
        APP_MODE: "development",
        ...DEV_DB,
        RATE_LIMIT_DISABLED: "false",
      });
      expect(config.rateLimit.enabled).toBe(true);
    });

    it("development + true → disabled", () => {
      const config = loadRuntimeConfig({
        APP_MODE: "development",
        ...DEV_DB,
        RATE_LIMIT_DISABLED: "true",
      });
      expect(config.rateLimit.enabled).toBe(false);
    });

    it("development + 1 → disabled", () => {
      const config = loadRuntimeConfig({
        APP_MODE: "development",
        ...DEV_DB,
        RATE_LIMIT_DISABLED: "1",
      });
      expect(config.rateLimit.enabled).toBe(false);
    });

    // Test mode resolves the same non-e2e branch with the same truthyLeaf
    // parser as development, so the four development rows are its decision
    // owners (and the vitest helpers themselves pin RATE_LIMIT_DISABLED=true
    // in test mode on every integration run).

    // ── E2E: always disabled, regardless of RATE_LIMIT_DISABLED ──
    // e2e×false is the retained e2e row: it kills removal of the
    // `mode !== "e2e"` guard (mutation-calibrated; e2e×true passes that
    // mutation), pinning the E2E runner's limiter-off contract even when the
    // operator explicitly sets RATE_LIMIT_DISABLED=false.
    it("e2e + false → disabled", () => {
      const config = loadRuntimeConfig({
        APP_MODE: "e2e",
        TEST_DATABASE_URL: "postgresql://t:t@h:5432/e2e_db",
        RATE_LIMIT_DISABLED: "false",
      });
      expect(config.rateLimit.enabled).toBe(false);
    });

    // ── Production tuning controls survive (#567 scope boundary) ──
    it("production RATE_LIMIT_MAX / RATE_LIMIT_WINDOW_MS are forwarded", () => {
      const config = loadRuntimeConfig({
        ...PROD,
        RATE_LIMIT_MAX: "200",
        RATE_LIMIT_WINDOW_MS: "120000",
      });
      expect(config.rateLimit.enabled).toBe(true);
      expect(config.rateLimit.max).toBe(200);
      expect(config.rateLimit.timeWindow).toBe(120000);
    });
  });

  describe("resolveDatabaseUrlFromEnv (migration helper)", () => {
    it("returns TEST_DATABASE_URL in test mode", async () => {
      const { resolveDatabaseUrlFromEnv } = await import("./runtimeConfig.js");
      const url = resolveDatabaseUrlFromEnv({
        APP_MODE: "test",
        TEST_DATABASE_URL: "postgresql://t:t@h:5432/testdb",
      });
      expect(url).toBe("postgresql://t:t@h:5432/testdb");
    });

    it("returns DATABASE_URL in production", async () => {
      const { resolveDatabaseUrlFromEnv } = await import("./runtimeConfig.js");
      const url = resolveDatabaseUrlFromEnv({
        APP_MODE: "production",
        DATABASE_URL: "postgresql://p:p@h:5432/proddb",
      });
      expect(url).toBe("postgresql://p:p@h:5432/proddb");
    });

    it("throws in production when DATABASE_URL unset", async () => {
      const { resolveDatabaseUrlFromEnv } = await import("./runtimeConfig.js");
      expect(() =>
        resolveDatabaseUrlFromEnv({ APP_MODE: "production" }),
      ).toThrow(/DATABASE_URL is required/);
    });

    it("does NOT require JWT_SECRET / CORS_ORIGIN", async () => {
      const { resolveDatabaseUrlFromEnv } = await import("./runtimeConfig.js");
      const url = resolveDatabaseUrlFromEnv({
        APP_MODE: "production",
        DATABASE_URL: "postgresql://p:p@h:5432/proddb",
      });
      expect(url).toBe("postgresql://p:p@h:5432/proddb");
    });
  });

  describe("deployed config files do not default to multiTenant", () => {
    function readFile(rel: string): string {
      return readFileSync(join(REPO_ROOT, rel), "utf8");
    }

    it("docker-compose.yml does not default DEPLOYMENT_MODE to multiTenant", () => {
      const compose = readFile("docker-compose.yml");
      const line = compose.match(/DEPLOYMENT_MODE:.*$/m)?.[0] ?? "";
      expect(line).not.toMatch(/multiTenant/);
      expect(line).not.toMatch(/:-multiTenant/);
    });

    it(".env.example does not default DEPLOYMENT_MODE to multiTenant", () => {
      const env = readFile(".env.example");
      const deployLine = env.match(/^DEPLOYMENT_MODE=.*$/m)?.[0] ?? "";
      expect(deployLine).not.toMatch(/multiTenant/);
    });
  });

  describe("timezone (ADR-006)", () => {
    it("defaults APP_TIMEZONE to Asia/Shanghai when unset", () => {
      delete process.env.APP_TIMEZONE;
      resetRuntimeConfigForTest();
      const config = getRuntimeConfig();
      expect(config.timezone.timezone).toBe("Asia/Shanghai");
    });

    it("accepts a valid IANA timezone", () => {
      process.env.APP_TIMEZONE = "America/New_York";
      resetRuntimeConfigForTest();
      const config = getRuntimeConfig();
      expect(config.timezone.timezone).toBe("America/New_York");
    });

    it("accepts UTC as a valid IANA timezone", () => {
      process.env.APP_TIMEZONE = "UTC";
      resetRuntimeConfigForTest();
      const config = getRuntimeConfig();
      expect(config.timezone.timezone).toBe("UTC");
    });

    it("trims whitespace around APP_TIMEZONE", () => {
      process.env.APP_TIMEZONE = "  Asia/Shanghai  ";
      resetRuntimeConfigForTest();
      const config = getRuntimeConfig();
      expect(config.timezone.timezone).toBe("Asia/Shanghai");
    });

    it("fails fast on an invalid (non-IANA) APP_TIMEZONE", () => {
      process.env.APP_TIMEZONE = "Not/A/Real/Zone";
      resetRuntimeConfigForTest();
      expect(() => getRuntimeConfig()).toThrow(/Invalid APP_TIMEZONE/);
    });

    it("fails fast on empty APP_TIMEZONE by falling back to default (not error)", () => {
      // Empty string is treated as unset -> default, not invalid.
      process.env.APP_TIMEZONE = "   ";
      resetRuntimeConfigForTest();
      const config = getRuntimeConfig();
      expect(config.timezone.timezone).toBe("Asia/Shanghai");
    });
  });

  describe("deployed config files declare APP_TIMEZONE / TZ baseline (ADR-006)", () => {
    function readFile(rel: string): string {
      return readFileSync(join(REPO_ROOT, rel), "utf8");
    }

    it(".env.example declares APP_TIMEZONE and TZ with Asia/Shanghai default", () => {
      const env = readFile(".env.example");
      expect(env).toMatch(/APP_TIMEZONE=Asia\/Shanghai/);
      expect(env).toMatch(/TZ=Asia\/Shanghai/);
      // Must not recommend ambiguous abbreviations.
      expect(env).not.toMatch(/APP_TIMEZONE=CST/);
    });

    it("docker-compose.yml sets APP_TIMEZONE/TZ on app and TZ/PGTZ on db", () => {
      const compose = readFile("docker-compose.yml");
      expect(compose).toMatch(
        /APP_TIMEZONE:\s*\$\{APP_TIMEZONE:-Asia\/Shanghai\}/,
      );
      expect(compose).toMatch(/TZ:\s*\$\{TZ:-Asia\/Shanghai\}/);
      expect(compose).toMatch(/PGTZ:\s*\$\{APP_TIMEZONE:-Asia\/Shanghai\}/);
    });
  });

  describe("email config", () => {
    it("defaults to disabled + fake transport + success fake mode + safe TLS", () => {
      resetRuntimeConfigForTest();
      const config = getRuntimeConfig();
      expect(config.email.enabled).toBe(false);
      expect(config.email.transport).toBe("fake");
      expect(config.email.fakeMode).toBe("success");
      expect(config.email.from).toBe("no-reply@example.local");
      expect(config.email.fromName).toBe("Exam Platform");
      expect(config.email.maxAttempts).toBe(3);
      expect(config.email.retryBaseSeconds).toBe(60);
      expect(config.email.fakeDelayMs).toBe(0);
      expect(config.email.smtp).toBeNull();
    });

    it("defaults the loop shutdown budget to the #351 contract value (8s)", () => {
      resetRuntimeConfigForTest();
      const config = getRuntimeConfig();
      // INVARIANT (#351 shutdown budget contract): loop 8s + audit drain
      // 10s + DB close 10s must stay below compose stop_grace_period (45s).
      // The compose-side budget is convention (docker-compose.yml); this
      // test pins the in-app default that must stay below it.
      expect(config.emailWorker.shutdownTimeoutMs).toBe(8000);
    });

    it("parses EMAIL_FAKE_DELAY_MS as a non-negative integer", () => {
      process.env.EMAIL_FAKE_DELAY_MS = "750";
      resetRuntimeConfigForTest();
      const config = getRuntimeConfig();
      expect(config.email.fakeDelayMs).toBe(750);
    });

    it("fails fast on a negative EMAIL_FAKE_DELAY_MS", () => {
      process.env.EMAIL_FAKE_DELAY_MS = "-1";
      resetRuntimeConfigForTest();
      expect(() => getRuntimeConfig()).toThrow();
    });

    it("fails fast on a non-numeric EMAIL_FAKE_DELAY_MS", () => {
      process.env.EMAIL_FAKE_DELAY_MS = "soon";
      resetRuntimeConfigForTest();
      expect(() => getRuntimeConfig()).toThrow();
    });

    it("parses EMAIL_FAKE_SEND_ENTERED_FILE as an optional path (empty = disabled)", () => {
      process.env.EMAIL_FAKE_SEND_ENTERED_FILE = "/tmp/exam-send-entered";
      resetRuntimeConfigForTest();
      expect(getRuntimeConfig().email.fakeSendEnteredFile).toBe(
        "/tmp/exam-send-entered",
      );
      delete process.env.EMAIL_FAKE_SEND_ENTERED_FILE;
      resetRuntimeConfigForTest();
      expect(getRuntimeConfig().email.fakeSendEnteredFile).toBe("");
    });

    it("enabled=true + transport=fake parses without SMTP config", () => {
      process.env.EMAIL_ENABLED = "true";
      process.env.EMAIL_TRANSPORT = "fake";
      resetRuntimeConfigForTest();
      const config = getRuntimeConfig();
      expect(config.email.enabled).toBe(true);
      expect(config.email.transport).toBe("fake");
      expect(config.email.smtp).toBeNull();
    });

    it("enabled=true + transport=smtp parses a full SMTP config", () => {
      process.env.EMAIL_ENABLED = "true";
      process.env.EMAIL_TRANSPORT = "smtp";
      process.env.SMTP_HOST = "smtp.example.com";
      process.env.SMTP_PORT = "587";
      process.env.SMTP_SECURE = "false";
      process.env.SMTP_USER = "u";
      process.env.SMTP_PASSWORD = "p";
      process.env.SMTP_REQUIRE_TLS = "true";
      process.env.SMTP_TLS_REJECT_UNAUTHORIZED = "true";
      process.env.SMTP_TLS_SERVERNAME = "";
      process.env.SMTP_CONNECTION_TIMEOUT_MS = "10000";
      process.env.SMTP_GREETING_TIMEOUT_MS = "10000";
      process.env.SMTP_SOCKET_TIMEOUT_MS = "10000";
      resetRuntimeConfigForTest();
      const config = getRuntimeConfig();
      expect(config.email.transport).toBe("smtp");
      expect(config.email.smtp).toMatchObject({
        host: "smtp.example.com",
        port: 587,
        secure: false,
        user: "u",
        password: "p",
        requireTls: true,
        tlsRejectUnauthorized: true,
        tlsServername: null,
        connectionTimeoutMs: 10000,
        greetingTimeoutMs: 10000,
        socketTimeoutMs: 10000,
      });
    });

    it("fails fast on an unsupported EMAIL_TRANSPORT", () => {
      process.env.EMAIL_ENABLED = "true";
      process.env.EMAIL_TRANSPORT = "ses";
      resetRuntimeConfigForTest();
      expect(() => getRuntimeConfig()).toThrow();
    });

    it("fails fast when transport=smtp but SMTP_HOST is missing", () => {
      process.env.EMAIL_ENABLED = "true";
      process.env.EMAIL_TRANSPORT = "smtp";
      delete process.env.SMTP_HOST;
      resetRuntimeConfigForTest();
      expect(() => getRuntimeConfig()).toThrow(/SMTP_HOST/);
    });

    it("fails fast on a non-numeric SMTP_PORT", () => {
      process.env.EMAIL_ENABLED = "true";
      process.env.EMAIL_TRANSPORT = "smtp";
      process.env.SMTP_HOST = "smtp.example.com";
      process.env.SMTP_PORT = "not-a-port";
      resetRuntimeConfigForTest();
      expect(() => getRuntimeConfig()).toThrow();
    });

    it("fails fast on a non-boolean SMTP_SECURE", () => {
      process.env.EMAIL_ENABLED = "true";
      process.env.EMAIL_TRANSPORT = "smtp";
      process.env.SMTP_HOST = "smtp.example.com";
      process.env.SMTP_PORT = "587";
      process.env.SMTP_SECURE = "yes";
      resetRuntimeConfigForTest();
      expect(() => getRuntimeConfig()).toThrow();
    });

    it("fails fast on an unsupported EMAIL_FAKE_MODE", () => {
      process.env.EMAIL_ENABLED = "true";
      process.env.EMAIL_TRANSPORT = "fake";
      process.env.EMAIL_FAKE_MODE = "maybe";
      resetRuntimeConfigForTest();
      expect(() => getRuntimeConfig()).toThrow();
    });

    it("fails fast when EMAIL_MAX_ATTEMPTS < 1", () => {
      process.env.EMAIL_MAX_ATTEMPTS = "0";
      resetRuntimeConfigForTest();
      expect(() => getRuntimeConfig()).toThrow();
    });

    it("fails fast when EMAIL_RETRY_BASE_SECONDS < 1", () => {
      process.env.EMAIL_RETRY_BASE_SECONDS = "0";
      resetRuntimeConfigForTest();
      expect(() => getRuntimeConfig()).toThrow();
    });

    it("tlsServername is parsed when set, null when empty", () => {
      process.env.EMAIL_ENABLED = "true";
      process.env.EMAIL_TRANSPORT = "smtp";
      process.env.SMTP_HOST = "smtp.example.com";
      process.env.SMTP_TLS_SERVERNAME = "smtp.real.com";
      resetRuntimeConfigForTest();
      const config = getRuntimeConfig();
      expect(config.email.smtp?.tlsServername).toBe("smtp.real.com");
    });

    // ── Test-mode hard guard ────────────────────────────────────────────
    // In test/e2e/ci mode, EMAIL_TRANSPORT=smtp MUST be forced to "fake"
    // even if the env is misconfigured (e.g. a dev .env with real SMTP
    // credentials leaks into the test runtime). This prevents tests from
    // building a real nodemailer transport and potentially sending real mail
    // via POST /api/email/test. See email-config.md §6 / §3.2.
    it("forces transport=fake in test mode even when env says smtp", () => {
      process.env.APP_MODE = "test";
      process.env.TEST_DATABASE_URL = "postgresql://t:t@h:5432/testdb";
      process.env.EMAIL_ENABLED = "true";
      process.env.EMAIL_TRANSPORT = "smtp";
      process.env.SMTP_HOST = "smtp.example.com";
      process.env.SMTP_USER = "u";
      process.env.SMTP_PASSWORD = "p";
      resetRuntimeConfigForTest();
      const config = getRuntimeConfig();
      expect(config.email.transport).toBe("fake");
      // SMTP config is not assembled under fake transport.
      expect(config.email.smtp).toBeNull();
    });

    // P7-S2-D — Email lease sanity guard (fail-fast).
    //
    // EMAIL_WORKER_LOCK_TIMEOUT_MS must be strictly greater than the sum of
    // the modeled SMTP phase timeouts (connection + greeting + socket),
    // otherwise a lease that cannot even cover those phases makes mid-send
    // reclaim all but certain. This is a BEST-EFFORT sanity guard, NOT a
    // reclaim-safety proof: nodemailer's DNS phase (dnsTimeout, default
    // 30000ms) is not modeled and socketTimeout is inactivity-only, so an
    // alive worker can still be reclaimed via either residual window — that
    // is the documented at-least-once delivery boundary, not a config error.
    describe("email worker lease guard", () => {
      function smtpEnv(overrides: Record<string, string> = {}) {
        return {
          // loadRuntimeConfig only PARSES the URL (never connects); point it
          // at the test DB to keep the fixture from ever naming the dev DB.
          DATABASE_URL: "postgresql://exam:exam@localhost:5432/exam_test",
          EMAIL_ENABLED: "true",
          EMAIL_TRANSPORT: "smtp",
          SMTP_HOST: "smtp.example.com",
          SMTP_USER: "u",
          SMTP_PASSWORD: "p",
          SMTP_CONNECTION_TIMEOUT_MS: "10000",
          SMTP_GREETING_TIMEOUT_MS: "10000",
          SMTP_SOCKET_TIMEOUT_MS: "10000",
          ...overrides,
        };
      }

      it("accepts lock timeout greater than the SMTP timeout sum (default 300s > 30s)", () => {
        const config = loadRuntimeConfig(smtpEnv());
        expect(config.emailWorker.lockTimeoutMs).toBe(300000);
      });

      it("rejects lock timeout equal to the SMTP timeout sum (30000 <= 30000)", () => {
        expect(() =>
          loadRuntimeConfig(smtpEnv({ EMAIL_WORKER_LOCK_TIMEOUT_MS: "30000" })),
        ).toThrow(/EMAIL_WORKER_LOCK_TIMEOUT_MS/);
      });

      it("rejects lock timeout below the SMTP timeout sum", () => {
        expect(() =>
          loadRuntimeConfig(smtpEnv({ EMAIL_WORKER_LOCK_TIMEOUT_MS: "15000" })),
        ).toThrow(/EMAIL_WORKER_LOCK_TIMEOUT_MS/);
      });

      it("accepts a lock timeout above the modeled SMTP sum (guard passes; not a reclaim-safety proof)", () => {
        const config = loadRuntimeConfig(
          smtpEnv({ EMAIL_WORKER_LOCK_TIMEOUT_MS: "60000" }),
        );
        expect(config.emailWorker.lockTimeoutMs).toBe(60000);
      });

      it("does not enforce the guard for non-SMTP (fake) transport", () => {
        const config = loadRuntimeConfig(
          smtpEnv({
            EMAIL_TRANSPORT: "fake",
            EMAIL_WORKER_LOCK_TIMEOUT_MS: "15000",
          }),
        );
        expect(config.email.transport).toBe("fake");
        expect(config.emailWorker.lockTimeoutMs).toBe(15000);
      });
    });
  });

  describe("redis config", () => {
    /** Minimal valid env so loadRuntimeConfig can resolve a database URL. */
    function redisEnv(
      overrides: Record<string, string> = {},
    ): NodeJS.ProcessEnv {
      return {
        DATABASE_URL: "postgresql://exam:exam@localhost:5432/exam",
        ...overrides,
      };
    }

    it("defaults to off when REDIS_URL is unset", () => {
      const config = loadRuntimeConfig(redisEnv());
      expect(config.redis.mode).toBe("off");
      expect(config.redis.url).toBeNull();
    });

    it("defaults to optional when REDIS_URL is set", () => {
      const config = loadRuntimeConfig(
        redisEnv({ REDIS_URL: "redis://localhost:6379" }),
      );
      expect(config.redis.mode).toBe("optional");
      expect(config.redis.url).toBe("redis://localhost:6379");
    });

    it("REDIS_MODE=off disables Redis even when REDIS_URL is set (rollback lever)", () => {
      const config = loadRuntimeConfig(
        redisEnv({ REDIS_MODE: "off", REDIS_URL: "redis://localhost:6379" }),
      );
      expect(config.redis.mode).toBe("off");
    });

    it("REDIS_MODE=optional requires REDIS_URL", () => {
      expect(() =>
        loadRuntimeConfig(redisEnv({ REDIS_MODE: "optional" })),
      ).toThrow(/REDIS_MODE=optional requires REDIS_URL/);
    });

    it("REDIS_MODE=required requires REDIS_URL", () => {
      expect(() =>
        loadRuntimeConfig(redisEnv({ REDIS_MODE: "required" })),
      ).toThrow(/REDIS_MODE=required requires REDIS_URL/);
    });

    it("REDIS_MODE=required with REDIS_URL resolves as required", () => {
      const config = loadRuntimeConfig(
        redisEnv({
          REDIS_MODE: "required",
          REDIS_URL: "redis://localhost:6379",
        }),
      );
      expect(config.redis.mode).toBe("required");
    });

    it("rejects an unknown REDIS_MODE value", () => {
      expect(() =>
        loadRuntimeConfig(
          redisEnv({ REDIS_MODE: "sometimes", REDIS_URL: "redis://x:6379" }),
        ),
      ).toThrow(/REDIS_MODE must be "off", "optional" or "required"/);
    });

    it("keeps REDIS_KEY_PREFIX and defaults the bounded timeouts", () => {
      const config = loadRuntimeConfig(
        redisEnv({
          REDIS_URL: "redis://localhost:6379",
          REDIS_KEY_PREFIX: "exam:prod:",
        }),
      );
      expect(config.redis.keyPrefix).toBe("exam:prod:");
      expect(config.redis.connectTimeoutMs).toBe(2000);
      expect(config.redis.commandTimeoutMs).toBe(1000);
      expect(config.redis.startupTimeoutMs).toBe(8000);
    });

    it("honors explicit timeout overrides", () => {
      const config = loadRuntimeConfig(
        redisEnv({
          REDIS_URL: "redis://localhost:6379",
          REDIS_CONNECT_TIMEOUT_MS: "300",
          REDIS_COMMAND_TIMEOUT_MS: "200",
          REDIS_STARTUP_TIMEOUT_MS: "1500",
        }),
      );
      expect(config.redis.connectTimeoutMs).toBe(300);
      expect(config.redis.commandTimeoutMs).toBe(200);
      expect(config.redis.startupTimeoutMs).toBe(1500);
    });

    it("fails fast on a non-numeric timeout", () => {
      expect(() =>
        loadRuntimeConfig(
          redisEnv({
            REDIS_URL: "redis://x:6379",
            REDIS_COMMAND_TIMEOUT_MS: "abc",
          }),
        ),
      ).toThrow(/REDIS_COMMAND_TIMEOUT_MS must be a positive integer/);
    });
  });
});

describe("trusted proxy CIDR resolution (#546)", () => {
  const baseEnv = {
    APP_MODE: "test",
    TEST_DATABASE_URL: "postgresql://t:t@h:5432/testdb",
  };

  it("TRUSTED_PROXY_CIDRS unset or empty resolves to an empty list", () => {
    expect(loadRuntimeConfig(baseEnv).trustedProxy.cidrs).toEqual([]);
    expect(
      loadRuntimeConfig({ ...baseEnv, TRUSTED_PROXY_CIDRS: "" }).trustedProxy
        .cidrs,
    ).toEqual([]);
  });

  it("parses a comma-separated CIDR list, trimming whitespace and dropping empties", () => {
    const config = loadRuntimeConfig({
      ...baseEnv,
      TRUSTED_PROXY_CIDRS: " 10.0.0.0/8 , 192.168.1.0/24,",
    });
    expect(config.trustedProxy.cidrs).toEqual(["10.0.0.0/8", "192.168.1.0/24"]);
  });

  it("accepts bare IPs and IPv6 CIDRs", () => {
    const config = loadRuntimeConfig({
      ...baseEnv,
      TRUSTED_PROXY_CIDRS: "10.1.2.3, 2001:db8::/32",
    });
    expect(config.trustedProxy.cidrs).toEqual(["10.1.2.3", "2001:db8::/32"]);
  });

  it("fails fast on a malformed entry, naming the offender", () => {
    expect(() =>
      loadRuntimeConfig({
        ...baseEnv,
        TRUSTED_PROXY_CIDRS: "10.0.0.0/8, not-an-address",
      }),
    ).toThrow(/not-an-address/);
  });

  it("fails fast on an out-of-range prefix length", () => {
    expect(() =>
      loadRuntimeConfig({ ...baseEnv, TRUSTED_PROXY_CIDRS: "10.0.0.0/33" }),
    ).toThrow(/10\.0\.0\.0\/33/);
  });

  it("fails fast on an entry with host bits set — silent subnet broadening is a trust-boundary mistake", () => {
    expect(() =>
      loadRuntimeConfig({ ...baseEnv, TRUSTED_PROXY_CIDRS: "10.0.0.1/8" }),
    ).toThrow(/10\.0\.0\.1\/8/);
  });

  it("fails fast on trust-all IPv4 — 0.0.0.0/0 has no bounded-proxy reading", () => {
    expect(() =>
      loadRuntimeConfig({ ...baseEnv, TRUSTED_PROXY_CIDRS: "0.0.0.0/0" }),
    ).toThrow(/trusts every address/);
  });

  it("fails fast on trust-all IPv6 — ::/0 has no bounded-proxy reading", () => {
    expect(() =>
      loadRuntimeConfig({ ...baseEnv, TRUSTED_PROXY_CIDRS: "::/0" }),
    ).toThrow(/trusts every address/);
  });

  it("resolveTrustProxyOption: empty list → false; non-empty → the CIDR array", () => {
    expect(resolveTrustProxyOption(loadRuntimeConfig(baseEnv))).toBe(false);
    expect(
      resolveTrustProxyOption(
        loadRuntimeConfig({ ...baseEnv, TRUSTED_PROXY_CIDRS: "10.0.0.0/8" }),
      ),
    ).toEqual(["10.0.0.0/8"]);
  });
});

describe("bootstrap capability append parsing (#645 / ADR-030 D7)", () => {
  const baseEnv = {
    APP_MODE: "test",
    TEST_DATABASE_URL: "postgresql://t:t@h:5432/testdb",
  };

  it("PRODUCT_CAPABILITIES_APPEND unset or empty resolves to an empty list (no append)", () => {
    expect(loadRuntimeConfig(baseEnv).product.appendCapabilities).toEqual([]);
    expect(
      loadRuntimeConfig({ ...baseEnv, PRODUCT_CAPABILITIES_APPEND: "" }).product
        .appendCapabilities,
    ).toEqual([]);
  });

  it("parses a comma-separated list, trimming whitespace and dropping empties", () => {
    const config = loadRuntimeConfig({
      ...baseEnv,
      PRODUCT_CAPABILITIES_APPEND: " admission.roster , attempt.single_device,",
    });
    expect(config.product.appendCapabilities).toEqual([
      "admission.roster",
      "attempt.single_device",
    ]);
  });

  it("does not validate vocabulary here — an unknown value still parses and fails later at the domain boundary", () => {
    // runtimeConfig owns only the list shape; the domain resolver module is
    // the single vocabulary/pairing authority and fails closed at startup.
    const config = loadRuntimeConfig({
      ...baseEnv,
      PRODUCT_CAPABILITIES_APPEND: "totally.bogus",
    });
    expect(config.product.appendCapabilities).toEqual(["totally.bogus"]);
  });

  it("keeps the preset leaf independent of the append leaf", () => {
    const config = loadRuntimeConfig({
      ...baseEnv,
      PRODUCT_PRESET: "minimal",
      PRODUCT_CAPABILITIES_APPEND: "admission.roster,attempt.single_device",
    });
    expect(config.product.preset).toBe("minimal");
    expect(config.product.appendCapabilities).toEqual([
      "admission.roster",
      "attempt.single_device",
    ]);
  });
});

describe("federation deployment guard (ADR-031 D3.1 :859-869 / P11 ruling, #645 PR-4)", () => {
  // LaunchGrant is a bearer assertion delivered through the browser, so the
  // D3.1 deployment prerequisites are fail-closed at startup: appending
  // admission.federated requires a non-empty FEDERATION_AUDIENCE (the aud
  // claim authority) AND a publicWebOrigin that is https — with the P11
  // ruling that a PURE loopback origin (host exactly localhost / 127.0.0.1 /
  // [::1], port-independent, no subdomain relaxation) is treated as meeting
  // the transport requirement, matching the browser's secure-context notion
  // of http://localhost. Non-loopback http (LAN included) always fails
  // closed, and no NODE_ENV / APP_MODE value bypasses the guard — the pilot
  // lane must exercise the real startup validation path.
  const prodEnv = (origin: string) => ({
    APP_MODE: "production",
    DATABASE_URL: "postgresql://p:p@h:5432/proddb",
    JWT_SECRET: "production-secret",
    CORS_ORIGIN: origin,
    PUBLIC_WEB_ORIGIN: origin,
  });

  it("fails startup when admission.federated is appended without FEDERATION_AUDIENCE (D3.1 :868-869)", () => {
    expect(() =>
      loadRuntimeConfig({
        ...prodEnv("https://exam.example.edu"),
        PRODUCT_CAPABILITIES_APPEND: "admission.federated",
      }),
    ).toThrow(/FEDERATION_AUDIENCE/);
  });

  it("fails startup on a non-loopback http origin (LAN IP) even with an audience (P11 fail-closed)", () => {
    expect(() =>
      loadRuntimeConfig({
        ...prodEnv("http://192.168.1.20"),
        PRODUCT_CAPABILITIES_APPEND: "admission.federated",
        FEDERATION_AUDIENCE: "https://issuer.example",
      }),
    ).toThrow();
  });

  it("fails startup on a non-loopback http hostname origin even with an audience", () => {
    expect(() =>
      loadRuntimeConfig({
        ...prodEnv("http://exam.school.lan:8080"),
        PRODUCT_CAPABILITIES_APPEND: "admission.federated",
        FEDERATION_AUDIENCE: "https://issuer.example",
      }),
    ).toThrow();
  });

  it("does not relax the loopback set to subdomains of localhost", () => {
    expect(() =>
      loadRuntimeConfig({
        ...prodEnv("http://localhost.exam.example"),
        PRODUCT_CAPABILITIES_APPEND: "admission.federated",
        FEDERATION_AUDIENCE: "https://issuer.example",
      }),
    ).toThrow();
  });

  it("starts with a loopback http origin and an audience (P11 positive branch)", () => {
    const config = loadRuntimeConfig({
      ...prodEnv("http://localhost:3000"),
      PRODUCT_CAPABILITIES_APPEND: "admission.federated",
      FEDERATION_AUDIENCE: "https://issuer.example",
    });
    expect(config.federation.audience).toBe("https://issuer.example");
    // Cookie Secure semantics stay origin-derived (P11): a loopback http
    // origin is NOT secure and must not flip the transport-policy bit.
    expect(config.publicWebOrigin.isSecure).toBe(false);
  });

  it("starts with an https origin and an audience (D3.1 :861-862)", () => {
    const config = loadRuntimeConfig({
      ...prodEnv("https://exam.example.edu"),
      PRODUCT_CAPABILITIES_APPEND: "admission.federated",
      FEDERATION_AUDIENCE: "https://issuer.example",
    });
    expect(config.federation.audience).toBe("https://issuer.example");
    expect(config.publicWebOrigin.isSecure).toBe(true);
  });

  it("projects an empty audience when FEDERATION_AUDIENCE is unset (empty-semantic default)", () => {
    // docker-compose.yml forwards ${FEDERATION_AUDIENCE:-}, so a deployment
    // that never appends admission.federated sees an empty audience, never
    // an undefined leaf (config-contract operator binding).
    const config = loadRuntimeConfig(prodEnv("http://192.168.1.20"));
    expect(config.product.appendCapabilities).toEqual([]);
    expect(config.federation.audience).toBe("");
  });

  it("does not restrict the origin or require an audience when admission.federated is not appended", () => {
    // D3.1 :866-867: an HTTP LAN deployment fully supports account / roster /
    // provisional admission — the guard engages on the append only.
    const config = loadRuntimeConfig(prodEnv("http://192.168.1.20"));
    expect(config.publicWebOrigin.isSecure).toBe(false);
    expect(config.product.appendCapabilities).toEqual([]);
  });

  it("has no NODE_ENV / APP_MODE bypass — the guard engages whatever the mode (P11)", () => {
    // Test-like modes walk the same startup validation path.
    expect(() =>
      loadRuntimeConfig({
        APP_MODE: "e2e",
        TEST_DATABASE_URL: "postgresql://t:t@h:5432/e2edb",
        PRODUCT_CAPABILITIES_APPEND: "admission.federated",
      }),
    ).toThrow(/FEDERATION_AUDIENCE/);
    // NODE_ENV is only a fallback signal; flipping it must not disable the
    // guard when APP_MODE is authoritative production.
    expect(() =>
      loadRuntimeConfig({
        ...prodEnv("http://192.168.1.20"),
        NODE_ENV: "development",
        PRODUCT_CAPABILITIES_APPEND: "admission.federated",
        FEDERATION_AUDIENCE: "https://issuer.example",
      }),
    ).toThrow();
  });
});

describe("external result deployment guard (ADR-031 D3.1 :870-873 / D8.4 :1641-1650, #645 PR-5)", () => {
  // Appending integration.external_result makes a NEW product commitment
  // (configuring issuer webhooks and enqueueing deliveries), so the D3.1
  // deployment prerequisites are fail-closed at startup: the signing private
  // key, the signing algorithm (asymmetric closed set, D3.1/Q2 ruling — the
  // same family as issuer-side verification) and the kid that upstream trust
  // stores select by are ALL required when the capability is appended,
  // missing ones named. The guard keys on the append list, never the run
  // mode (the federation guard's P11 invariant): a deployment that never
  // appends the capability starts normally with empty-semantic defaults.
  // The delivery loop tunables (retry base/multiplier/cap/max attempts,
  // per-send timeout, scan interval, per-issuer processing cap, batch/lock/
  // shutdown budget) resolve at the D8.4 design defaults and stay operator-
  // configurable through the same settings → runtimeConfig → compose chain.
  const EXTERNAL_RESULT_RSA_KEY = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const TEST_SIGNING_PRIVATE_KEY = EXTERNAL_RESULT_RSA_KEY.privateKey.export({
    type: "pkcs8",
    format: "pem",
  }) as string;
  const TEST_SIGNING_KID = "exam-result-key-2026-12";

  const signingEnv = {
    EXTERNAL_RESULT_SIGNING_PRIVATE_KEY: TEST_SIGNING_PRIVATE_KEY,
    EXTERNAL_RESULT_SIGNING_ALGORITHM: "RS256",
    EXTERNAL_RESULT_SIGNING_KID: TEST_SIGNING_KID,
  };

  const prodEnv = (origin: string) => ({
    APP_MODE: "production",
    DATABASE_URL: "postgresql://p:p@h:5432/proddb",
    JWT_SECRET: "production-secret",
    CORS_ORIGIN: origin,
    PUBLIC_WEB_ORIGIN: origin,
  });

  it("fails startup when integration.external_result is appended without EXTERNAL_RESULT_SIGNING_PRIVATE_KEY, naming the leaf (D3.1 :870)", () => {
    expect(() =>
      loadRuntimeConfig({
        ...prodEnv("https://exam.example.edu"),
        PRODUCT_CAPABILITIES_APPEND: "integration.external_result",
        EXTERNAL_RESULT_SIGNING_ALGORITHM: "RS256",
        EXTERNAL_RESULT_SIGNING_KID: TEST_SIGNING_KID,
      }),
    ).toThrow(/EXTERNAL_RESULT_SIGNING_PRIVATE_KEY/);
  });

  it("fails startup when integration.external_result is appended without EXTERNAL_RESULT_SIGNING_ALGORITHM, naming the leaf (D3.1 :870)", () => {
    expect(() =>
      loadRuntimeConfig({
        ...prodEnv("https://exam.example.edu"),
        PRODUCT_CAPABILITIES_APPEND: "integration.external_result",
        EXTERNAL_RESULT_SIGNING_PRIVATE_KEY: TEST_SIGNING_PRIVATE_KEY,
        EXTERNAL_RESULT_SIGNING_KID: TEST_SIGNING_KID,
      }),
    ).toThrow(/EXTERNAL_RESULT_SIGNING_ALGORITHM/);
  });

  it("fails startup when integration.external_result is appended without EXTERNAL_RESULT_SIGNING_KID, naming the leaf (D3.1 :870-871)", () => {
    // The kid is what upstream trust stores select by (D8.5): an unnamed
    // deployment key cannot be rotated against, so it is required too.
    expect(() =>
      loadRuntimeConfig({
        ...prodEnv("https://exam.example.edu"),
        PRODUCT_CAPABILITIES_APPEND: "integration.external_result",
        EXTERNAL_RESULT_SIGNING_PRIVATE_KEY: TEST_SIGNING_PRIVATE_KEY,
        EXTERNAL_RESULT_SIGNING_ALGORITHM: "RS256",
      }),
    ).toThrow(/EXTERNAL_RESULT_SIGNING_KID/);
  });

  it("rejects a signing algorithm outside the asymmetric closed set even with all three leaves set (D3.1 :828 algorithm ruling)", () => {
    // Q2 ruling: the signing family is asymmetric-only (RS256 | ES256) so
    // the deployment never stores a shared symmetric secret; HS256 / none
    // must fail closed at startup, not at first delivery.
    for (const rejected of ["HS256", "none"]) {
      expect(() =>
        loadRuntimeConfig({
          ...prodEnv("https://exam.example.edu"),
          PRODUCT_CAPABILITIES_APPEND: "integration.external_result",
          ...signingEnv,
          EXTERNAL_RESULT_SIGNING_ALGORITHM: rejected,
        }),
      ).toThrow(/EXTERNAL_RESULT_SIGNING_ALGORITHM/);
    }
  });

  it("starts when integration.external_result is appended with all three signing leaves and projects the external result group", () => {
    const config = loadRuntimeConfig({
      ...prodEnv("https://exam.example.edu"),
      PRODUCT_CAPABILITIES_APPEND: "integration.external_result",
      ...signingEnv,
    });
    expect(config.externalResult.signingPrivateKey).toBe(
      TEST_SIGNING_PRIVATE_KEY,
    );
    expect(config.externalResult.signingAlgorithm).toBe("RS256");
    expect(config.externalResult.signingKid).toBe(TEST_SIGNING_KID);
    // Default empty allowed networks = only public webhook targets pass
    // (D3.1 :872-873); private targets need an explicit allow list.
    expect(config.externalResult.webhookAllowedCidrs).toEqual([]);
  });

  it("starts without the append with empty-semantic defaults and the D8.4 design-default loop tunables", () => {
    // The compose forwards every leaf as ${EXTERNAL_RESULT_...:-}, so a
    // deployment that never appends the capability sees empty defaults,
    // never undefined leaves (config-contract operator binding).
    const config = loadRuntimeConfig(prodEnv("http://192.168.1.20"));
    expect(config.product.appendCapabilities).toEqual([]);
    expect(config.externalResult.signingPrivateKey).toBe("");
    expect(config.externalResult.signingAlgorithm).toBe("");
    expect(config.externalResult.signingKid).toBe("");
    expect(config.externalResult.webhookAllowedCidrs).toEqual([]);
    // D8.4 :1641-1650 design defaults (operator-configurable): bounded
    // exponential backoff 30s × 2 capped at 1h, at most 24 attempts, 10s
    // per-send timeout, and the sibling-loop (emailWorker / heartbeat
    // scanner) defaults for batch, lock, scan interval, per-issuer
    // processing cap and shutdown budget.
    expect(config.externalResult.retryBaseSeconds).toBe(30);
    expect(config.externalResult.retryMultiplier).toBe(2);
    expect(config.externalResult.retryCapSeconds).toBe(3600);
    expect(config.externalResult.maxAttempts).toBe(24);
    expect(config.externalResult.sendTimeoutMs).toBe(10000);
    expect(config.externalResult.scanIntervalMs).toBe(30000);
    expect(config.externalResult.maxProcessingPerIssuer).toBe(4);
    expect(config.externalResult.batchSize).toBe(20);
    expect(config.externalResult.lockTimeoutMs).toBe(300000);
    expect(config.externalResult.shutdownTimeoutMs).toBe(8000);
  });

  it("does not require the signing leaves when integration.external_result is not appended (guard keys on the append list)", () => {
    // D3.1 :866-867 discipline: the guard engages on the append only — a
    // deployment that sets the leaves without appending still starts (the
    // values are inert), and an appending deployment fails whatever the
    // values' presence elsewhere.
    const config = loadRuntimeConfig({
      ...prodEnv("http://192.168.1.20"),
      ...signingEnv,
    });
    expect(config.product.appendCapabilities).toEqual([]);
    expect(config.externalResult.signingPrivateKey).toBe(
      TEST_SIGNING_PRIVATE_KEY,
    );
    expect(config.externalResult.signingAlgorithm).toBe("RS256");
    expect(config.externalResult.signingKid).toBe(TEST_SIGNING_KID);
  });

  it("parses a non-empty webhook allowed-networks list (private targets need an explicit allow list, D3.1 :872-873)", () => {
    const config = loadRuntimeConfig({
      ...prodEnv("https://exam.example.edu"),
      PRODUCT_CAPABILITIES_APPEND: "integration.external_result",
      ...signingEnv,
      EXTERNAL_RESULT_WEBHOOK_ALLOWED_CIDRS: "10.0.0.0/8, 192.168.1.0/24",
    });
    expect(config.externalResult.webhookAllowedCidrs).toEqual([
      "10.0.0.0/8",
      "192.168.1.0/24",
    ]);
  });

  it("has no NODE_ENV / APP_MODE bypass — the guard engages whatever the mode (P11 invariant)", () => {
    // Test-like modes walk the same startup validation path: appending the
    // capability without the signing leaves fails in e2e/test modes too.
    expect(() =>
      loadRuntimeConfig({
        APP_MODE: "e2e",
        TEST_DATABASE_URL: "postgresql://t:t@h:5432/e2edb",
        PRODUCT_CAPABILITIES_APPEND: "integration.external_result",
      }),
    ).toThrow(/EXTERNAL_RESULT_SIGNING_PRIVATE_KEY/);
  });
});

describe("database timeout budget (#1109)", () => {
  it("defaults to the bounded budgets (connect 10s, statement 30s, query deadline 15s)", () => {
    const config = loadRuntimeConfig({
      APP_MODE: "test",
      TEST_DATABASE_URL: "postgresql://t:t@h:5432/testdb",
    });
    expect(config.database.connectTimeoutMs).toBe(10_000);
    expect(config.database.statementTimeoutMs).toBe(30_000);
    expect(config.database.queryDeadlineMs).toBe(15_000);
  });

  it("honors environment overrides for all three budgets", () => {
    const config = loadRuntimeConfig({
      APP_MODE: "test",
      TEST_DATABASE_URL: "postgresql://t:t@h:5432/testdb",
      DB_CONNECT_TIMEOUT_MS: "3000",
      DB_STATEMENT_TIMEOUT_MS: "120000",
      DB_QUERY_DEADLINE_MS: "0",
    });
    expect(config.database.connectTimeoutMs).toBe(3_000);
    expect(config.database.statementTimeoutMs).toBe(120_000);
    // 0 is the documented disable value (driver as-built for that knob).
    expect(config.database.queryDeadlineMs).toBe(0);
  });

  it("rejects non-positive connect timeouts and negative budgets", () => {
    expect(() =>
      loadRuntimeConfig({
        APP_MODE: "test",
        TEST_DATABASE_URL: "postgresql://t:t@h:5432/testdb",
        DB_CONNECT_TIMEOUT_MS: "0",
      }),
    ).toThrow(/DB_CONNECT_TIMEOUT_MS/);
    expect(() =>
      loadRuntimeConfig({
        APP_MODE: "test",
        TEST_DATABASE_URL: "postgresql://t:t@h:5432/testdb",
        DB_QUERY_DEADLINE_MS: "-5",
      }),
    ).toThrow(/DB_QUERY_DEADLINE_MS/);
  });
});
