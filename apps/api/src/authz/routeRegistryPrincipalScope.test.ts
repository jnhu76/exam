import { describe, expect, it } from "vitest";
import {
  ROUTE_PERMISSION_REGISTRY,
  SESSION_SURFACE_ROUTES,
  type PrincipalScope,
  type SessionSurfaceRoute,
} from "./routeRegistry.js";
import { CANDIDATE_SESSION_CAPABILITIES, Permission } from "@exam/authz";
import { examScopeAllows } from "../types/candidateActor.js";

/**
 * ADR-030 D9.3 (Acceptance 13): the route registry declares the principal
 * domain of every route, and only `candidate_runtime` / `session_lifecycle`
 * may accept an admission-session. This is static consistency metadata; the
 * mounted authentication boundary remains the runtime authority.
 *
 * ADR-031 D8.6 :1712-1714 / D13 :2062-2066 (#645 C5.9) adds the
 * `integration` principal domain: the Bearer-key Pull surface
 * (`GET /integration/results`), declared on the session-surface table
 * exactly like the public credential entries — no capability declaration,
 * the mounted `authenticateIntegrationIssuer` boundary is the authority.
 */

// Type-level pins for the D13 declaration site: both lines compile only
// while the top-level PrincipalScope union AND the SessionSurfaceRoute
// narrow union admit "integration". The runtime pin below fails first in
// vitest while the surface entry is missing.
const integrationScopePin: PrincipalScope = "integration";
const integrationSurfacePin: SessionSurfaceRoute = {
  method: "GET",
  path: "/integration/results",
  principalScope: "integration",
};

const CANDIDATE_RUNTIME_ROUTES: ReadonlyArray<[string, string]> = [
  ["GET", "/candidate/exams"],
  ["GET", "/candidate/exams/:examId"],
  ["POST", "/attempts/:examId/queue"],
  ["POST", "/attempts/:examId/start"],
  ["GET", "/attempts/:id"],
  ["GET", "/candidate/attempts/:attemptId/take"],
  ["POST", "/attempts/:attemptId/answers/:questionId"],
  ["POST", "/attempts/:attemptId/submit"],
  ["POST", "/attempts/:attemptId/heartbeat"],
  ["POST", "/attempts/:attemptId/lease/takeover-request"],
  ["POST", "/attempts/:attemptId/lease/claim"],
  ["POST", "/attempts/:attemptId/restore"],
];

describe("route registry principal scope (ADR-030 D9.3)", () => {
  it("declares a principal scope on every capability registry entry", () => {
    for (const entry of ROUTE_PERMISSION_REGISTRY) {
      expect(
        ["account", "candidate_runtime"],
        `${entry.method} ${entry.path}`,
      ).toContain(entry.principalScope);
    }
  });

  it("declares exactly the candidate-runtime route set", () => {
    const declared = ROUTE_PERMISSION_REGISTRY.filter(
      (entry) => entry.principalScope === "candidate_runtime",
    ).map((entry) => [entry.method, entry.path] as const);
    expect(declared).toHaveLength(CANDIDATE_RUNTIME_ROUTES.length);
    for (const [method, path] of CANDIDATE_RUNTIME_ROUTES) {
      expect(
        declared.some(([m, p]) => m === method && p === path),
        `${method} ${path} must be candidate_runtime`,
      ).toBe(true);
    }
  });

  it("gives every candidate-runtime route a candidate runtime authz strategy", () => {
    for (const entry of ROUTE_PERMISSION_REGISTRY) {
      if (entry.principalScope !== "candidate_runtime") continue;
      expect(entry.runtimeAuthz, `${entry.method} ${entry.path}`).toBeDefined();
    }
  });

  it("declares only account routes outside the candidate-runtime set", () => {
    for (const entry of ROUTE_PERMISSION_REGISTRY) {
      if (entry.principalScope === "candidate_runtime") continue;
      expect(entry.principalScope, `${entry.method} ${entry.path}`).toBe(
        "account",
      );
      expect(entry.runtimeAuthz?.kind !== "candidate_context").toBe(true);
    }
  });

  it("declares the session-lifecycle, public and integration surface with no fake capability", () => {
    const publicRoutes = SESSION_SURFACE_ROUTES.filter(
      (route) => route.principalScope === "public",
    ).map((route) => `${route.method} ${route.path}`);
    expect(publicRoutes).toEqual([
      "POST /admission-sessions/redeem",
      "POST /admission-sessions/recovery-request",
      "POST /admission-sessions/recovery-claim",
      // ADR-031 D7 :1252/D13 :2048-2053 (#645 C4.4): the federated launch
      // entry authenticates the one-time LaunchGrant, exactly like the
      // credential entries below — no capability declaration.
      "POST /federation/launch",
    ]);
    const lifecycle = SESSION_SURFACE_ROUTES.filter(
      (route) => route.principalScope === "session_lifecycle",
    ).map((route) => `${route.method} ${route.path}`);
    expect(lifecycle).toEqual(["GET /auth/me", "POST /auth/logout"]);

    // ADR-031 D8.6 :1712-1714 / D13 :2062-2066 (#645 C5.9): the Pull
    // surface authenticates the ISSUER (Bearer key digest, no Cookie) — its
    // own principal domain on the session-surface table, no capability
    // declaration. The type pins above compile only while both unions admit
    // "integration".
    expect(integrationScopePin).toBe("integration");
    expect(integrationSurfacePin.path).toBe("/integration/results");
    const integration = SESSION_SURFACE_ROUTES.filter(
      (route) => route.principalScope === "integration",
    ).map((route) => `${route.method} ${route.path}`);
    expect(integration).toEqual(["GET /integration/results"]);

    // Public/session/integration routes are NOT capability registry entries:
    // the old fake `ExamTake @ Scope.Exam` declaration on redeem is gone,
    // and the pull surface stays out of the registry (D8.6 :1714) — it has
    // no capability gate, and a registry entry would fake one.
    for (const route of SESSION_SURFACE_ROUTES) {
      expect(
        ROUTE_PERMISSION_REGISTRY.some(
          (entry) => entry.method === route.method && entry.path === route.path,
        ),
        `${route.method} ${route.path}`,
      ).toBe(false);
    }
    expect(
      ROUTE_PERMISSION_REGISTRY.some(
        (entry) =>
          entry.method === "GET" && entry.path === "/integration/results",
      ),
      "the pull surface must not be a capability registry entry (no fake capability declaration)",
    ).toBe(false);
  });
});

describe("CANDIDATE_SESSION_CAPABILITIES — single authority", () => {
  it("is the fixed ADR capability subset (no score self-view)", () => {
    expect([...CANDIDATE_SESSION_CAPABILITIES].sort()).toEqual(
      [
        Permission.ExamTake,
        Permission.AttemptViewOwn,
        Permission.AttemptStart,
        Permission.AttemptAnswerSave,
        Permission.AttemptSubmit,
        Permission.AttemptRestore,
        Permission.AttemptHeartbeatSend,
      ].sort(),
    );
    expect(CANDIDATE_SESSION_CAPABILITIES).not.toContain(
      Permission.ScoreOwnView,
    );
  });

  it("contains only catalog permissions", () => {
    const catalog = new Set<string>(Object.values(Permission));
    for (const capability of CANDIDATE_SESSION_CAPABILITIES) {
      expect(catalog.has(capability), capability).toBe(true);
    }
  });
});

describe("examScopeAllows — the one scope predicate", () => {
  it("allows every exam for an account scope", () => {
    expect(examScopeAllows({ kind: "all" }, "exam-a")).toBe(true);
    expect(examScopeAllows({ kind: "all" }, "exam-b")).toBe(true);
  });

  it("allows only the pinned exam for a single-exam scope", () => {
    expect(
      examScopeAllows({ kind: "single", examId: "exam-a" }, "exam-a"),
    ).toBe(true);
    expect(
      examScopeAllows({ kind: "single", examId: "exam-a" }, "exam-b"),
    ).toBe(false);
  });
});
