/**
 * Whole-application authorization-route regression lock.
 *
 * Purpose: a PERMANENT structural assertion that the entire
 * production route composition — not just an enumerated M10-B/C/D subset —
 * carries zero legacy `requireRole` route preHandlers and zero legacy
 * `requirePermission` route consumers, and that every protected runtime route
 * is gated by exactly one accepted capability/ownership gate.
 *
 * Why a separate whole-app test: `routeRegistryConformance.test.ts` registers
 * only the enumerated M10-A/B/C/D route plugins and asserts
 * per-route metadata against `ROUTE_PERMISSION_REGISTRY`. It does NOT capture
 * the full runtime tree (auth/self/public/proctor-monitoring/client-events).
 * A future route added under the apiSurface composition with a `requireRole`
 * gate would therefore not be caught by it. This test closes that hole by
 * registering the REAL production composition (the apiSurface plugin) and
 * scanning every primary route.
 *
 * Methodology:
 *   1. Register the full production composition via the apiSurface plugin
 *      inside a Fastify app built with the production auth plugins (so the
 *      `requireRole` / `authenticate` / capability decorators exist and carry
 *      their `_isRequireRole` / `_isAuthenticate` / `.authz` introspection).
 *   2. Attach an `onRoute` hook that captures every registration with its full
 *      runtime URL and classified preHandler chain.
 *   3. Exclude Fastify auto-generated HEAD aliases (one per GET).
 *   4. Assert: 0 role handlers, 0 permission-list handlers across ALL primary
 *      routes; every protected route has exactly one capability/ownership gate;
 *      the public/authenticate-only routes are an intentional closed set.
 *   5. Negative control: register a SYNTHETIC `requireRole(["Admin"])` route
 *      and prove the classifier detects it (non-vacuity).
 *
 * This is a whole-app structural sweep — it does NOT hard-code an enumerated
 * route allowlist as the PASS condition. The classifier is the same tag-based
 * logic proven in `routeRegistryConformance.test.ts`.
 */
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import type { FastifyPluginAsync } from "fastify";
import { Permission } from "@exam/authz";
import type { PermissionKey } from "@exam/authz";
import { ROUTE_PERMISSION_REGISTRY } from "./routeRegistry.js";
import type { AuthzPreHandler } from "../types/fastify-auth.d.js";
import apiSurfacePlugin from "../routes/apiSurface.js";
import { buildTestApp } from "../routes/testHelpers.js";

function asArray<T>(value: T | T[]): T[] {
  return Array.isArray(value) ? value : [value];
}

function isAuthzPreHandler(ph: unknown): ph is AuthzPreHandler {
  return (
    typeof ph === "function" &&
    !!(
      (ph as unknown as AuthzPreHandler).authz?.kind === "candidate_context" ||
      (ph as unknown as AuthzPreHandler).authz?.kind === "exam_eligibility" ||
      (ph as unknown as AuthzPreHandler).authz?.kind === "own_attempt" ||
      (ph as unknown as AuthzPreHandler).authz?.kind === "scoped" ||
      (ph as unknown as AuthzPreHandler).authz?.kind === "flat"
    )
  );
}

type PreHandlerKind =
  | "authentication"
  | "role"
  | "permission_list"
  | "flat"
  | "scoped"
  | "score_capability"
  | "other";

interface ClassifiedPreHandler {
  kind: PreHandlerKind;
  authz: AuthzPreHandler["authz"] | null;
  allowedRoles: readonly string[] | null;
}

/**
 * Tag-based classification (mirrors routeRegistryConformance.test.ts).
 * `_isRequireRole` / `_isRequirePermission` / `_isAuthenticate` /
 * `_isScoreCapability` are the introspection tags the auth decorators attach
 * at decoration time.
 */
function classifyPreHandler(ph: unknown): ClassifiedPreHandler {
  if (typeof ph !== "function") {
    return { kind: "other", authz: null, allowedRoles: null };
  }
  const tag = ph as unknown as Record<string, unknown>;
  if (tag._isAuthenticate === true) {
    return { kind: "authentication", authz: null, allowedRoles: null };
  }
  if (tag._isRequireRole === true) {
    const roles = Array.isArray(tag._allowedRoles)
      ? (tag._allowedRoles as readonly string[])
      : [];
    return { kind: "role", authz: null, allowedRoles: roles };
  }
  if (tag._isRequirePermission === true) {
    return { kind: "permission_list", authz: null, allowedRoles: null };
  }
  // Dedicated score-capability gate (requireScoreCapability). P4-V0 §7.2/§8
  // documents this as the one metadata-less gate; it now carries a
  // `_isScoreCapability` introspection tag (P4-C1) so it classifies as a
  // protected capability/ownership gate, not authenticate-only.
  if (tag._isScoreCapability === true) {
    return { kind: "score_capability", authz: null, allowedRoles: null };
  }
  if (isAuthzPreHandler(ph)) {
    const meta = (ph as unknown as AuthzPreHandler).authz;
    if (meta.kind === "flat") {
      return { kind: "flat", authz: meta, allowedRoles: null };
    }
    return { kind: "scoped", authz: meta, allowedRoles: null };
  }
  return { kind: "other", authz: null, allowedRoles: null };
}

interface CapturedRoute {
  method: string;
  url: string;
  classified: readonly ClassifiedPreHandler[];
  roleHandlerCount: number;
  permissionListHandlerCount: number;
  capabilityHandlerCount: number;
  authenticationHandlerCount: number;
}

/**
 * Captured primary (non-HEAD) routes from the full production composition.
 * HEAD aliases (auto-generated for GET) are filtered out consistently.
 *
 * Conformance contract: this regression lock reads `preHandler` only. The
 * application's access-control convention (verified across `apps/api/src/routes`
 * and `apps/api/src/plugins`) is that every auth/authz gate — `authenticate`,
 * `requireCapability`, `requireScoreCapability` — is registered on
 * `preHandler` exclusively; no gate is attached to `onRequest`, `preParsing`,
 * `preValidation`, or any other hook. Because the whole-app composition below
 * mounts the real production routes, a route that placed its gate on a
 * non-`preHandler` hook would surface here as a route with zero classified
 * capability/authentication handlers and fail the inventory assertions, not
 * silently pass.
 */
const capturedRoutes: CapturedRoute[] = [];

function captureRoute(routeOptions: {
  method: unknown;
  url: unknown;
  preHandler?: unknown;
}): CapturedRoute | null {
  const method =
    typeof routeOptions.method === "string" ? routeOptions.method : "UNKNOWN";
  // Exclude Fastify auto-generated HEAD aliases (one per GET). These are not
  // primary application routes and would double-count the inventory.
  if (method === "HEAD") return null;
  const preHandlers = asArray(routeOptions.preHandler).filter(Boolean);
  const classified = preHandlers.map((ph) => classifyPreHandler(ph));
  return {
    method,
    url: routeOptions.url as string,
    classified,
    roleHandlerCount: classified.filter((c) => c.kind === "role").length,
    permissionListHandlerCount: classified.filter(
      (c) => c.kind === "permission_list",
    ).length,
    capabilityHandlerCount: classified.filter(
      (c) =>
        c.kind === "flat" ||
        c.kind === "scoped" ||
        c.kind === "score_capability",
    ).length,
    authenticationHandlerCount: classified.filter(
      (c) => c.kind === "authentication",
    ).length,
  };
}

const wholeAppPlugin: FastifyPluginAsync = async (fastify) => {
  fastify.addHook("onRoute", (routeOptions) => {
    const captured = captureRoute(routeOptions);
    if (captured) capturedRoutes.push(captured);
  });
  // The full production composition: the apiSurface plugin owns the /api
  // prefix and every route module, exactly as the runtime server does
  // (server.ts).
  await fastify.register(apiSurfacePlugin, { prefix: "/api" });
};

describe("whole-application authorization route regression lock", () => {
  let ctx: Awaited<ReturnType<typeof buildTestApp>> | null = null;

  beforeAll(async () => {
    // Pass prefix: "" so buildTestApp does NOT add a second /api on top of
    // the apiSurface plugin's own /api prefix. The full production
    // composition is registered inside wholeAppPlugin via
    // register(apiSurfacePlugin, { prefix: "/api" }), exactly as the
    // runtime server does (server.ts).
    ctx = await buildTestApp(wholeAppPlugin, { prefix: "" });
  });
  afterAll(async () => {
    await ctx?.cleanup();
  });

  it("captures a non-empty primary (non-HEAD) route inventory", () => {
    expect(capturedRoutes.length).toBeGreaterThan(0);
  });

  it("no primary route carries a legacy requireRole preHandler (0 across the whole app)", () => {
    const offenders = capturedRoutes.filter((r) => r.roleHandlerCount > 0);
    expect(
      offenders,
      `routes with a requireRole gate: ${offenders.map((r) => `${r.method} ${r.url}`).join(", ")}`,
    ).toEqual([]);
  });

  it("no primary route carries a legacy requirePermission preHandler (0 across the whole app)", () => {
    const offenders = capturedRoutes.filter(
      (r) => r.permissionListHandlerCount > 0,
    );
    expect(
      offenders,
      `routes with a requirePermission gate: ${offenders.map((r) => `${r.method} ${r.url}`).join(", ")}`,
    ).toEqual([]);
  });

  it("no primary route carries BOTH a capability gate and a legacy role/permission gate (non-vacuous: a mixed chain is still detected)", () => {
    // This catches the regression the M10-B classifier fix was built for: a
    // route with requireRole AND requireCapability would otherwise look
    // capability-gated while silently also carrying a role gate.
    const offenders = capturedRoutes.filter(
      (r) =>
        r.capabilityHandlerCount > 0 &&
        (r.roleHandlerCount > 0 || r.permissionListHandlerCount > 0),
    );
    expect(
      offenders,
      `mixed-gate routes: ${offenders.map((r) => `${r.method} ${r.url}`).join(", ")}`,
    ).toEqual([]);
  });

  // ────────────────── Classification of the full inventory ──────────────────

  /**
   * Partition the captured routes by authorization category (mirrors the
   * P4-V0 Gate 0.5 categories A–E). The test does NOT hard-code a PASS by
   * enumerating a route subset; it asserts the structural invariants hold
   * for EVERY primary route:
   *
   *   - PROTECTED: has exactly one capability/ownership gate (flat or scoped).
   *   - AUTHENTICATE_ONLY: has authentication but no capability gate.
   *   - PUBLIC: has no gate at all.
   *
   * Every primary route must fall into exactly one of these three buckets;
   * an "unclassified" route (e.g. an authenticate-only route that ALSO has a
   * capability gate, or a protected route with zero capability gates) is a
   * structural error and fails the test.
   */
  type Category = "protected" | "authenticate_only" | "public";

  function categorize(route: CapturedRoute): Category | "unclassified" {
    const hasCap = route.capabilityHandlerCount > 0;
    const hasAuth = route.authenticationHandlerCount > 0;
    if (hasCap && route.capabilityHandlerCount === 1) {
      // A protected route carries exactly one capability gate; it MAY also
      // carry authenticate (capability gates already check ctx, so the
      // explicit authenticate is redundant but not an error).
      return "protected";
    }
    if (!hasCap && hasAuth) return "authenticate_only";
    if (!hasCap && !hasAuth) return "public";
    return "unclassified";
  }

  it("every protected route has exactly ONE capability/ownership gate (no zero-gate, no double-gate protected route)", () => {
    const zeroGateProtected = capturedRoutes.filter(
      (r) =>
        r.capabilityHandlerCount === 0 &&
        r.authenticationHandlerCount > 0 &&
        // Exclude the intentional authenticate-only routes below.
        !isIntentionalAuthenticateOnly(r.method, r.url) &&
        !isIntentionalPublic(r.method, r.url),
    );
    const doubleGate = capturedRoutes.filter(
      (r) => r.capabilityHandlerCount > 1,
    );
    expect(
      zeroGateProtected,
      `authenticate-only routes not in the intentional closed set: ${zeroGateProtected
        .map((r) => `${r.method} ${r.url}`)
        .join(", ")}`,
    ).toEqual([]);
    expect(
      doubleGate,
      `routes with >1 capability gate: ${doubleGate.map((r) => `${r.method} ${r.url}`).join(", ")}`,
    ).toEqual([]);
  });

  /**
   * Intentional closed set of authenticate-only (self/telemetry) runtime
   * routes. These are outside ROUTE_PERMISSION_REGISTRY by design — they are
   * the actor's own self-service surface, not a capability-gated resource.
   */
  function isIntentionalAuthenticateOnly(method: string, url: string): boolean {
    const set: Array<[string, string]> = [
      ["GET", "/api/auth/me"],
      ["PATCH", "/api/auth/me/password"],
      ["PATCH", "/api/auth/me/profile"],
      ["POST", "/api/client-events"],
      ["GET", "/api/notifications"],
      ["GET", "/api/notifications/unread-count"],
      ["POST", "/api/notifications/:id/read"],
      ["POST", "/api/notifications/read-all"],
      // ADR-031 D8.6 :1712-1714 / D13 :2062-2066 (#645 C5.9): the external
      // Pull surface authenticates the ISSUER by its Bearer key digest — no
      // capability gate exists for it, and the registry must not fake one
      // (declared on SESSION_SURFACE_ROUTES as principalScope "integration").
      ["GET", "/api/integration/results"],
    ];
    return set.some(([m, u]) => m === method && url === u);
  }

  /**
   * Intentional closed set of public / intentionally-disabled runtime routes.
   * These are reachable before login (branding/public-config) or are the
   * credential endpoints themselves (login/logout/register).
   */
  function isIntentionalPublic(method: string, url: string): boolean {
    const set: Array<[string, string]> = [
      // #429 CORRECTIVE-3: GET /api/health (liveness probe) moved from a
      // standalone server.ts registration into the apiSurface composition,
      // so the whole-app composition now captures it like the runtime does.
      ["GET", "/api/health"],
      // #547: GET /api/ready (deployment readiness gate) — public by design:
      // the Compose healthcheck cannot hold credentials, and the body
      // intentionally discloses nothing beyond ready/not_ready. It answers
      // the MANDATORY-dependency gate only (no capability semantics).
      ["GET", "/api/ready"],
      ["POST", "/api/auth/login"],
      ["POST", "/api/auth/logout"],
      ["POST", "/api/auth/register"],
      ["GET", "/api/settings/branding"],
      ["GET", "/api/system/info"],
      ["GET", "/api/system/public-config"],
      // P7-C1 Launchpad: initial-installation-only public routes. GET status
      // reveals only "is the default org initialized" (login UX already
      // implies it); POST bootstrap refuses once initialized, so neither is
      // a token oracle nor a completed-installation oracle.
      ["GET", "/api/launchpad/status"],
      ["POST", "/api/launchpad/bootstrap"],
      // #297 identity lifecycle: the token IS the credential, exactly like
      // the login credential itself. Acceptance/reset fail closed on any
      // invalid, expired, or revoked token with one generic error, and all
      // three are per-IP rate-limited.
      ["POST", "/api/auth/invitations/accept"],
      ["POST", "/api/auth/password-reset/request"],
      ["POST", "/api/auth/password-reset/consume"],
      // ADR-030 D3 (#645): credential redemption. The high-entropy
      // credential IS the proof — the same closed-set rationale as the
      // identity-lifecycle token routes above: every failure returns one
      // generic shape, and the route is rate-limited.
      ["POST", "/api/admission-sessions/redeem"],
      // ADR-030 D3 (#645): recovery delivery. The request is an
      // unauthenticated selector (same-shape response); the claim is proven
      // by the HttpOnly recovery-device cookie, never an operator/account
      // session. Both fail closed with one generic shape and are rate-limited.
      ["POST", "/api/admission-sessions/recovery-request"],
      ["POST", "/api/admission-sessions/recovery-claim"],
      // ADR-031 D7/D13 (#645 C4.4): federated launch. The one-time
      // LaunchGrant IS the proof — the same closed-set rationale as the
      // credential entries: one opaque 401 for every verification or
      // transaction refusal, two discriminable Cookie 409s, and the route is
      // rate-limited per client IP (30/min).
      ["POST", "/api/federation/launch"],
    ];
    return set.some(([m, u]) => m === method && u === url);
  }

  it("the authenticate-only + public route set is exactly the documented closed set (no drift)", () => {
    const nonProtected = capturedRoutes.filter(
      (r) => categorize(r) !== "protected",
    );
    // Every non-protected route must be in one of the two intentional sets.
    const drift = nonProtected.filter(
      (r) =>
        !isIntentionalAuthenticateOnly(r.method, r.url) &&
        !isIntentionalPublic(r.method, r.url),
    );
    expect(
      drift,
      `non-protected routes outside the intentional closed set: ${drift
        .map((r) => `${r.method} ${r.url} (${categorize(r)})`)
        .join(", ")}`,
    ).toEqual([]);
  });

  it("the full composition reconciles to 189 primary routes (163 protected + 26 non-protected)", () => {
    const protectedCount = capturedRoutes.filter(
      (r) => categorize(r) === "protected",
    ).length;
    const nonProtectedCount = capturedRoutes.filter(
      (r) => categorize(r) !== "protected",
    ).length;
    // Regression anchor, not a hard-coded PASS: the counts below are the
    // current size of the whole-app composition (the apiSurface plugin is its
    // owner). If a route is added/removed the counts move and the
    // failure message names the delta so the regression is triaged, not
    // silently swallowed.
    // C4.4 (#645): POST /federation/launch is a PUBLIC entry (the one-time
    // LaunchGrant is the proof) — it moves the non-protected count to 25.
    // C4.5 (#645): the 13 integration admin routes (issuers, deployment
    // read surface, exam bindings, provision, identity bind/unbind, rebind
    // request/approve/cancel) move the protected count to 155.
    // C4.6 (#645): the issuer lifecycle commands (disable / enable /
    // key-rotate) move the protected count to 158.
    // C4.7 (#645): the D7.1 recovery handoff pair (propose + confirm) moves
    // the protected count to 160.
    // C5.8 (#645): the external-result admin commands (pull-key rotation,
    // the delivery diagnostics read face, dead-letter requeue) move the
    // protected count to 163.
    // C5.9 (#645): GET /integration/results is an authenticate-only entry
    // (the issuer's Bearer key digest is the proof; no capability gate,
    // D8.6 :1714) — it moves the non-protected count to 26.
    expect(
      protectedCount,
      "protected (capability/ownership-gated) routes",
    ).toBe(163);
    expect(nonProtectedCount, "non-protected (auth-only + public) routes").toBe(
      26,
    );
    expect(capturedRoutes.length, "total primary routes").toBe(189);
  });

  it("every protected route's capability gate carries a valid catalog permission (no ad-hoc permission strings)", () => {
    const catalog = new Set<string>(Object.values(Permission));
    const offenders: string[] = [];
    for (const route of capturedRoutes) {
      for (const c of route.classified) {
        if (c.authz && "permission" in c.authz) {
          const perm = c.authz.permission as PermissionKey;
          if (!catalog.has(perm)) {
            offenders.push(`${route.method} ${route.url} -> ${perm}`);
          }
        }
      }
    }
    expect(
      offenders,
      `routes with non-catalog capability permissions: ${offenders.join(", ")}`,
    ).toEqual([]);
  });

  it("the removed dead ResultPublish capability (result.publish) is absent from both the catalog and every route gate", () => {
    // P4-C1 removed Permission.ResultPublish (result.publish) — it had zero
    // route consumers and zero grants. This assertion guards against
    // reintroduction in two dimensions:
    //   1. no Permission.* catalog value resolves to "result.publish";
    //   2. no route's gate (flat/scoped, which carry .authz.permission) uses
    //      the literal string.
    // (A direct `c.authz.permission === "result.publish"` comparison is
    // intentionally avoided: once the key is removed from the catalog the
    // PermissionKey union no longer contains it, so TS would flag the
    // comparison as unintentional. The string-literal scan below is the
    // sound, non-narrowing form of the same guard.)
    const DEAD = "result.publish";
    const catalogValues = Object.values(Permission) as readonly string[];
    expect(
      catalogValues,
      "Permission catalog must not contain the removed result.publish value",
    ).not.toContain(DEAD);
    const offenders = capturedRoutes.filter((r) =>
      r.classified.some((c) => {
        if (c.authz === null || !("permission" in c.authz)) return false;
        // Cast to string: once result.publish is removed from the PermissionKey
        // union, a direct `=== DEAD` comparison is flagged by TS as
        // unintentional. The string cast is the sound non-narrowing form that
        // still catches a reintroduced literal at runtime.
        return (c.authz.permission as string) === DEAD;
      }),
    );
    expect(
      offenders,
      `routes still gated by the removed dead result.publish: ${offenders
        .map((r) => `${r.method} ${r.url}`)
        .join(", ")}`,
    ).toEqual([]);
  });

  it("the removed dead AttemptTimeExtend capability (attempt.time.extend) is absent from both the catalog and every route gate", () => {
    // The old /extend-time route was removed and operator time
    // grants to the Admin-only AttemptTimeGrant (attempt.time.grant) seam;
    // the leftover AttemptTimeExtend catalog identity had zero runtime
    // consumers and was retired. Like result.publish above, this guards
    // against silent reintroduction: the live time-grant authority is
    // attempt.time.grant, and attempt.time.extend must not re-enter the
    // catalog or any route gate without a new explicit product decision.
    const DEAD = "attempt.time.extend";
    const catalogValues = Object.values(Permission) as readonly string[];
    expect(
      catalogValues,
      "Permission catalog must not contain the removed attempt.time.extend value",
    ).not.toContain(DEAD);
    const offenders = capturedRoutes.filter((r) =>
      r.classified.some((c) => {
        if (c.authz === null || !("permission" in c.authz)) return false;
        // Same non-narrowing string scan as the result.publish guard: a
        // literal comparison against the retired key would be a TS error
        // once the PermissionKey union no longer contains it.
        return (c.authz.permission as string) === DEAD;
      }),
    );
    expect(
      offenders,
      `routes still gated by the removed dead attempt.time.extend: ${offenders
        .map((r) => `${r.method} ${r.url}`)
        .join(", ")}`,
    ).toEqual([]);
  });

  it("the retired backup-evidence capability keys are absent from both the catalog and every route gate", () => {
    // ADR-023 removed the backup-evidence subsystem together with the four
    // capability keys that gated its surface (GET /system/backups,
    // GET/PUT /system/ops-policy, GET /system/restore-readiness; retention
    // readiness shared system.backup.view's surface family). Same guard shape
    // as the dead-capability locks above: a literal PermissionKey comparison
    // is a TS error once a key leaves the union, so the catalog and the
    // captured route gates are scanned as raw strings. Reintroducing any of
    // these keys — catalog entry, route gate, or both — fails here and needs
    // a new explicit product decision.
    const RETIRED = [
      "system.backup.view",
      "system.restore_readiness.view",
      "system.ops.policy.view",
      "system.ops.policy.manage",
    ];
    const catalogValues = Object.values(Permission) as readonly string[];
    for (const key of RETIRED) {
      expect(
        catalogValues,
        `Permission catalog must not contain the retired ${key}`,
      ).not.toContain(key);
    }
    const offenders = capturedRoutes.filter((r) =>
      r.classified.some(
        (c) =>
          c.authz !== null &&
          "permission" in c.authz &&
          RETIRED.includes(c.authz.permission as string),
      ),
    );
    expect(
      offenders,
      `routes still gated by a retired backup-evidence key: ${offenders
        .map((r) => `${r.method} ${r.url}`)
        .join(", ")}`,
    ).toEqual([]);
  });

  describe("retired backup-evidence HTTP surface", () => {
    // The five retired endpoints must not exist in the FULL production
    // composition. Admin is the authority-maximal actor (compatibility
    // superset of every preset), so a surviving route gated by ANY capability
    // would answer 2xx or 403 for Admin — a 404 proves surface absence, not
    // denial. (Route-gate absence above is static; this is the live-router
    // witness on the same composition.)
    it.each([
      ["GET", "/api/system/backups"],
      ["GET", "/api/system/ops-policy"],
      ["PUT", "/api/system/ops-policy"],
      ["GET", "/api/system/restore-readiness"],
      ["GET", "/api/system/retention-readiness"],
    ] as const)(
      "%s %s does not exist (Admin → 404, not 403)",
      async (method, url) => {
        const res = await ctx!.app.inject({
          method,
          url,
          payload: method === "PUT" ? {} : undefined,
          cookies: { "auth-token": ctx!.adminToken },
        });
        expect(res.statusCode, `${method} ${url}`).toBe(404);
      },
    );
  });

  // ────────────────── Negative control (non-vacuity) ──────────────────

  /**
   * Proves the whole-app classifier actually detects a requireRole gate.
   * Without this, the "0 role handlers" assertions above could be vacuous —
   * e.g. if the tag were never read. Registers a SYNTHETIC test-only route
   * whose preHandler chain carries `requireRole(["Admin"])` and asserts the
   * classifier reports exactly one role handler. This synthetic route is NOT
   * part of the production inventory (it is built in an isolated app).
   */
  it("negative control — the classifier detects a synthetic requireRole route (non-vacuity)", async () => {
    const syntheticCaptured: CapturedRoute[] = [];
    const syntheticPlugin: FastifyPluginAsync = async (fastify) => {
      fastify.addHook("onRoute", (routeOptions) => {
        const captured = captureRoute(routeOptions);
        if (captured) syntheticCaptured.push(captured);
      });
      // Synthetic route deliberately carrying a legacy requireRole gate. The
      // auth plugins come from buildTestApp (same production decorators that
      // attach the `_isRequireRole` tag).
      fastify.get(
        "/synthetic-negative-control",
        {
          preHandler: [
            fastify.authenticateAccount,
            fastify.requireRole(["Admin"]),
            fastify.requireCapability(Permission.ExamView),
          ],
        },
        // Handler is never invoked — the route exists only so onRoute fires.
        async () => "ok",
      );
    };

    const syntheticCtx = await buildTestApp(syntheticPlugin, {
      prefix: "/api",
    });
    await syntheticCtx.cleanup();

    const synthetic = syntheticCaptured.find(
      (r) =>
        r.method === "GET" && r.url.endsWith("/synthetic-negative-control"),
    );
    expect(
      synthetic,
      "synthetic negative-control route must be captured",
    ).toBeDefined();
    // The classifier MUST see the role gate. If this is 0, the whole-app
    // assertions above are vacuous.
    expect(synthetic!.roleHandlerCount).toBe(1);
    expect(synthetic!.capabilityHandlerCount).toBe(1);
    expect(synthetic!.permissionListHandlerCount).toBe(0);
    const roleHandler = synthetic!.classified.find((c) => c.kind === "role");
    expect(roleHandler).toBeDefined();
    expect(roleHandler!.allowedRoles).toEqual(["Admin"]);
  });

  describe("C4.5 integration admin routes (ADR-031 D3.2/D13, #645)", () => {
    // The operator-facing federated integration surface: every route is a
    // capability-gated account route declared per entry in
    // ROUTE_PERMISSION_REGISTRY with its D12 audit action — except the
    // read-only deployment info surface, which declares NO audit action
    // (只读无审计, D3.2 :896).
    const EXPECTED_ROUTES: Array<{
      method: string;
      url: string;
      permission: PermissionKey;
      auditAction?: string;
    }> = [
      {
        method: "POST",
        url: "/api/integration/issuers",
        permission: Permission.IntegrationIssuerManage,
        auditAction: "integration.issuer.create",
      },
      {
        method: "PATCH",
        url: "/api/integration/issuers/:issuerId",
        permission: Permission.IntegrationIssuerManage,
        auditAction: "integration.issuer.update",
      },
      {
        method: "PUT",
        url: "/api/integration/issuers/:issuerId/jit",
        permission: Permission.IntegrationJitGrantManage,
        auditAction: "integration.issuer.update",
      },
      {
        method: "GET",
        url: "/api/integration/deployment",
        permission: Permission.IntegrationIssuerManage,
      },
      {
        method: "POST",
        url: "/api/integration/issuers/:issuerId/exam-bindings",
        permission: Permission.IntegrationExamBindingManage,
        auditAction: "integration.exam_binding.create",
      },
      {
        method: "PATCH",
        url: "/api/integration/exam-bindings/:bindingId",
        permission: Permission.IntegrationExamBindingManage,
        auditAction: "integration.exam_binding.update",
      },
      {
        method: "DELETE",
        url: "/api/integration/exam-bindings/:bindingId",
        permission: Permission.IntegrationExamBindingManage,
        auditAction: "integration.exam_binding.revoke",
      },
      {
        method: "POST",
        url: "/api/integration/candidates/provision",
        permission: Permission.IntegrationFederatedCandidateProvision,
        auditAction: "integration.candidate.provision",
      },
      {
        method: "POST",
        url: "/api/candidates/:id/external-identities",
        permission: Permission.IntegrationIdentityBindingBind,
        auditAction: "integration.identity_binding.bind",
      },
      {
        method: "POST",
        url: "/api/candidates/:id/external-identities/:bindingId/unbind",
        permission: Permission.IntegrationIdentityBindingUnbind,
        auditAction: "integration.identity_binding.unbind",
      },
      {
        method: "POST",
        url: "/api/candidates/:id/external-identities/rebind-requests",
        permission: Permission.IntegrationIdentityBindingRebindRequest,
        auditAction: "integration.identity_binding.rebind.request",
      },
      {
        method: "POST",
        url: "/api/integration/identity-binding-rebind-requests/:requestId/approve",
        permission: Permission.IntegrationIdentityBindingRebindApprove,
        auditAction: "integration.identity_binding.rebind.approve",
      },
      {
        method: "POST",
        url: "/api/integration/identity-binding-rebind-requests/:requestId/cancel",
        permission: Permission.IntegrationIdentityBindingRebindRequest,
        auditAction: "integration.identity_binding.rebind.cancel",
      },
      // C5.8 external-result admin commands (D3.2 :886/:895): pull-key
      // rotation (threat-matrix row 12) and the dead-letter requeue are
      // operator writes with their own D12 audit actions; the delivery
      // diagnostics list is a read face with NO audit action (只读无审计,
      // same precedent as the deployment info surface below).
      {
        method: "POST",
        url: "/api/integration/issuers/:issuerId/pull-key-rotate",
        permission: Permission.IntegrationPullKeyManage,
        auditAction: "integration.pull_key.rotate",
      },
      {
        method: "GET",
        url: "/api/integration/result-deliveries",
        permission: Permission.IntegrationResultDeliveryView,
      },
      {
        method: "POST",
        url: "/api/integration/result-deliveries/:deliveryId/requeue",
        permission: Permission.IntegrationResultDeliveryRequeue,
        auditAction: "integration.result_delivery.requeue",
      },
    ];

    it("every integration admin route is registered, capability-gated, and declared in the registry with its audit action", () => {
      for (const expected of EXPECTED_ROUTES) {
        const captured = capturedRoutes.find(
          (r) => r.method === expected.method && r.url === expected.url,
        );
        expect(
          captured,
          `${expected.method} ${expected.url} must be registered in the production composition`,
        ).toBeDefined();
        expect(
          captured!.capabilityHandlerCount,
          `${expected.method} ${expected.url} must carry exactly one capability gate`,
        ).toBe(1);
        const gate = captured!.classified.find(
          (c) => c.authz !== null && "permission" in c.authz,
        );
        expect(gate?.authz && "permission" in gate.authz).toBe(true);
        expect(
          gate?.authz && "permission" in gate.authz
            ? gate.authz.permission
            : null,
        ).toBe(expected.permission);

        const declared = ROUTE_PERMISSION_REGISTRY.find(
          (entry) =>
            entry.method === expected.method &&
            entry.path === expected.url.replace(/^\/api/, ""),
        );
        expect(
          declared,
          `${expected.method} ${expected.url} must be declared in ROUTE_PERMISSION_REGISTRY`,
        ).toBeDefined();
        expect(declared!.permission).toBe(expected.permission);
        if (expected.auditAction !== undefined) {
          expect(declared!.auditAction).toBe(expected.auditAction);
        }
      }
    });

    it("the read-only surfaces (deployment info, delivery diagnostics) declare no audit action (只读无审计)", () => {
      for (const path of [
        "/integration/deployment",
        "/integration/result-deliveries",
      ]) {
        const declared = ROUTE_PERMISSION_REGISTRY.find(
          (entry) => entry.method === "GET" && entry.path === path,
        );
        expect(declared, `GET ${path} must be declared`).toBeDefined();
        expect(declared!.auditAction).toBeUndefined();
      }
    });
  });
});
