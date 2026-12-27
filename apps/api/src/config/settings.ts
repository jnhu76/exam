/**
 * Application semantic settings — the ONE model of what the API runtime
 * reads from the environment (#370).
 *
 * This module owns, per leaf: the env name (the property key), the primitive
 * parser, the semantic default, runtime requiredness, and the value-supply
 * class (how a deployment may supply the value). It deliberately owns NOTHING
 * about topologies: no WSL ports, no CI job names, no Compose service wiring —
 * profiles produce environment VALUES, this module defines MEANING.
 *
 * Consumption contract:
 *   - `runtimeConfig.ts` is the ONLY runtime consumer; it layers cross-field
 *     and mode policy on top of `resolveSettings()` (see its header).
 *   - `scripts/repository-contract/config-contract.mjs` imports this file
 *     directly (Node ≥23.6 strips erasable type syntax, so the module is
 *     loadable from plain .mjs without a build step). It therefore MUST NOT
 *     import workspace packages — that constraint is what keeps the contract
 *     gate runnable in a fresh checkout before any `pnpm build`.
 *     Consequently this file defines no enum/namespace/parameter-property
 *     syntax (not erasable) and throws plain `SettingsError`s, which
 *     runtimeConfig wraps into `RuntimeConfigError` for callers.
 *
 * INVARIANT: an empty or whitespace-only env value is UNSET. A set-but-empty
 * variable (Compose `${KEY:-}` forwards, dotenv templates) must resolve to
 * the semantic default, never to a parse error. This mirrors the established
 * TEST_DATABASE_URL contract ("set-but-empty counts as unset").
 *
 * Cross-field constraints (smtp ⇒ SMTP_HOST, redis mode/url relations,
 * worker lease inequality, heartbeat divisibility, dependent defaults such
 * as DEADLINE_SCAN_INTERVAL_MS ← HEARTBEAT_SCAN_INTERVAL_MS) are runtime
 * POLICY and live in runtimeConfig.ts — this model stays primitive.
 */

/**
 * How this application setting may obtain a deployment value — a
 * topology-neutral value-supply class. It answers "How may this setting be
 * supplied in a deployment?", never "what must docker-compose.yml do?" — the
 * Docker/Compose mapping of these classes lives ONLY in
 * scripts/repository-contract/config-contract.mjs.
 *
 * - operator: the operator supplies it through the deployment environment;
 *             the runtime falls back to the semantic default when unset.
 * - required: production-required — a deployment must supply it or startup
 *             fails fast.
 * - derived:  the deployment derives the value (e.g. from the published
 *             port) because the runtime's own default would be a dev-time
 *             value.
 * - fixed:    the deployment hardcodes a stable identity value (e.g. the
 *             production mode marker).
 * - composed: the deployment composes the value from other variables.
 * - dev-only: only read in non-production; never present in a deployment.
 */
export type SettingSupply =
  | "operator"
  | "required"
  | "derived"
  | "fixed"
  | "composed"
  | "dev-only";

export type SettingValue = string | number | boolean | null | undefined;

/** Error thrown for invalid/missing settings; runtimeConfig wraps it. */
export class SettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SettingsError";
  }
}

export interface ResolveContext {
  /** Production runs fail fast on `requiredInProduction` leaves. */
  readonly isProduction: boolean;
  /** The env name being resolved (the SETTINGS property key). */
  readonly envName: string;
}

export interface SettingLeaf<T = SettingValue> {
  /** Primitive kind label — human/contract diagnostics, not a parser. */
  readonly kind: string;
  /** Parse + validate the raw string; empty means unset (see INVARIANT). */
  readonly resolve: (raw: string | undefined, ctx: ResolveContext) => T;
  /**
   * Raw (env-string form) semantic default, or null when the leaf has no
   * static default (delegated/dependent-derived leaves). Contract checks
   * compare Compose fallback literals against this — never a second copy.
   */
  readonly defaultRaw: string | null;
  /** When true, a missing/empty value fails fast in production. */
  readonly requiredInProduction: boolean;
  /** Secret value — must never be echoed in logs/errors. */
  readonly secret: boolean;
  /** Value-supply class (how a deployment may supply this setting). */
  readonly binding: SettingSupply;
  /**
   * When set, resolution of this env var is owned by the named module
   * (e.g. @exam/db); the leaf exists for enumeration/contract purposes
   * only and resolve() always yields undefined. Orthogonal to `binding`,
   * which describes the supply class regardless of who resolves.
   */
  readonly delegatedTo?: string;
}

export interface LeafOptions {
  readonly requiredInProduction?: boolean;
  readonly secret?: boolean;
  readonly binding?: SettingSupply;
}

interface LeafContext {
  readonly envName: string;
}

function isEmpty(raw: string | undefined): boolean {
  return raw === undefined || raw.trim() === "";
}

function requiredMessage(envName: string): string {
  return `${envName} is required in production`;
}

// ── Primitive leaf factories ────────────────────────────────────────────────
// Only the primitives the runtime actually consumes exist here. Adding a new
// one requires a real consumer first (config-contract fails unconsumed
// leaves), so this set does not grow speculatively.

function stringLeaf(
  defaultValue: string,
  opts: LeafOptions & { trim?: boolean } = {},
): SettingLeaf<string> {
  const {
    trim = false,
    requiredInProduction = false,
    secret = false,
    binding = "operator",
  } = opts;
  return {
    kind: trim ? "trimmed-string" : "string",
    resolve: (raw, ctx) => {
      if (isEmpty(raw)) {
        if (requiredInProduction && ctx.isProduction) {
          throw new SettingsError(requiredMessage(ctx.envName));
        }
        return defaultValue;
      }
      const value = raw as string;
      return trim ? value.trim() : value;
    },
    defaultRaw: defaultValue,

    requiredInProduction,
    secret,
    binding,
  };
}

/** Secret string whose absence in production fails fast. */
function secretStringLeaf(
  defaultValue: string,
  requiredInProduction: boolean,
): SettingLeaf<string> {
  return stringLeaf(defaultValue, {
    trim: false,
    secret: true,
    binding: requiredInProduction ? "required" : "operator",
    requiredInProduction,
  });
}

/**
 * Lenient boolean: only "true"/"1" (case-sensitive) are truthy; anything
 * else — including garbage — is false. Used for switches where a typo must
 * not take the deployment down.
 */
function truthyLeaf(opts: LeafOptions = {}): SettingLeaf<boolean> {
  const {
    requiredInProduction = false,
    secret = false,
    binding = "operator",
  } = opts;
  return {
    kind: "truthy-bool",
    resolve: (raw, ctx) => {
      if (isEmpty(raw)) {
        if (requiredInProduction && ctx.isProduction) {
          throw new SettingsError(requiredMessage(ctx.envName));
        }
        return false;
      }
      const value = (raw as string).trim();
      return value === "true" || value === "1";
    },
    defaultRaw: "false",

    requiredInProduction,
    secret,
    binding,
  };
}

/**
 * Strict boolean: exactly "true"/"false" (case-sensitive). A misspelled
 * value is a misconfiguration and fails fast instead of silently coercing.
 */
function strictBoolLeaf(
  defaultValue: boolean,
  opts: LeafOptions = {},
): SettingLeaf<boolean> {
  const {
    requiredInProduction = false,
    secret = false,
    binding = "operator",
  } = opts;
  return {
    kind: "strict-bool",
    resolve: (raw, ctx) => {
      if (isEmpty(raw)) {
        if (requiredInProduction && ctx.isProduction) {
          throw new SettingsError(requiredMessage(ctx.envName));
        }
        return defaultValue;
      }
      const value = (raw as string).trim();
      if (value === "true") return true;
      if (value === "false") return false;
      throw new SettingsError(
        `${ctx.envName} must be "true" or "false" (got: ${raw})`,
      );
    },
    defaultRaw: defaultValue ? "true" : "false",

    requiredInProduction,
    secret,
    binding,
  };
}

/**
 * Strict TCP/UDP port number (1–65535). Unset/empty resolves to `undefined`
 * so runtime policy can apply a dependent default (APP_PORT ?? DEV_API_PORT ??
 * 3000); `defaultRaw` documents the semantic fallback for contracts.
 *
 * INVARIANT: an explicit but invalid value (non-numeric, 0, out-of-range)
 * must fail fast at startup — it must never masquerade as absent and fall
 * through to the policy default (the forbidden transition #566).
 */
function tcpPortLeaf(
  fallback: number,
  opts: LeafOptions = {},
): SettingLeaf<number | undefined> {
  const {
    requiredInProduction = false,
    secret = false,
    binding = "operator",
  } = opts;
  return {
    kind: "tcp-port",
    resolve: (raw, ctx) => {
      if (isEmpty(raw)) {
        if (requiredInProduction && ctx.isProduction) {
          throw new SettingsError(requiredMessage(ctx.envName));
        }
        return undefined;
      }
      const trimmed = (raw as string).trim();
      if (!/^\d+$/.test(trimmed)) {
        throw new SettingsError(
          `${ctx.envName} must be a TCP port (1–65535); got: ${raw}`,
        );
      }
      const n = Number(trimmed);
      if (!Number.isFinite(n) || n < 1 || n > 65535) {
        throw new SettingsError(
          `${ctx.envName} must be a TCP port (1–65535); got: ${raw}`,
        );
      }
      return n;
    },
    defaultRaw: String(fallback),

    requiredInProduction,
    secret,
    binding,
  };
}

/**
 * Managed-test bind port (#1119 T1). Like a TCP port leaf, PLUS the single
 * legal `0` sentinel — valid ONLY on this leaf and only in non-production
 * modes. `0` is the kernel-allocation request (`listen(0)`): the process
 * itself becomes the port owner at bind time, eliminating every
 * probe-then-release-then-bind window. It is the single write entry a test
 * harness uses to request an ephemeral bind; the child reports the actual
 * address from its own listen record.
 *
 * INVARIANT (kept from #566, different from this leaf): APP_PORT and
 * DEV_API_PORT still REJECT `0` — a deployment port is an operator identity
 * and must never masquerade as "absent" or "any". Only the managed-test
 * profile may ask the kernel to choose.
 */
function testBindPortLeaf(): SettingLeaf<number | undefined> {
  return {
    kind: "test-bind-port",
    resolve: (raw, ctx) => {
      if (isEmpty(raw)) {
        return undefined;
      }
      const trimmed = (raw as string).trim();
      if (!/^\d+$/.test(trimmed)) {
        throw new SettingsError(
          `${ctx.envName} must be a TCP port (1–65535) or 0 (test-only kernel allocation); got: ${raw}`,
        );
      }
      const n = Number(trimmed);
      if (n === 0) {
        if (ctx.isProduction) {
          throw new SettingsError(
            `${ctx.envName}=0 is a managed-test kernel-allocation sentinel and is invalid in production`,
          );
        }
        return 0;
      }
      if (!Number.isFinite(n) || n < 1 || n > 65535) {
        throw new SettingsError(
          `${ctx.envName} must be a TCP port (1–65535) or 0 (test-only kernel allocation); got: ${raw}`,
        );
      }
      return n;
    },
    defaultRaw: null,
    requiredInProduction: false,
    secret: false,
    // Non-production supply only; a deployment never sets it
    // (config-contract enforces Compose absence).
    binding: "dev-only",
  };
}

/** Strict positive integer (≥1): non-numeric/non-positive values throw. */
function posIntLeaf(
  defaultValue: number,
  opts: LeafOptions = {},
): SettingLeaf<number> {
  const {
    requiredInProduction = false,
    secret = false,
    binding = "operator",
  } = opts;
  return {
    kind: "strict-positive-int",
    resolve: (raw, ctx) => {
      if (isEmpty(raw)) {
        if (requiredInProduction && ctx.isProduction) {
          throw new SettingsError(requiredMessage(ctx.envName));
        }
        return defaultValue;
      }
      const trimmed = (raw as string).trim();
      if (!/^\d+$/.test(trimmed)) {
        throw new SettingsError(
          `${ctx.envName} must be a positive integer (got: ${raw})`,
        );
      }
      const n = Number(trimmed);
      if (!Number.isFinite(n) || n <= 0) {
        throw new SettingsError(
          `${ctx.envName} must be a positive integer (got: ${raw})`,
        );
      }
      return n;
    },
    defaultRaw: String(defaultValue),

    requiredInProduction,
    secret,
    binding,
  };
}

/**
 * Strict positive integer with NO static default: resolves to `undefined`
 * when unset so runtime policy can apply a dependent default
 * (DEADLINE_SCAN_INTERVAL_MS defaults to HEARTBEAT_SCAN_INTERVAL_MS).
 */
function optionalPosIntLeaf(
  opts: LeafOptions = {},
): SettingLeaf<number | undefined> {
  const {
    requiredInProduction = false,
    secret = false,
    binding = "operator",
  } = opts;
  return {
    kind: "optional-positive-int",
    resolve: (raw, ctx) => {
      if (isEmpty(raw)) {
        if (requiredInProduction && ctx.isProduction) {
          throw new SettingsError(requiredMessage(ctx.envName));
        }
        return undefined;
      }
      const trimmed = (raw as string).trim();
      if (!/^\d+$/.test(trimmed)) {
        throw new SettingsError(
          `${ctx.envName} must be a positive integer (got: ${raw})`,
        );
      }
      const n = Number(trimmed);
      if (!Number.isFinite(n) || n <= 0) {
        throw new SettingsError(
          `${ctx.envName} must be a positive integer (got: ${raw})`,
        );
      }
      return n;
    },
    defaultRaw: null,

    requiredInProduction,
    secret,
    binding,
  };
}

/** Strict non-negative integer (≥0). */
function nonNegIntLeaf(
  defaultValue: number,
  opts: LeafOptions = {},
): SettingLeaf<number> {
  const {
    requiredInProduction = false,
    secret = false,
    binding = "operator",
  } = opts;
  return {
    kind: "strict-non-negative-int",
    resolve: (raw, ctx) => {
      if (isEmpty(raw)) {
        if (requiredInProduction && ctx.isProduction) {
          throw new SettingsError(requiredMessage(ctx.envName));
        }
        return defaultValue;
      }
      const trimmed = (raw as string).trim();
      if (!/^\d+$/.test(trimmed)) {
        throw new SettingsError(
          `${ctx.envName} must be a non-negative integer (got: ${raw})`,
        );
      }
      const n = Number(trimmed);
      if (!Number.isFinite(n) || n < 0) {
        throw new SettingsError(
          `${ctx.envName} must be a non-negative integer (got: ${raw})`,
        );
      }
      return n;
    },
    defaultRaw: String(defaultValue),

    requiredInProduction,
    secret,
    binding,
  };
}

/**
 * Strict enum. Without `defaultValue` the resolved value is `undefined`
 * when unset — the derived default then belongs to runtime policy
 * (e.g. REDIS_MODE derives from REDIS_URL presence).
 */
function enumLeaf<T extends string>(
  values: readonly T[],
  defaultValue: T,
  opts?: LeafOptions,
): SettingLeaf<T>;
function enumLeaf<T extends string>(
  values: readonly T[],
  defaultValue: null,
  opts?: LeafOptions,
): SettingLeaf<T | undefined>;
function enumLeaf<T extends string>(
  values: readonly T[],
  defaultValue: T | null,
  opts: LeafOptions = {},
): SettingLeaf<T | undefined> {
  const {
    requiredInProduction = false,
    secret = false,
    binding = "operator",
  } = opts;
  const quoted = values.map((v) => `"${v}"`);
  const list =
    quoted.length <= 1
      ? (quoted.join("") ?? "")
      : `${quoted.slice(0, -1).join(", ")} or ${quoted[quoted.length - 1]}`;
  return {
    kind: "enum",
    resolve: (raw, ctx) => {
      if (isEmpty(raw)) {
        if (requiredInProduction && ctx.isProduction) {
          throw new SettingsError(requiredMessage(ctx.envName));
        }
        return defaultValue ?? undefined;
      }
      const value = (raw as string).trim();
      if ((values as readonly string[]).includes(value)) return value as T;
      throw new SettingsError(`${ctx.envName} must be ${list} (got: ${raw})`);
    },
    defaultRaw: defaultValue,

    requiredInProduction,
    secret,
    binding,
  };
}

/**
 * IANA timezone, validated by probing the runtime's Intl.DateTimeFormat so
 * an invalid zone fails fast at startup (ADR-006: display/log only — never
 * a business-time authority).
 */
function timezoneLeaf(
  defaultValue: string,
  opts: LeafOptions = {},
): SettingLeaf<string> {
  const {
    requiredInProduction = false,
    secret = false,
    binding = "operator",
  } = opts;
  return {
    kind: "iana-timezone",
    resolve: (raw, ctx) => {
      if (isEmpty(raw)) {
        if (requiredInProduction && ctx.isProduction) {
          throw new SettingsError(requiredMessage(ctx.envName));
        }
        return defaultValue;
      }
      const value = (raw as string).trim();
      try {
        // eslint-disable-next-line no-new
        new Intl.DateTimeFormat("en-US", { timeZone: value });
      } catch {
        throw new SettingsError(
          `Invalid ${ctx.envName}: ${value}. Must be a valid IANA timezone (e.g. Asia/Shanghai).`,
        );
      }
      return value;
    },
    defaultRaw: defaultValue,

    requiredInProduction,
    secret,
    binding,
  };
}

/**
 * Absolute origin (scheme + host[+port], no path/search/hash/credentials).
 * Production requires the value; in other modes an unset value is left
 * `undefined` so runtime policy can derive the dev default from VITE_PORT
 * (a dependent default is policy, not a primitive).
 */
function originLeaf(
  opts: {
    requiredInProduction?: boolean;
    requiredMessage?: string;
  } = {},
): SettingLeaf<string | undefined> {
  const requiredInProduction = opts.requiredInProduction ?? false;
  const shape =
    "must be an absolute origin (scheme + host[+port], no path, no trailing slash)";
  return {
    kind: "absolute-origin",
    resolve: (raw, ctx) => {
      if (isEmpty(raw)) {
        if (requiredInProduction && ctx.isProduction) {
          throw new SettingsError(
            opts.requiredMessage ?? requiredMessage(ctx.envName),
          );
        }
        return undefined;
      }
      const value = (raw as string).trim();
      const trimmed = value.replace(/\/+$/, "");
      let parsed: URL;
      try {
        parsed = new URL(trimmed);
      } catch {
        throw new SettingsError(`${ctx.envName} ${shape}; got: ${value}`);
      }
      if (
        (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
        parsed.username ||
        parsed.password ||
        parsed.search ||
        parsed.hash ||
        (parsed.pathname !== "/" && parsed.pathname !== "")
      ) {
        throw new SettingsError(`${ctx.envName} ${shape}; got: ${value}`);
      }
      return trimmed;
    },
    defaultRaw: null,

    requiredInProduction,
    secret: false,
    binding: "derived",
  };
}

/**
 * Lenient NODE_ENV mapping (production | test | anything-else-is-dev).
 * NODE_ENV is a build/fallback signal; APP_MODE (delegated below) is the
 * authoritative mode.
 */
function appEnvLeaf(): SettingLeaf<"development" | "test" | "production"> {
  return {
    kind: "lenient-app-env",
    resolve: (raw) => {
      const value = (raw ?? "").trim();
      if (value === "production") return "production";
      if (value === "test") return "test";
      return "development";
    },
    defaultRaw: "development",
    requiredInProduction: false,
    secret: false,
    binding: "fixed",
  };
}

/**
 * DEPLOYMENT_MODE. The current deployment contract is single-tenant;
 * `multiTenant` remains a future platformization capability and is rejected
 * as a runnable mode. The raw value is intentionally NOT echoed in the
 * error (no config-value leaks).
 */
function deploymentModeLeaf(): SettingLeaf<"singleTenant"> {
  return {
    kind: "deployment-mode",
    resolve: (raw) => {
      const trimmed = raw?.trim();
      if (trimmed === undefined || trimmed === "") return "singleTenant";
      if (trimmed === "singleTenant") return "singleTenant";
      if (trimmed === "multiTenant") {
        throw new SettingsError(
          "DEPLOYMENT_MODE=multiTenant is not supported. " +
            "The current deployment contract is single-tenant (singleTenant). " +
            "multiTenant remains a future platformization capability.",
        );
      }
      throw new SettingsError(
        "Invalid DEPLOYMENT_MODE. The current deployment contract supports singleTenant only.",
      );
    },
    defaultRaw: "singleTenant",
    requiredInProduction: false,
    secret: false,
    binding: "operator",
  };
}

/**
 * PRODUCT_PRESET: the deployment's STATIC product capability preset
 * (ADR-022 Phase 3). Bootstrap-only until Phase 4 introduces persisted
 * configuration (product-capability-composition.md §8); the composition
 * root maps the validated preset onto its canonical configuration and the
 * ONE domain resolver validates and resolves it. Unlike DEPLOYMENT_MODE,
 * the invalid value IS echoed: preset vocabulary is non-secret and the
 * startup failure must name what the operator actually wrote.
 */
function productPresetLeaf(): SettingLeaf<"standard" | "minimal"> {
  return {
    kind: "product-preset",
    resolve: (raw) => {
      const trimmed = raw?.trim();
      if (trimmed === undefined || trimmed === "") return "standard";
      if (trimmed === "standard" || trimmed === "minimal") return trimmed;
      throw new SettingsError(
        `Invalid PRODUCT_PRESET='${trimmed}'. Supported presets: standard, minimal.`,
      );
    },
    defaultRaw: "standard",
    requiredInProduction: false,
    secret: false,
    binding: "operator",
  };
}

/**
 * PRODUCT_CAPABILITIES_APPEND: the deployment's STATIC bootstrap capability
 * append list (#645 / ADR-030 D7, option (b)) — a comma-separated list
 * appended to the preset's default enabled set at server start, the ONLY
 * explicit configuration channel beside PRODUCT_PRESET (ADR-022 D4 bounded
 * explicit configuration). The leaf carries just the raw trimmed string
 * (the TRUSTED_PROXY_CIDRS discipline): the catalog vocabulary, the
 * appendable groups and the per-group pairing rule are owned by the domain
 * resolver module (`resolveBootstrapCapabilityAppendix`), so
 * settings never becomes a second semantic source; an invalid entry fails
 * startup with the offending value named. Bootstrap-only: a change takes
 * effect on restart and there is no runtime write path (Phase 4 introduces
 * persisted writes).
 */
function productCapabilitiesAppendLeaf(): SettingLeaf<string> {
  return stringLeaf("", { trim: true, binding: "operator" });
}

/**
 * Nullable trimmed string (REDIS_URL): unset/empty → null.
 */
function nullableStringLeaf(
  opts: LeafOptions = {},
): SettingLeaf<string | null> {
  const {
    requiredInProduction = false,
    secret = false,
    binding = "operator",
  } = opts;
  return {
    kind: "nullable-string",
    resolve: (raw, ctx) => {
      if (isEmpty(raw)) {
        if (requiredInProduction && ctx.isProduction) {
          throw new SettingsError(requiredMessage(ctx.envName));
        }
        return null;
      }
      return (raw as string).trim();
    },
    defaultRaw: "",

    requiredInProduction,
    secret,
    binding,
  };
}

/**
 * Leaf whose resolution is delegated to a deeper owning module. The leaf
 * exists so contracts can enumerate the env name and its supply class; the
 * value is always `undefined` here and the delegate module owns parsing,
 * requiredness errors, and safety guards. The `binding` still applies
 * (e.g. APP_MODE is delegated AND fixed-identity in production).
 */
function delegatedLeaf(
  owner: string,
  opts: { binding: SettingSupply },
): SettingLeaf<undefined> {
  return {
    kind: "delegated",
    resolve: () => undefined,
    defaultRaw: null,
    requiredInProduction: false,
    secret: false,
    binding: opts.binding,
    delegatedTo: owner,
  };
}

// ── The settings model ──────────────────────────────────────────────────────
// Group names are semantic organization; leaf keys ARE the env names (the
// stable config ABI), so the consumption contract can match keys textually.

export const SETTINGS = {
  // Group order fixes the fail-fast precedence for production-required
  // leaves (JWT_SECRET → CORS_ORIGIN → PUBLIC_WEB_ORIGIN), matching the
  // historic runtimeConfig error order pinned by behavioral tests.
  auth: {
    JWT_SECRET: secretStringLeaf("development-only-change-me", true),
  },
  app: {
    // APP_MODE / DB URLs: resolution owned by @exam/db (parseAppMode /
    // resolveDatabaseUrl — mode routing + name-safety guards live there).
    // runtimeConfig delegates; these leaves exist for contract enumeration.
    APP_MODE: delegatedLeaf(
      "@exam/db parseAppMode — APP_MODE is authoritative, NODE_ENV the fallback",
      { binding: "fixed" },
    ),
    NODE_ENV: appEnvLeaf(),
    DEPLOYMENT_MODE: deploymentModeLeaf(),
    PRODUCT_PRESET: productPresetLeaf(),
    PRODUCT_CAPABILITIES_APPEND: productCapabilitiesAppendLeaf(),
    HOST: stringLeaf("0.0.0.0", { binding: "fixed" }),
    // No leaf-level default: the bind-port owner switch (APP_PORT vs
    // DEV_API_PORT by mode, fallback 3000) is runtime policy.
    APP_PORT: tcpPortLeaf(3000, { binding: "fixed" }),
    DEV_API_PORT: tcpPortLeaf(3000, { binding: "dev-only" }),
    // Managed-test bind port (#1119 T1): test-like modes resolve it FIRST —
    // explicit exact bind, or 0 = kernel allocation at the real listener.
    TEST_API_BIND_PORT: testBindPortLeaf(),
    // VITE_PORT owns the dev web port; string-valued (used to build origins).
    VITE_PORT: stringLeaf("5173", { trim: true, binding: "dev-only" }),
    API_DOCS_ENABLED: truthyLeaf({ binding: "dev-only" }),
    RATE_LIMIT_DISABLED: truthyLeaf({ binding: "dev-only" }),
    RATE_LIMIT_MAX: posIntLeaf(100),
    RATE_LIMIT_WINDOW_MS: posIntLeaf(60 * 1000),
    // Topology-derived (NOT operator): the deployment owns the trusted-proxy
    // value because it is a network fact the application cannot know — the
    // bundled production Compose derives it from its own pinned bridge
    // subnet; direct-LAN topologies leave it unset (socket-peer identity).
    TRUSTED_PROXY_CIDRS: stringLeaf("", { trim: true, binding: "derived" }),
    APP_TIMEZONE: timezoneLeaf("Asia/Shanghai"),
    HEARTBEAT_SCAN_INTERVAL_MS: posIntLeaf(30000),
    HEARTBEAT_TIMEOUT_MS: posIntLeaf(60000),
    // No static default: defaults to HEARTBEAT_SCAN_INTERVAL_MS (policy).
    DEADLINE_SCAN_INTERVAL_MS: optionalPosIntLeaf(),
    // Raw comma list; splitting/normalization is runtime policy.
    CORS_ORIGIN: stringLeaf("", {
      requiredInProduction: true,
      binding: "derived",
    }),
    PUBLIC_WEB_ORIGIN: originLeaf({
      requiredInProduction: true,
      requiredMessage:
        "PUBLIC_WEB_ORIGIN is required in production (used to build Email links)",
    }),
    // FEDERATION_AUDIENCE (ADR-031 D3.1 :868-869, #645 PR-4): the deployment
    // federation audience that LaunchGrant `aud` claims must equal. The leaf
    // carries just the raw trimmed value with an EMPTY semantic default
    // (compose forwards `${FEDERATION_AUDIENCE:-}`): a non-federated
    // deployment never sets it and must still start. Requiredness is a
    // cross-field relation — the runtimeConfig guard fails startup only when
    // `admission.federated` is appended (D3.1 fail-closed), so no
    // required/expansion form here.
    FEDERATION_AUDIENCE: stringLeaf("", { trim: true, binding: "operator" }),
    LAUNCHPAD_SETUP_TOKEN: stringLeaf("", { trim: true, secret: true }),
  },
  database: {
    // DATABASE_URL / TEST_DATABASE_URL / TEST_DB_URL resolution (mode
    // routing, construction from DB_HOST_PORT, test name-safety) is owned
    // by @exam/db databaseUrl.ts — a deep module this model delegates to
    // rather than re-implements.
    DATABASE_URL: delegatedLeaf("@exam/db resolveDatabaseUrl", {
      binding: "composed",
    }),
    TEST_DATABASE_URL: delegatedLeaf("@exam/db resolveTestBranchUrl", {
      binding: "dev-only",
    }),
    TEST_DB_URL: delegatedLeaf("@exam/db resolveTestBranchUrl (legacy alias)", {
      binding: "dev-only",
    }),
    // Escape hatch for the @exam/db test name-safety guard (delegated).
    ALLOW_UNSAFE_TEST_DATABASE_URL: delegatedLeaf(
      "@exam/db resolveTestBranchUrl escape hatch",
      { binding: "dev-only" },
    ),
    DB_HOST_PORT: delegatedLeaf(
      "@exam/db constructed-URL port (dev compose publish owner)",
      { binding: "dev-only" },
    ),
    // #1109 bounded-failure budget for the DB dependency. The mechanism
    // lives in @exam/db (`createPostgresDatabase` options); these leaves own
    // the runtime values the API passes to it. The defaults bound every
    // outage family (connect refusal / proxy-retry backoff / code-less
    // initial closes / frozen server / pool queue) well inside gateway
    // timeouts: connect 10s, server-side per-statement 30s, client-side
    // dispatch deadline 15s (queue + connect + execute). `0` on the
    // statement/deadline budgets is the documented disable value; the
    // connect budget cannot be disabled (an unbounded connect is exactly
    // the hang family #1109 removes).
    DB_CONNECT_TIMEOUT_MS: posIntLeaf(10_000),
    DB_STATEMENT_TIMEOUT_MS: nonNegIntLeaf(30_000),
    DB_QUERY_DEADLINE_MS: nonNegIntLeaf(15_000),
  },
  redis: {
    REDIS_URL: nullableStringLeaf(),
    // No static default: derives from REDIS_URL presence (policy).
    REDIS_MODE: enumLeaf(["off", "optional", "required"] as const, null),
    REDIS_KEY_PREFIX: stringLeaf(""),
    REDIS_CONNECT_TIMEOUT_MS: posIntLeaf(2000),
    REDIS_COMMAND_TIMEOUT_MS: posIntLeaf(1000),
    REDIS_STARTUP_TIMEOUT_MS: posIntLeaf(8000),
  },
  email: {
    EMAIL_ENABLED: truthyLeaf(),
    EMAIL_TRANSPORT: enumLeaf(["fake", "smtp"] as const, "fake"),
    EMAIL_FAKE_MODE: enumLeaf(["success", "failure"] as const, "success"),
    EMAIL_FAKE_DELAY_MS: nonNegIntLeaf(0),
    // Test/deployment-rehearsal-only witness seam (#482): when set, the fake
    // sender writes this file the moment execution enters send(), BEFORE the
    // simulated delay — a happens-before "send entered" signal that a
    // queue-claim observation (status=processing) cannot provide. Empty =
    // disabled; production deployments never set it.
    EMAIL_FAKE_SEND_ENTERED_FILE: stringLeaf("", { trim: true }),
    EMAIL_FROM: stringLeaf("no-reply@example.local", { trim: true }),
    EMAIL_FROM_NAME: stringLeaf("Exam Platform", { trim: true }),
    EMAIL_MAX_ATTEMPTS: posIntLeaf(3),
    EMAIL_RETRY_BASE_SECONDS: posIntLeaf(60),
    SMTP_HOST: stringLeaf("", { trim: true }),
    SMTP_PORT: posIntLeaf(587),
    SMTP_SECURE: strictBoolLeaf(false),
    SMTP_REQUIRE_TLS: strictBoolLeaf(true),
    SMTP_TLS_REJECT_UNAUTHORIZED: strictBoolLeaf(true),
    SMTP_TLS_SERVERNAME: stringLeaf("", { trim: true }),
    SMTP_CONNECTION_TIMEOUT_MS: posIntLeaf(10000),
    SMTP_GREETING_TIMEOUT_MS: posIntLeaf(10000),
    SMTP_SOCKET_TIMEOUT_MS: posIntLeaf(10000),
    SMTP_USER: stringLeaf(""),
    SMTP_PASSWORD: stringLeaf("", { secret: true }),
  },
  emailWorker: {
    // #351 shutdown budget contract: this leaf is one term of the graceful-
    // shutdown budget bounded by the container's stop_grace_period. Do not
    // raise it without raising that budget (see docker-compose.yml
    // stop_grace_period).
    EMAIL_WORKER_POLL_INTERVAL_MS: posIntLeaf(5000),
    EMAIL_WORKER_BATCH_SIZE: posIntLeaf(20),
    EMAIL_WORKER_LOCK_TIMEOUT_MS: posIntLeaf(300000),
    EMAIL_WORKER_HEARTBEAT_STALE_MS: posIntLeaf(60000),
    EMAIL_WORKER_SHUTDOWN_TIMEOUT_MS: posIntLeaf(8000),
  },
  externalResult: {
    // External result delivery deployment configuration (ADR-031 D3.1
    // :870-873 + D8.4 :1641-1650, #645 PR-5). Empty-semantic defaults
    // throughout (compose forwards `${EXTERNAL_RESULT_...:-}`): requiredness
    // is a CROSS-FIELD relation owned by the runtimeConfig guard
    // (resolveExternalResultConfig), which fails startup only when the
    // append list contains integration.external_result — never a leaf-level
    // required/expansion form, mirroring FEDERATION_AUDIENCE.
    //
    // Signing prerequisites (D3.1 :870-871): the outbound result-JWS private
    // key (secret; untrimmed like the other signing keys — exact PEM bytes
    // are echoed, never normalized; explicit parameter into the signing
    // mechanism, never version-controlled), its asymmetric closed-set
    // algorithm (D3.1 :828 ruling — RS256 | ES256, no symmetric member) and
    // the kid upstream trust stores select verification keys by.
    EXTERNAL_RESULT_SIGNING_PRIVATE_KEY: secretStringLeaf("", false),
    EXTERNAL_RESULT_SIGNING_ALGORITHM: enumLeaf(
      ["RS256", "ES256"] as const,
      null,
    ),
    EXTERNAL_RESULT_SIGNING_KID: stringLeaf("", { trim: true }),
    // Outbound webhook target allow list (D3.1 :872-873): raw comma list of
    // CIDRs/bare IPs; splitting and entry validation are runtime policy.
    // Empty default = only public webhook targets pass; private targets
    // must fall inside an explicitly listed subnet (loopback/link-local/
    // metadata stay rejected regardless — D8.4 :1651-1657).
    EXTERNAL_RESULT_WEBHOOK_ALLOWED_CIDRS: stringLeaf("", { trim: true }),
    // Delivery loop tunables (D8.4 :1641-1650): bounded exponential backoff
    // base 30s × multiplier 2 capped at 1h, at most 24 attempts, 10s
    // per-send timeout — the defaults are design values, operator-tunable.
    EXTERNAL_RESULT_RETRY_BASE_SECONDS: posIntLeaf(30),
    EXTERNAL_RESULT_RETRY_MULTIPLIER: posIntLeaf(2),
    EXTERNAL_RESULT_RETRY_CAP_SECONDS: posIntLeaf(3600),
    EXTERNAL_RESULT_MAX_ATTEMPTS: posIntLeaf(24),
    EXTERNAL_RESULT_SEND_TIMEOUT_MS: posIntLeaf(10000),
    // Scan cadence mirrors the heartbeat/deadline scanner default; batch /
    // lease / shutdown mirror the sibling emailWorker loop. The per-issuer
    // processing cap is the claim-side filter default (D8.4 :1658-1666) —
    // a claim-side filter semantic, never an out-of-row lock. The shutdown
    // leaf is one term of the #351 shutdown budget (see emailWorker above).
    EXTERNAL_RESULT_SCAN_INTERVAL_MS: posIntLeaf(30000),
    EXTERNAL_RESULT_MAX_PROCESSING_PER_ISSUER: posIntLeaf(4),
    EXTERNAL_RESULT_BATCH_SIZE: posIntLeaf(20),
    EXTERNAL_RESULT_LOCK_TIMEOUT_MS: posIntLeaf(300000),
    EXTERNAL_RESULT_SHUTDOWN_TIMEOUT_MS: posIntLeaf(8000),
  },
} as const satisfies SettingsTree;

export type SettingsGroup = {
  readonly [leaf: string]: SettingLeaf<SettingValue>;
};

export type SettingsTree = {
  readonly [group: string]: SettingsGroup;
};

/** Resolved primitive values, nested like SETTINGS. */
export type ResolvedSettings = ResolvedTree<typeof SETTINGS>;

type ResolvedTree<T> = {
  readonly [K in keyof T]: T[K] extends SettingLeaf<infer V>
    ? V
    : T[K] extends SettingsGroup
      ? ResolvedTree<T[K]>
      : never;
};

/**
 * Resolve every settings leaf from `env` for the given production/non-
 * production context, failing fast on invalid primitives and production-
 * required values. Cross-field policy is layered on top by runtimeConfig —
 * this function is pure resolution.
 */
export function resolveSettings(
  env: NodeJS.ProcessEnv,
  isProduction: boolean,
): ResolvedSettings {
  const out: Record<string, Record<string, SettingValue>> = {};
  for (const [groupName, group] of Object.entries(SETTINGS)) {
    const resolvedGroup: Record<string, SettingValue> = {};
    for (const [leafName, leaf] of Object.entries(
      group as Record<string, SettingLeaf<SettingValue>>,
    )) {
      resolvedGroup[leafName] = leaf.resolve(env[leafName], {
        isProduction,
        envName: leafName,
      });
    }
    out[groupName] = resolvedGroup;
  }
  return out as unknown as ResolvedSettings;
}

// Re-exported for contract tooling: a flat (envName → leaf) view, built ONCE
// and validated. `process.env` is a flat global namespace, so the same env
// name in two semantic groups is a real ambiguity — a silent last-write-wins
// flatten would hide it, so the canonical flatten fails loud at module load.
const FLAT_LEAVES = flattenSettings();
function flattenSettings(): Map<string, SettingLeaf<SettingValue>> {
  const leaves = new Map<string, SettingLeaf<SettingValue>>();
  for (const [groupName, group] of Object.entries(
    SETTINGS as Record<string, Record<string, SettingLeaf<SettingValue>>>,
  )) {
    for (const [leafName, leaf] of Object.entries(group)) {
      if (leaves.has(leafName)) {
        throw new SettingsError(
          `duplicate application setting env name: ${leafName} ` +
            `(also defined in group ${groupName})`,
        );
      }
      leaves.set(leafName, leaf);
    }
  }
  return leaves;
}
export function settingsLeaves(): Map<string, SettingLeaf<SettingValue>> {
  return FLAT_LEAVES;
}
