import { describe, expect, it } from "vitest";
import {
  resolveSettings,
  settingsLeaves,
  SETTINGS,
  SettingsError,
} from "./settings.js";

/**
 * Independent behavioral oracle for the semantic settings model (#370).
 *
 * Expectations are HARDCODED product values (587, 30000, Asia/Shanghai, …) —
 * never read back from the model — so a semantic default change fails here
 * and forces human review, exactly like runtimeConfig.test.ts does for the
 * assembled config. Contract-level projection checks live in
 * scripts/repository-contract/config-contract.mjs, not here.
 */

const DEV = false; // non-production context

describe("settings model shape", () => {
  it("exposes exactly the seven semantic groups", () => {
    expect(Object.keys(SETTINGS)).toEqual([
      "auth",
      "app",
      "database",
      "redis",
      "email",
      "emailWorker",
      "externalResult",
    ]);
  });

  it("every leaf key equals its env name (the config ABI)", () => {
    for (const [groupName, group] of Object.entries(SETTINGS)) {
      for (const leafName of Object.keys(group)) {
        const leaf = settingsLeaves().get(leafName);
        expect(
          leaf,
          `${groupName}.${leafName} must be a registered leaf`,
        ).toBeDefined();
      }
    }
  });

  it("classifies secrets", () => {
    expect(settingsLeaves().get("JWT_SECRET")?.secret).toBe(true);
    expect(settingsLeaves().get("SMTP_PASSWORD")?.secret).toBe(true);
    expect(settingsLeaves().get("LAUNCHPAD_SETUP_TOKEN")?.secret).toBe(true);
    // The external-result signing private key is a deployment secret
    // (ADR-031 D3.1 :870, #645 PR-5); the kid is public JWS-header material.
    expect(
      settingsLeaves().get("EXTERNAL_RESULT_SIGNING_PRIVATE_KEY")?.secret,
    ).toBe(true);
    expect(settingsLeaves().get("EXTERNAL_RESULT_SIGNING_KID")?.secret).toBe(
      false,
    );
    expect(settingsLeaves().get("SMTP_HOST")?.secret).toBe(false);
  });

  it("classifies production bindings", () => {
    const binding = (name: string) => settingsLeaves().get(name)?.binding;
    expect(binding("JWT_SECRET")).toBe("required");
    expect(binding("SMTP_PORT")).toBe("operator");
    expect(binding("PUBLIC_WEB_ORIGIN")).toBe("derived");
    expect(binding("CORS_ORIGIN")).toBe("derived");
    // Topology-derived: the deployment owns the trusted-proxy value (the
    // bundled production Compose defaults it to its own pinned subnet).
    expect(binding("TRUSTED_PROXY_CIDRS")).toBe("derived");
    expect(binding("NODE_ENV")).toBe("fixed");
    expect(binding("APP_PORT")).toBe("fixed");
    expect(binding("VITE_PORT")).toBe("dev-only");
    expect(binding("DEV_API_PORT")).toBe("dev-only");
    expect(binding("DATABASE_URL")).toBe("composed");
    expect(binding("APP_MODE")).toBe("fixed");
    expect(binding("API_DOCS_ENABLED")).toBe("dev-only");
    // Operator-supplied deployment product configuration (the compose stack
    // must forward both; #645 / ADR-030 D7 append channel).
    expect(binding("PRODUCT_PRESET")).toBe("operator");
    expect(binding("PRODUCT_CAPABILITIES_APPEND")).toBe("operator");
    // COOKIE_SECURE was deleted: cookie transport derives from the canonical
    // origin scheme (runtimeConfig), never from a second env authority.
    expect(settingsLeaves().get("COOKIE_SECURE")).toBeUndefined();
  });

  it("documents raw defaults for the leaves that have one", () => {
    const raw = (name: string) => settingsLeaves().get(name)?.defaultRaw;
    expect(raw("SMTP_PORT")).toBe("587");
    expect(raw("APP_TIMEZONE")).toBe("Asia/Shanghai");
    expect(raw("EMAIL_WORKER_SHUTDOWN_TIMEOUT_MS")).toBe("8000");
    expect(raw("HEARTBEAT_TIMEOUT_MS")).toBe("60000");
    expect(raw("SMTP_REQUIRE_TLS")).toBe("true");
    expect(raw("REDIS_STARTUP_TIMEOUT_MS")).toBe("8000");
    // Dependent / delegated leaves have no static default.
    expect(raw("DEADLINE_SCAN_INTERVAL_MS")).toBeNull();
    expect(raw("PUBLIC_WEB_ORIGIN")).toBeNull();
    expect(raw("DATABASE_URL")).toBeNull();
  });
});

describe("resolveSettings primitives", () => {
  it("returns every hardcoded product default in development", () => {
    const s = resolveSettings({}, DEV);
    expect(s.auth.JWT_SECRET).toBe("development-only-change-me");
    expect(s.app.HOST).toBe("0.0.0.0");
    expect(s.app.APP_TIMEZONE).toBe("Asia/Shanghai");
    expect(s.app.HEARTBEAT_SCAN_INTERVAL_MS).toBe(30000);
    expect(s.app.HEARTBEAT_TIMEOUT_MS).toBe(60000);
    expect(s.app.DEADLINE_SCAN_INTERVAL_MS).toBeUndefined();
    expect(s.app.RATE_LIMIT_MAX).toBe(100);
    expect(s.app.RATE_LIMIT_WINDOW_MS).toBe(60000);
    expect(s.app.VITE_PORT).toBe("5173");
    expect(s.redis.REDIS_URL).toBeNull();
    expect(s.redis.REDIS_MODE).toBeUndefined();
    expect(s.redis.REDIS_CONNECT_TIMEOUT_MS).toBe(2000);
    expect(s.redis.REDIS_COMMAND_TIMEOUT_MS).toBe(1000);
    expect(s.redis.REDIS_STARTUP_TIMEOUT_MS).toBe(8000);
    expect(s.email.EMAIL_TRANSPORT).toBe("fake");
    expect(s.email.EMAIL_FAKE_MODE).toBe("success");
    // Test-only witness seam (#482): disabled unless a deployment test sets it.
    expect(s.email.EMAIL_FAKE_SEND_ENTERED_FILE).toBe("");
    expect(s.email.EMAIL_FROM).toBe("no-reply@example.local");
    expect(s.email.EMAIL_FROM_NAME).toBe("Exam Platform");
    expect(s.email.SMTP_PORT).toBe(587);
    expect(s.email.SMTP_SECURE).toBe(false);
    expect(s.email.SMTP_REQUIRE_TLS).toBe(true);
    expect(s.email.SMTP_TLS_REJECT_UNAUTHORIZED).toBe(true);
    expect(s.email.SMTP_CONNECTION_TIMEOUT_MS).toBe(10000);
    expect(s.emailWorker.EMAIL_WORKER_POLL_INTERVAL_MS).toBe(5000);
    expect(s.emailWorker.EMAIL_WORKER_BATCH_SIZE).toBe(20);
    expect(s.emailWorker.EMAIL_WORKER_LOCK_TIMEOUT_MS).toBe(300000);
    expect(s.emailWorker.EMAIL_WORKER_HEARTBEAT_STALE_MS).toBe(60000);
    expect(s.emailWorker.EMAIL_WORKER_SHUTDOWN_TIMEOUT_MS).toBe(8000);
    // External result delivery (ADR-031 D3.1 :870-873 / D8.4 :1641-1650,
    // #645 PR-5): empty-semantic signing defaults and the D8.4 design-default
    // loop tunables. The algorithm enum resolves undefined when unset — the
    // "" empty-semantic projection belongs to the runtimeConfig facade.
    expect(s.externalResult.EXTERNAL_RESULT_SIGNING_PRIVATE_KEY).toBe("");
    expect(s.externalResult.EXTERNAL_RESULT_SIGNING_ALGORITHM).toBeUndefined();
    expect(s.externalResult.EXTERNAL_RESULT_SIGNING_KID).toBe("");
    expect(s.externalResult.EXTERNAL_RESULT_WEBHOOK_ALLOWED_CIDRS).toBe("");
    expect(s.externalResult.EXTERNAL_RESULT_RETRY_BASE_SECONDS).toBe(30);
    expect(s.externalResult.EXTERNAL_RESULT_RETRY_MULTIPLIER).toBe(2);
    expect(s.externalResult.EXTERNAL_RESULT_RETRY_CAP_SECONDS).toBe(3600);
    expect(s.externalResult.EXTERNAL_RESULT_MAX_ATTEMPTS).toBe(24);
    expect(s.externalResult.EXTERNAL_RESULT_SEND_TIMEOUT_MS).toBe(10000);
    expect(s.externalResult.EXTERNAL_RESULT_SCAN_INTERVAL_MS).toBe(30000);
    expect(s.externalResult.EXTERNAL_RESULT_MAX_PROCESSING_PER_ISSUER).toBe(4);
    expect(s.externalResult.EXTERNAL_RESULT_BATCH_SIZE).toBe(20);
    expect(s.externalResult.EXTERNAL_RESULT_LOCK_TIMEOUT_MS).toBe(300000);
    expect(s.externalResult.EXTERNAL_RESULT_SHUTDOWN_TIMEOUT_MS).toBe(8000);
  });

  it("treats set-but-empty values as unset (Compose ${KEY:-} forwards)", () => {
    const s = resolveSettings(
      {
        SMTP_PORT: "  ",
        APP_TIMEZONE: "",
        EMAIL_TRANSPORT: "",
        REDIS_URL: "   ",
        RATE_LIMIT_MAX: "",
        SMTP_REQUIRE_TLS: " ",
      },
      DEV,
    );
    expect(s.email.SMTP_PORT).toBe(587);
    expect(s.app.APP_TIMEZONE).toBe("Asia/Shanghai");
    expect(s.email.EMAIL_TRANSPORT).toBe("fake");
    expect(s.redis.REDIS_URL).toBeNull();
    expect(s.app.RATE_LIMIT_MAX).toBe(100);
    expect(s.email.SMTP_REQUIRE_TLS).toBe(true);
  });

  it("honors explicit values over defaults", () => {
    const s = resolveSettings(
      {
        SMTP_PORT: "2525",
        APP_TIMEZONE: "UTC",
        EMAIL_TRANSPORT: "smtp",
        REDIS_URL: "redis://localhost:6379",
        LAUNCHPAD_SETUP_TOKEN: "  tok  ",
      },
      DEV,
    );
    expect(s.email.SMTP_PORT).toBe(2525);
    expect(s.app.APP_TIMEZONE).toBe("UTC");
    expect(s.email.EMAIL_TRANSPORT).toBe("smtp");
    expect(s.redis.REDIS_URL).toBe("redis://localhost:6379");
    expect(s.app.LAUNCHPAD_SETUP_TOKEN).toBe("tok");
  });

  it("strict positive ints throw on garbage (RATE_LIMIT_MAX, SMTP_PORT, etc.)", () => {
    expect(() => resolveSettings({ RATE_LIMIT_MAX: "abc" }, DEV)).toThrow(
      SettingsError,
    );
    expect(() => resolveSettings({ SMTP_PORT: "abc" }, DEV)).toThrow(
      SettingsError,
    );
    expect(() => resolveSettings({ EMAIL_FAKE_DELAY_MS: "-1" }, DEV)).toThrow(
      SettingsError,
    );
  });

  it("strict booleans reject anything but true/false", () => {
    expect(() => resolveSettings({ SMTP_SECURE: "yes" }, DEV)).toThrow(
      /SMTP_SECURE must be "true" or "false"/,
    );
    // Truthy booleans never throw — a typo means false, not startup death.
    expect(
      resolveSettings({ EMAIL_ENABLED: "yes" }, DEV).email.EMAIL_ENABLED,
    ).toBe(false);
    expect(
      resolveSettings({ EMAIL_ENABLED: "1" }, DEV).email.EMAIL_ENABLED,
    ).toBe(true);
  });

  it("enums fail fast with the documented message shape", () => {
    expect(() => resolveSettings({ REDIS_MODE: "sometimes" }, DEV)).toThrow(
      /REDIS_MODE must be "off", "optional" or "required"/,
    );
    expect(() => resolveSettings({ EMAIL_TRANSPORT: "ses" }, DEV)).toThrow(
      /EMAIL_TRANSPORT must be "fake" or "smtp"/,
    );
    // The external-result signing algorithm is an asymmetric-only closed
    // set (ADR-031 D3.1 :828 ruling, #645 PR-5) — HS256/none never resolve.
    expect(() =>
      resolveSettings({ EXTERNAL_RESULT_SIGNING_ALGORITHM: "HS256" }, DEV),
    ).toThrow(/EXTERNAL_RESULT_SIGNING_ALGORITHM must be "RS256" or "ES256"/);
    expect(() =>
      resolveSettings({ DEPLOYMENT_MODE: "multiTenant" }, DEV),
    ).toThrow(/single-tenant/);
    // The raw value must not leak for the deployment-mode misconfiguration.
    try {
      resolveSettings({ DEPLOYMENT_MODE: "secret-sensitive-value" }, DEV);
      throw new Error("expected throw");
    } catch (e) {
      expect(String((e as Error).message)).not.toContain(
        "secret-sensitive-value",
      );
    }
  });

  it("validates IANA timezones against the runtime ICU database", () => {
    expect(
      resolveSettings({ APP_TIMEZONE: "America/New_York" }, DEV).app
        .APP_TIMEZONE,
    ).toBe("America/New_York");
    expect(() =>
      resolveSettings({ APP_TIMEZONE: "Not/A/Real/Zone" }, DEV),
    ).toThrow(/Invalid APP_TIMEZONE/);
  });

  it("validates PUBLIC_WEB_ORIGIN as an absolute origin when set", () => {
    expect(
      resolveSettings({ PUBLIC_WEB_ORIGIN: "http://localhost:3101" }, DEV).app
        .PUBLIC_WEB_ORIGIN,
    ).toBe("http://localhost:3101");
    // Trailing slashes are trimmed; paths/search are rejected.
    expect(
      resolveSettings({ PUBLIC_WEB_ORIGIN: "https://exam.corp/" }, DEV).app
        .PUBLIC_WEB_ORIGIN,
    ).toBe("https://exam.corp");
    expect(() =>
      resolveSettings({ PUBLIC_WEB_ORIGIN: "exam.corp" }, DEV),
    ).toThrow(/absolute origin/);
    expect(() =>
      resolveSettings({ PUBLIC_WEB_ORIGIN: "http://exam.corp/path" }, DEV),
    ).toThrow(/absolute origin/);
    // Unset in non-production stays undefined — the dev default is derived
    // from VITE_PORT by runtime policy (dependent default).
    expect(resolveSettings({}, DEV).app.PUBLIC_WEB_ORIGIN).toBeUndefined();
  });

  it("fails fast on production-required leaves, in the pinned order", () => {
    // JWT_SECRET → CORS_ORIGIN → PUBLIC_WEB_ORIGIN (historic precedence).
    expect(() => resolveSettings({}, true)).toThrow(
      /JWT_SECRET is required in production/,
    );
    expect(() => resolveSettings({ JWT_SECRET: "s" }, true)).toThrow(
      /CORS_ORIGIN is required in production/,
    );
    expect(() =>
      resolveSettings({ JWT_SECRET: "s", CORS_ORIGIN: "https://a" }, true),
    ).toThrow(/PUBLIC_WEB_ORIGIN is required in production/);
  });

  it("resolves optional TCP ports to undefined so policy owns the fallback chain", () => {
    const unset = resolveSettings({}, false);
    expect(unset.app.APP_PORT).toBeUndefined();
    expect(unset.app.DEV_API_PORT).toBeUndefined();
    expect(resolveSettings({ APP_PORT: "3000" }, false).app.APP_PORT).toBe(
      3000,
    );
    expect(
      resolveSettings({ DEV_API_PORT: "3100" }, false).app.DEV_API_PORT,
    ).toBe(3100);
    // Empty/whitespace is treated as unset → undefined (not a parse error).
    expect(
      resolveSettings({ APP_PORT: "" }, false).app.APP_PORT,
    ).toBeUndefined();
    expect(
      resolveSettings({ APP_PORT: "  " }, false).app.APP_PORT,
    ).toBeUndefined();
    // Invalid port input MUST fail fast (#566) — it must never masquerade
    // as absent and fall through to the policy default.
    expect(() => resolveSettings({ APP_PORT: "not-a-port" }, false)).toThrow(
      SettingsError,
    );
    expect(() => resolveSettings({ APP_PORT: "0" }, false)).toThrow(
      SettingsError,
    );
    expect(() => resolveSettings({ APP_PORT: "65536" }, false)).toThrow(
      SettingsError,
    );
    expect(() => resolveSettings({ APP_PORT: "1.5" }, false)).toThrow(
      SettingsError,
    );
    expect(() => resolveSettings({ DEV_API_PORT: "abc" }, false)).toThrow(
      SettingsError,
    );
    expect(() => resolveSettings({ DEV_API_PORT: "0" }, false)).toThrow(
      SettingsError,
    );
    expect(() => resolveSettings({ DEV_API_PORT: "65536" }, false)).toThrow(
      SettingsError,
    );
    // Counterfactual: invalid APP_PORT must not let DEV_API_PORT win.
    expect(() =>
      resolveSettings({ APP_PORT: "abc", DEV_API_PORT: "3101" }, false),
    ).toThrow(SettingsError);
  });

  it("NODE_ENV maps leniently to the narrow env union", () => {
    expect(resolveSettings({ NODE_ENV: "production" }, DEV).app.NODE_ENV).toBe(
      "production",
    );
    expect(resolveSettings({ NODE_ENV: "test" }, DEV).app.NODE_ENV).toBe(
      "test",
    );
    expect(resolveSettings({ NODE_ENV: "staging" }, DEV).app.NODE_ENV).toBe(
      "development",
    );
    expect(resolveSettings({}, DEV).app.NODE_ENV).toBe("development");
  });

  it("delegated leaves resolve to undefined and never throw", () => {
    const s = resolveSettings(
      {
        DATABASE_URL: "postgresql://x",
        TEST_DATABASE_URL: "postgresql://t",
        APP_MODE: "production",
      },
      false,
    );
    expect(s.database.DATABASE_URL).toBeUndefined();
    expect(s.database.TEST_DATABASE_URL).toBeUndefined();
    expect(s.app.APP_MODE).toBeUndefined();
  });
});
