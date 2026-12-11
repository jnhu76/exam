/**
 * RBAC-M10-A registry/runtime conformance test (Corrective B, P1-3).
 *
 * The authority chain is:
 *   route registry declaration
 *   ↔
 *   actual Fastify onRoute metadata
 *
 * For each runtimeAuthz route in the registry, this test:
 *   1. reads the route registry entry (including runtimeAuthz);
 *   2. finds the corresponding captured route from the Fastify onRoute hook;
 *   3. asserts exactly one authz preHandler (via authzCount);
 *   4. compares the runtime metadata against the registry's runtimeAuthz + permission.
 *
 * The expected object is NOT duplicated inside the test — it IS the registry
 * declaration. This prevents the hard-coded-expected-table ↔ hard-coded-runtime
 * pattern that the independent review flagged as drift-prone.
 */
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import type { FastifyPluginAsync } from "fastify";
import {
  ROUTE_PERMISSION_REGISTRY,
  type CandidateRuntimeAuthzStrategy,
} from "./routeRegistry.js";
import { Permission } from "@exam/authz";
import type { AuthzPreHandler } from "../types/fastify-auth.d.js";
import courseRoutes from "../routes/course.js";
import questionRoutes from "../routes/question.js";
import candidateRoutes from "../routes/candidate.js";
import examRoutes from "../routes/exam.js";
import attemptRoutes from "../routes/attempts.js";
import scoreRoutes from "../routes/scores.js";
import { exportRoutes } from "../routes/export.js";
import userRoutes from "../routes/user.js";
import roleAssignmentRoutes from "../routes/roleAssignments.js";
import candidateFieldRoutes from "../routes/candidateField.js";
import settingsRoutes from "../routes/settings.js";
import systemRoutes from "../routes/system.js";
import importLogRoutes from "../routes/importLogs.js";
import { emailRoutes } from "../routes/email.js";
import auditRoutes from "../routes/audit.js";
import admissionRosterRoutes from "../routes/admissionRoster.js";
import candidateBindingRoutes from "../routes/candidateBinding.js";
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

/**
 * Test-only classification of a single preHandler function into one of:
 *   - "authentication": the authenticate gate (tagged `_isAuthenticate`).
 *   - "role": a legacy `requireRole` gate (tagged `_isRequireRole`).
 *   - "permission_list": a legacy `requirePermission` gate (tagged
 *     `_isRequirePermission`).
 *   - "flat": a `requireCapability` gate (authz.kind === "flat").
 *   - "scoped": a `requireScopedCapability` / candidate-runtime gate
 *     (authz.kind in scoped/candidate_context/exam_eligibility/own_attempt).
 *   - "other": anything else (e.g. zod validation).
 *
 * Classification hazard: filtering preHandlers through `isAuthzPreHandler`
 * only would exclude `requireRole` handlers (they carry no `.authz`
 * metadata). A route containing BOTH `requireRole(["Admin"])` AND
 * `requireCapability(perm)` would then appear to have exactly one capability
 * handler and pass the assertion vacuously. Role / permission-list handlers
 * are therefore tagged at the decorator (mirroring the existing
 * `_isAuthenticate` tag), so the conformance test can assert `roleHandlers`
 * is exactly zero on every M10-B route.
 *
 * This is production-neutral: the decorators still make the same runtime
 * authorization decisions. The tags are introspection-only.
 */
type PreHandlerKind =
  | "authentication"
  | "role"
  | "permission_list"
  | "flat"
  | "scoped"
  | "other";

interface ClassifiedPreHandler {
  kind: PreHandlerKind;
  /** For "flat"/"scoped" kinds: the authz metadata. Otherwise null. */
  authz: AuthzPreHandler["authz"] | null;
  /** For "role" kind: the allowed-roles list. Otherwise null. */
  allowedRoles: readonly string[] | null;
}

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
  if (isAuthzPreHandler(ph)) {
    const meta = (ph as unknown as AuthzPreHandler).authz;
    if (meta.kind === "flat") {
      return { kind: "flat", authz: meta, allowedRoles: null };
    }
    return { kind: "scoped", authz: meta, allowedRoles: null };
  }
  return { kind: "other", authz: null, allowedRoles: null };
}

type CapturedRoute = {
  method: string;
  url: string;
  authzHandlers: readonly AuthzPreHandler["authz"][];
  authzCount: number;
  /** Full preHandler classification, including role / permission gates. */
  classified: readonly ClassifiedPreHandler[];
  roleHandlerCount: number;
  permissionListHandlerCount: number;
  flatCapabilityHandlerCount: number;
  scopedCapabilityHandlerCount: number;
};

const capturedRoutes: CapturedRoute[] = [];

const combinedPlugin: FastifyPluginAsync = async (fastify) => {
  fastify.addHook("onRoute", (routeOptions) => {
    const preHandlers = asArray(routeOptions.preHandler).filter(Boolean);
    const classified = preHandlers.map((ph) => classifyPreHandler(ph));
    const authzHandlers = classified
      .filter((c) => c.authz !== null)
      .map((c) => c.authz) as AuthzPreHandler["authz"][];
    capturedRoutes.push({
      method:
        typeof routeOptions.method === "string"
          ? routeOptions.method
          : "UNKNOWN",
      url: routeOptions.url as string,
      authzHandlers,
      authzCount: authzHandlers.length,
      classified,
      roleHandlerCount: classified.filter((c) => c.kind === "role").length,
      permissionListHandlerCount: classified.filter(
        (c) => c.kind === "permission_list",
      ).length,
      flatCapabilityHandlerCount: classified.filter((c) => c.kind === "flat")
        .length,
      scopedCapabilityHandlerCount: classified.filter(
        (c) => c.kind === "scoped",
      ).length,
    });
  });
  await fastify.register(courseRoutes);
  await fastify.register(questionRoutes);
  await fastify.register(candidateRoutes);
  await fastify.register(examRoutes);
  await fastify.register(attemptRoutes);
  await fastify.register(scoreRoutes);
  await fastify.register(exportRoutes);
  // M10-C: identity + role-assignment surface. Registered WITHOUT a per-plugin
  // prefix — the routes themselves declare their full paths (/users, /roles,
  // /role-assignments, /users/:id/...). The buildTestApp /api prefix applies.
  await fastify.register(userRoutes);
  await fastify.register(roleAssignmentRoutes);
  await fastify.register(candidateFieldRoutes);
  await fastify.register(settingsRoutes);
  await fastify.register(systemRoutes);
  await fastify.register(importLogRoutes);
  await fastify.register(emailRoutes);
  await fastify.register(auditRoutes);
  await fastify.register(admissionRosterRoutes);
  await fastify.register(candidateBindingRoutes);
};

describe("registry/runtime conformance", () => {
  let ctx: Awaited<ReturnType<typeof buildTestApp>> | null = null;

  beforeAll(async () => {
    ctx = await buildTestApp(combinedPlugin, { prefix: "/api" });
  });
  afterAll(async () => {
    await ctx?.cleanup();
  });

  // Select the M10-A candidate runtime routes from the registry.
  const runtimeAuthzRegistryEntries = ROUTE_PERMISSION_REGISTRY.filter(
    (e) => e.runtimeAuthz !== undefined,
  );

  /**
   * Build the expected runtime metadata from the registry entry.
   * The registry's runtimeAuthz + permission is the authority — no
   * separate expected table is duplicated in the test.
   */
  function expectedMetadata(
    entry: (typeof runtimeAuthzRegistryEntries)[number],
  ): AuthzPreHandler["authz"] {
    const strategy = entry.runtimeAuthz!;
    switch (strategy.kind) {
      case "candidate_context":
        return { kind: "candidate_context", permission: entry.permission };
      case "exam_eligibility":
        return {
          kind: "exam_eligibility",
          permission: entry.permission,
          resourceIdKey: strategy.resourceIdKey,
          eligibilityDenialMode: strategy.eligibilityDenialMode,
        };
      case "own_attempt":
        return {
          kind: "own_attempt",
          permission: entry.permission,
          resourceIdKey: strategy.resourceIdKey,
        };
    }
  }

  it.each(runtimeAuthzRegistryEntries)(
    "$method $path — runtime metadata matches registry declaration",
    (entry) => {
      const matches = capturedRoutes.filter(
        (r) => r.method === entry.method && r.url.endsWith(entry.path),
      );
      expect(
        matches,
        `no captured route for ${entry.method} ${entry.path}`,
      ).toHaveLength(1);
      expect(matches[0]!.authzCount).toBe(1);
      expect(matches[0]!.authzHandlers).toHaveLength(1);
      expect(matches[0]!.authzHandlers[0]).toEqual(expectedMetadata(entry));
    },
  );

  it("candidate_context routes have no resolver/resourceIdKey in runtime metadata", () => {
    const contextEntries = runtimeAuthzRegistryEntries.filter(
      (e) => e.runtimeAuthz?.kind === "candidate_context",
    );
    for (const entry of contextEntries) {
      const matches = capturedRoutes.filter(
        (r) => r.method === entry.method && r.url.endsWith(entry.path),
      );
      expect(matches).toHaveLength(1);
      const meta = matches[0]!.authzHandlers[0];
      expect(meta).toBeDefined();
      expect(meta!.kind).toBe("candidate_context");
      expect(meta).not.toHaveProperty("resolverKey");
      expect(meta).not.toHaveProperty("resourceIdKey");
    }
  });

  it("exam_eligibility routes always have resourceIdKey: examId", () => {
    const eligibilityEntries = runtimeAuthzRegistryEntries.filter(
      (e) => e.runtimeAuthz?.kind === "exam_eligibility",
    );
    expect(eligibilityEntries).toHaveLength(3);
    for (const entry of eligibilityEntries) {
      const strategy = entry.runtimeAuthz! as Extract<
        CandidateRuntimeAuthzStrategy,
        { kind: "exam_eligibility" }
      >;
      expect(strategy.resourceIdKey).toBe("examId");
      const matches = capturedRoutes.filter(
        (r) => r.method === entry.method && r.url.endsWith(entry.path),
      );
      expect(matches).toHaveLength(1);
      expect(matches[0]!.authzHandlers[0]).toEqual(
        expect.objectContaining({ resourceIdKey: "examId" }),
      );
    }
  });

  it("own_attempt routes always have resourceIdKey: id or attemptId", () => {
    const ownAttemptEntries = runtimeAuthzRegistryEntries.filter(
      (e) => e.runtimeAuthz?.kind === "own_attempt",
    );
    expect(ownAttemptEntries).toHaveLength(8);
    for (const entry of ownAttemptEntries) {
      const strategy = entry.runtimeAuthz! as Extract<
        CandidateRuntimeAuthzStrategy,
        { kind: "own_attempt" }
      >;
      expect(["id", "attemptId"]).toContain(strategy.resourceIdKey);
      const matches = capturedRoutes.filter(
        (r) => r.method === entry.method && r.url.endsWith(entry.path),
      );
      expect(matches).toHaveLength(1);
      expect(matches[0]!.authzHandlers[0]).toEqual(
        expect.objectContaining({ resourceIdKey: strategy.resourceIdKey }),
      );
    }
  });

  // ──────────────────────── M10-B conformance ────────────────────────

  /**
   * M10-B: the admin/management routes in `adminFlatCapabilityRouteSpecs` below use flat
   * capability-based gates — each spec is asserted to have exactly one
   * flat-capability handler and zero scoped / role / permission-list handlers.
   *
   * "Flat" means organizational scope only: these routes resolve no resource
   * assignment, so their authorization is the capability preset plus the
   * handler's own org-anchor check (`ensureTargetOrg`). Resource-assignment
   * scoping for other route families is owned by the scoped-capability gates
   * (`requireScopedCapability`, ADR-010) and asserted in the scoped-grant
   * block below — not here.
   *
   * This conformance test verifies structural correctness of the capability
   * gate declarations for these specs. It does NOT prove resource-level
   * authorization closure.
   */
  const adminFlatCapabilityRouteSpecs: Array<{
    method: string;
    path: string;
    permission: string;
  }> = [
    // 3 admin attempt routes that REMAIN flat after J4-I1B:
    //   - POST /admin/attempts/:attemptId/misconduct,
    //   - POST /admin/attempts/:attemptId/force-submit,
    //   - GET  /admin/attempts/:attemptId/timeline
    // were flipped to requireScopedCapability by J4-I1B (ADR-015 §8) and are
    // asserted in the scoped-grant block below — NOT here.
    {
      method: "GET",
      path: "/admin/attempts/:attemptId/export",
      permission: "attempt.export",
    },
    {
      method: "GET",
      path: "/admin/attempts/:attemptId/export/csv",
      permission: "attempt.export",
    },
    // 5 exam lifecycle routes that REMAIN flat after issue #286:
    // unpublish/extend/cancel/archive/delete are Admin-only permissions
    // (never in the Teacher preset), so no course-scope gate is needed.
    {
      method: "POST",
      path: "/exams/:id/unpublish",
      permission: "exam.unpublish",
    },
    { method: "POST", path: "/exams/:id/extend", permission: "exam.extend" },
    { method: "POST", path: "/exams/:id/cancel", permission: "exam.cancel" },
    { method: "POST", path: "/exams/:id/archive", permission: "exam.archive" },
    { method: "DELETE", path: "/exams/:id", permission: "exam.delete" },
    // DELETE /courses/:id stays flat: CourseDelete is Admin-only.
    { method: "DELETE", path: "/courses/:id", permission: "course.delete" },
    // 1 score export route
    {
      method: "GET",
      path: "/exams/:id/export/scores",
      permission: "score.export",
    },
  ];

  /**
   * Per-route M10-B conformance. For each spec in `adminFlatCapabilityRouteSpecs` we prove:
   *
   *   - exactly one matching route registration exists;
   *   - exactly one flat-capability handler is wired;
   *   - the flat capability carries the expected permission;
   *   - zero scoped-capability handlers are wired;
   *   - zero legacy role handlers are wired;
   *   - zero legacy permission-list handlers are wired.
   *
   * The role / permission-list assertions use the `_isRequireRole` /
   * `_isRequirePermission` introspection tags applied at the decorators.
   * Filtering only through `isAuthzPreHandler` would silently exclude role
   * handlers and make the assertion vacuous for any route that carried BOTH a
   * role gate and a capability gate; the tag-based classification closes that
   * hole.
   */
  it.each(adminFlatCapabilityRouteSpecs)(
    "$method $path — flat capability gate, no role/permission gate",
    ({ method, path, permission }) => {
      const matches = capturedRoutes.filter(
        (r) => r.method === method && r.url.endsWith(path),
      );
      expect(matches, `no captured route for ${method} ${path}`).toHaveLength(
        1,
      );
      const route = matches[0]!;
      // Flat-capability gate: exactly one, with the right permission.
      expect(
        route.flatCapabilityHandlerCount,
        `${method} ${path} flat count`,
      ).toBe(1);
      expect(route.authzHandlers).toHaveLength(1);
      expect(route.authzHandlers[0]).toEqual({ kind: "flat", permission });
      // No scoped / candidate-runtime gates.
      expect(
        route.scopedCapabilityHandlerCount,
        `${method} ${path} scoped count`,
      ).toBe(0);
      // No legacy role gate — the M10-B migration removed these.
      expect(route.roleHandlerCount, `${method} ${path} role gate count`).toBe(
        0,
      );
      // No legacy permission-list gate either.
      expect(
        route.permissionListHandlerCount,
        `${method} ${path} permission-list gate count`,
      ).toBe(0);
    },
  );

  // ──────────────────────── Scoped-grant conformance ────────────────────────

  /**
   * The operator time-grant route is resource-aware: it resolves the target
   * Attempt scope before the handler runs (ADR-013 / ADR-010 §3.9). This is
   * the M10-B superset — a scoped gate that first checks the Admin preset,
   * then resolves the Attempt's organization + parent chain and fail-closes
   * (404 / 403 / 503). The route registry declares scope: Attempt / resolver:
   * "attempt"; this proves the live preHandler matches.
   */
  it("[scoped] POST /admin/attempts/:attemptId/time-grants — scoped Attempt resolver gate", () => {
    const matches = capturedRoutes.filter(
      (r) =>
        r.method === "POST" &&
        r.url.endsWith("/admin/attempts/:attemptId/time-grants"),
    );
    expect(matches).toHaveLength(1);
    const route = matches[0]!;
    expect(route.scopedCapabilityHandlerCount, "time-grants scoped count").toBe(
      1,
    );
    expect(route.flatCapabilityHandlerCount, "time-grants flat count").toBe(0);
    expect(route.roleHandlerCount).toBe(0);
    expect(route.permissionListHandlerCount).toBe(0);
    expect(route.authzHandlers[0]).toEqual({
      kind: "scoped",
      permission: "attempt.time.grant",
      resolverKey: "attempt",
      resourceIdKey: "attemptId",
    });
  });

  // ──────────────────── J4-I1B flipped attempt gates ────────────────────

  /**
   * J4-I1B (ADR-015 §8): misconduct / force-submit were flipped from flat to
   * `requireScopedCapability` — they stay scoped for target existence, tenant,
   * and parent-chain validation even though their grants are REMOVED from the
   * Proctor preset (proctorAccess = admin_only). timeline additionally carries
   * the Proctor-assignment enforcement (proctorAccess = assignment_scoped).
   */
  it.each([
    {
      method: "POST",
      path: "/admin/attempts/:attemptId/misconduct",
      permission: "attempt.misconduct.mark",
    },
    {
      method: "POST",
      path: "/admin/attempts/:attemptId/force-submit",
      permission: "attempt.force_submit",
    },
  ])(
    "[J4-I1B] $method $path — scoped Attempt resolver gate, no Proctor assignment enforcement (admin_only)",
    ({ method, path, permission }) => {
      const matches = capturedRoutes.filter(
        (r) => r.method === method && r.url.endsWith(path),
      );
      expect(matches, `no captured route for ${method} ${path}`).toHaveLength(
        1,
      );
      const route = matches[0]!;
      expect(route.scopedCapabilityHandlerCount).toBe(1);
      expect(route.flatCapabilityHandlerCount).toBe(0);
      expect(route.roleHandlerCount).toBe(0);
      expect(route.permissionListHandlerCount).toBe(0);
      expect(route.authzHandlers[0]).toEqual({
        kind: "scoped",
        permission,
        resolverKey: "attempt",
        resourceIdKey: "attemptId",
      });
    },
  );

  // ──────────────── S4-B roster admission & binding gates (#645) ────────────────

  /**
   * ADR-030 D3/D2: the staff admission commands are exam-scoped through the
   * exam resolver; the binding commands are candidate-scoped through the
   * NEWLY-REGISTERED candidate resolver (the D7 step-4 authorization
   * vocabulary). All ten routes are Admin-only (proctorAccess admin_only in
   * the registry) with exactly one scoped gate and zero legacy gates.
   */
  const s4bScopedSpecs: Array<{
    method: string;
    path: string;
    permission: string;
    resolverKey: string;
    resourceIdKey: string;
  }> = [
    {
      method: "POST",
      path: "/exams/:examId/roster-admission/enable",
      permission: "exam.roster.manage",
      resolverKey: "exam",
      resourceIdKey: "examId",
    },
    {
      method: "POST",
      path: "/exams/:examId/roster",
      permission: "exam.roster.manage",
      resolverKey: "exam",
      resourceIdKey: "examId",
    },
    {
      method: "PATCH",
      path: "/exams/:examId/roster/:entryId",
      permission: "exam.roster.manage",
      resolverKey: "exam",
      resourceIdKey: "examId",
    },
    {
      method: "DELETE",
      path: "/exams/:examId/roster/:entryId",
      permission: "exam.roster.manage",
      resolverKey: "exam",
      resourceIdKey: "examId",
    },
    {
      method: "POST",
      path: "/exams/:examId/admission-credentials",
      permission: "exam.admission.credential.issue",
      resolverKey: "exam",
      resourceIdKey: "examId",
    },
    {
      method: "DELETE",
      path: "/exams/:examId/admission-credentials/:credentialId",
      permission: "exam.admission.credential.revoke",
      resolverKey: "exam",
      resourceIdKey: "examId",
    },
    {
      method: "DELETE",
      path: "/exams/:examId/admission-sessions/:sessionId",
      permission: "exam.admission.session.revoke",
      resolverKey: "exam",
      resourceIdKey: "examId",
    },
    {
      method: "POST",
      path: "/candidates/:id/binding/bind",
      permission: "candidate.binding.bind",
      resolverKey: "candidate",
      resourceIdKey: "id",
    },
    {
      method: "POST",
      path: "/candidates/:id/binding/claim",
      permission: "candidate.binding.bind",
      resolverKey: "candidate",
      resourceIdKey: "id",
    },
    {
      method: "POST",
      path: "/candidates/:id/binding/unbind",
      permission: "candidate.binding.unbind",
      resolverKey: "candidate",
      resourceIdKey: "id",
    },
    {
      method: "POST",
      path: "/candidates/:id/binding/rebind",
      permission: "candidate.binding.rebind",
      resolverKey: "candidate",
      resourceIdKey: "id",
    },
  ];

  it.each(s4bScopedSpecs)(
    "[S4-B] $method $path — scoped $resolverKey resolver gate, Admin-only",
    ({ method, path, permission, resolverKey, resourceIdKey }) => {
      const matches = capturedRoutes.filter(
        (r) => r.method === method && r.url.endsWith(path),
      );
      expect(matches, `no captured route for ${method} ${path}`).toHaveLength(
        1,
      );
      const route = matches[0]!;
      expect(route.scopedCapabilityHandlerCount).toBe(1);
      expect(route.flatCapabilityHandlerCount).toBe(0);
      expect(route.roleHandlerCount).toBe(0);
      expect(route.permissionListHandlerCount).toBe(0);
      expect(route.authzHandlers).toHaveLength(1);
      expect(route.authzHandlers[0]).toEqual({
        kind: "scoped",
        permission,
        resolverKey,
        resourceIdKey,
      });
    },
  );

  it("[J4-I1B] GET /admin/attempts/:attemptId/timeline — scoped Attempt resolver gate WITH Proctor assignment enforcement", () => {
    const matches = capturedRoutes.filter(
      (r) =>
        r.method === "GET" &&
        r.url.endsWith("/admin/attempts/:attemptId/timeline"),
    );
    expect(matches).toHaveLength(1);
    const route = matches[0]!;
    expect(route.scopedCapabilityHandlerCount).toBe(1);
    expect(route.flatCapabilityHandlerCount).toBe(0);
    expect(route.roleHandlerCount).toBe(0);
    expect(route.permissionListHandlerCount).toBe(0);
    expect(route.authzHandlers[0]).toEqual({
      kind: "scoped",
      permission: "attempt.timeline.view",
      resolverKey: "attempt",
      resourceIdKey: "attemptId",
      proctorAccess: "assignment_scoped",
    });
  });

  // ──────────────── Issue #286 flipped Teacher-scope gates ────────────────

  /**
   * Issue #286: course/question/exam read-write routes were flipped from flat
   * `requireCapability` to `requireScopedCapability` with
   * `teacherAccess: "course_assignment_scoped"` — target existence, tenant,
   * durable parent chain, and (for non-Admin actors) the ACTIVE
   * Teacher-to-Course assignment are all validated before the handler. The
   * resolverKey/resourceIdKey pairs prove the scope anchor: question routes
   * resolve through the question's DURABLE parent course, exam routes through
   * the exam → course chain; create-style routes source the parent courseId
   * from the request BODY.
   */
  const teacherScopedSpecs: Array<{
    method: string;
    path: string;
    permission: string;
    resolverKey: string;
    resourceIdKey: string;
  }> = [
    // courses
    {
      method: "GET",
      path: "/courses/:id",
      permission: "course.view",
      resolverKey: "course",
      resourceIdKey: "id",
    },
    {
      method: "PATCH",
      path: "/courses/:id",
      permission: "course.update",
      resolverKey: "course",
      resourceIdKey: "id",
    },
    // questions (detail/write resolve through the durable parent course)
    {
      method: "GET",
      path: "/questions/:id",
      permission: "question.view",
      resolverKey: "question",
      resourceIdKey: "id",
    },
    {
      method: "PATCH",
      path: "/questions/:id",
      permission: "question.update",
      resolverKey: "question",
      resourceIdKey: "id",
    },
    {
      method: "DELETE",
      path: "/questions/:id",
      permission: "question.delete",
      resolverKey: "question",
      resourceIdKey: "id",
    },
    // question create/import source the parent course from the BODY
    {
      method: "POST",
      path: "/questions",
      permission: "question.create",
      resolverKey: "course",
      resourceIdKey: "courseId",
    },
    {
      method: "POST",
      path: "/questions/import",
      permission: "question.import",
      resolverKey: "course",
      resourceIdKey: "courseId",
    },
    // exams (course chain) — create sources courseId from the BODY
    {
      method: "GET",
      path: "/exams/:id",
      permission: "exam.view",
      resolverKey: "exam",
      resourceIdKey: "id",
    },
    {
      method: "PATCH",
      path: "/exams/:id",
      permission: "exam.update",
      resolverKey: "exam",
      resourceIdKey: "id",
    },
    {
      method: "POST",
      path: "/exams",
      permission: "exam.create",
      resolverKey: "course",
      resourceIdKey: "courseId",
    },
    {
      method: "POST",
      path: "/exams/:id/publish",
      permission: "exam.publish",
      resolverKey: "exam",
      resourceIdKey: "id",
    },
    {
      method: "POST",
      path: "/exams/:id/close",
      permission: "exam.close",
      resolverKey: "exam",
      resourceIdKey: "id",
    },
    {
      method: "POST",
      path: "/exams/:id/publish-results",
      permission: "exam.result.publish",
      resolverKey: "exam",
      resourceIdKey: "id",
    },
    // enrollments + candidate live status anchor on the exam
    {
      method: "GET",
      path: "/exams/:examId/enrollments",
      permission: "exam.enrollment.manage",
      resolverKey: "exam",
      resourceIdKey: "examId",
    },
    {
      method: "POST",
      path: "/exams/:examId/enrollments",
      permission: "exam.enrollment.manage",
      resolverKey: "exam",
      resourceIdKey: "examId",
    },
    {
      method: "DELETE",
      path: "/exams/:examId/enrollments/:enrollmentId",
      permission: "exam.enrollment.manage",
      resolverKey: "exam",
      resourceIdKey: "examId",
    },
    {
      method: "GET",
      path: "/admin/exams/:examId/candidates/status",
      permission: "exam.enrollment.manage",
      resolverKey: "exam",
      resourceIdKey: "examId",
    },
    // score list
    {
      method: "GET",
      path: "/exams/:id/scores",
      permission: "score.all.view",
      resolverKey: "exam",
      resourceIdKey: "id",
    },
  ];

  it("has exactly 18 issue-286 teacher-scoped routes defined", () => {
    expect(teacherScopedSpecs).toHaveLength(18);
  });

  // ──────────────────── issue-296 Grader@Exam conformance ────────────────────
  //
  // The two grading detail/write routes resolve the attempt→exam chain and
  // additionally require an active Grader-to-Exam assignment for non-Admin
  // actors (graderAccess: "exam_assignment_scoped"). The grading-queue LIST
  // is a flat GradingQueueView gate whose Grader scoping is handler-level SQL
  // filtering (BEFORE pagination/count) — asserted by the grader matrix
  // tests, not by gate metadata, mirroring the issue-286 LIST surfaces.
  const graderScopedSpecs: Array<{
    method: string;
    path: string;
    permission: string;
    resolverKey: string;
    resourceIdKey: string;
  }> = [
    {
      method: "GET",
      path: "/admin/attempts/:attemptId/grading-details",
      permission: "grading.detail.view",
      resolverKey: "attempt",
      resourceIdKey: "attemptId",
    },
    {
      method: "POST",
      path: "/admin/attempts/:attemptId/grade-question",
      permission: "grading.score.write",
      resolverKey: "attempt",
      resourceIdKey: "attemptId",
    },
  ];

  it("has exactly 2 issue-296 grader-scoped routes defined", () => {
    expect(graderScopedSpecs).toHaveLength(2);
  });

  it.each(graderScopedSpecs)(
    "[issue-296] $method $path — scoped $resolverKey resolver gate WITH Grader exam-assignment enforcement",
    ({ method, path, permission, resolverKey, resourceIdKey }) => {
      const matches = capturedRoutes.filter(
        (r) => r.method === method && r.url.endsWith(path),
      );
      expect(matches, `no captured route for ${method} ${path}`).toHaveLength(
        1,
      );
      const route = matches[0]!;
      expect(
        route.scopedCapabilityHandlerCount,
        `${method} ${path} scoped count`,
      ).toBe(1);
      expect(
        route.flatCapabilityHandlerCount,
        `${method} ${path} flat count`,
      ).toBe(0);
      expect(route.roleHandlerCount, `${method} ${path} role gate count`).toBe(
        0,
      );
      expect(route.permissionListHandlerCount).toBe(0);
      expect(route.authzHandlers[0]).toEqual({
        kind: "scoped",
        permission,
        resolverKey,
        resourceIdKey,
        graderAccess: "exam_assignment_scoped",
      });
    },
  );

  it.each(teacherScopedSpecs)(
    "[issue-286] $method $path — scoped $resolverKey resolver gate WITH Teacher course-assignment enforcement",
    ({ method, path, permission, resolverKey, resourceIdKey }) => {
      const matches = capturedRoutes.filter(
        (r) => r.method === method && r.url.endsWith(path),
      );
      expect(matches, `no captured route for ${method} ${path}`).toHaveLength(
        1,
      );
      const route = matches[0]!;
      expect(
        route.scopedCapabilityHandlerCount,
        `${method} ${path} scoped count`,
      ).toBe(1);
      expect(
        route.flatCapabilityHandlerCount,
        `${method} ${path} flat count`,
      ).toBe(0);
      expect(route.roleHandlerCount, `${method} ${path} role gate count`).toBe(
        0,
      );
      expect(route.permissionListHandlerCount).toBe(0);
      expect(route.authzHandlers[0]).toEqual({
        kind: "scoped",
        permission,
        resolverKey,
        resourceIdKey,
        teacherAccess: "course_assignment_scoped",
      });
    },
  );

  // ──────────────────────── M10-C conformance ────────────────────────

  /**
   * M10-C: identity & role-assignment authority. The route inventory, methods
   * and target permissions live in `identityAuthorityRouteSpecs` below — the registration
   * under test, not a copy. Each entry is a flat capability gate (no resolver).
   * Org-anchor isolation is enforced by `ensureTargetOrg` in the handlers.
   *
   * INVARIANT: every primary-active assignment mutation path keeps the
   * `users.role` compatibility cache in sync via `syncUsersRoleFromPrimary`
   * (POST/PATCH/DELETE in roleAssignments.ts; PATCH role-change in user.ts).
   * `users.role` is a cache; authorization reads the capability authority.
   */
  const identityAuthorityRouteSpecs: Array<{
    method: string;
    path: string;
    permission: string;
  }> = [
    // 5 user.ts routes (migrationStage 6)
    { method: "GET", path: "/users", permission: "user.view" },
    { method: "POST", path: "/users", permission: "user.create" },
    { method: "PATCH", path: "/users/:id", permission: "user.update" },
    {
      method: "POST",
      path: "/users/:id/reset-password",
      permission: "user.password.reset",
    },
    { method: "DELETE", path: "/users/:id", permission: "user.delete" },
    // 5 roleAssignments.ts routes (migrationStage 8)
    {
      method: "GET",
      path: "/roles/assignable",
      permission: "user.role.assign",
    },
    {
      method: "GET",
      path: "/users/:id/role-assignments",
      permission: "user.view",
    },
    {
      method: "POST",
      path: "/users/:id/role-assignments",
      permission: "user.role.assign",
    },
    {
      method: "PATCH",
      path: "/role-assignments/:assignmentId",
      permission: "user.role.assign",
    },
    {
      method: "DELETE",
      path: "/role-assignments/:assignmentId",
      permission: "user.role.assign",
    },
  ];

  it("has exactly 10 identity-authority routes defined", () => {
    expect(identityAuthorityRouteSpecs).toHaveLength(10);
  });

  /**
   * Per-route M10-C conformance. For each of the 10 routes we prove:
   *
   *   - exactly one matching route registration exists;
   *   - exactly one flat-capability handler is wired;
   *   - the flat capability carries the expected permission;
   *   - zero scoped-capability handlers are wired;
   *   - zero legacy role handlers are wired (the M10-C migration removed these);
   *   - zero legacy permission-list handlers are wired.
   *
   * Same non-vacuity discipline as M10-B: the role / permission-list
   * assertions rely on the `_isRequireRole` / `_isRequirePermission`
   * introspection tags attached at the decorators, and the negative-control
   * test below proves the classifier actually detects role gates.
   */
  it.each(identityAuthorityRouteSpecs)(
    "$method $path — flat capability gate, no role/permission gate",
    ({ method, path, permission }) => {
      const matches = capturedRoutes.filter(
        (r) => r.method === method && r.url.endsWith(path),
      );
      expect(matches, `no captured route for ${method} ${path}`).toHaveLength(
        1,
      );
      const route = matches[0]!;
      expect(
        route.flatCapabilityHandlerCount,
        `${method} ${path} flat count`,
      ).toBe(1);
      expect(route.authzHandlers).toHaveLength(1);
      expect(route.authzHandlers[0]).toEqual({ kind: "flat", permission });
      expect(
        route.scopedCapabilityHandlerCount,
        `${method} ${path} scoped count`,
      ).toBe(0);
      expect(route.roleHandlerCount, `${method} ${path} role gate count`).toBe(
        0,
      );
      expect(
        route.permissionListHandlerCount,
        `${method} ${path} permission-list gate count`,
      ).toBe(0);
    },
  );

  /**
   * Negative control. Proves the tag-based classification
   * actually detects a role gate. Without this, the corrected assertion above
   * could still be vacuous — for example if the tag were never set or the
   * classifier silently ignored it.
   *
   * Registers a SYNTHETIC test-only route whose preHandler chain contains
   * BOTH `authenticate` AND `requireRole(["Admin"])` AND
   * `requireCapability(Permission.ExamView)`. The capture pipeline must report
   * exactly one role handler and exactly one flat-capability handler. This
   * synthetic route is NOT part of the production inventory.
   */
  it("negative control — capture detects a role gate on a synthetic route", async () => {
    const syntheticCaptured: CapturedRoute[] = [];
    const syntheticPlugin: FastifyPluginAsync = async (fastify) => {
      fastify.addHook("onRoute", (routeOptions) => {
        const preHandlers = asArray(routeOptions.preHandler).filter(Boolean);
        const classified = preHandlers.map((ph) => classifyPreHandler(ph));
        const authzHandlers = classified
          .filter((c) => c.authz !== null)
          .map((c) => c.authz) as AuthzPreHandler["authz"][];
        syntheticCaptured.push({
          method:
            typeof routeOptions.method === "string"
              ? routeOptions.method
              : "UNKNOWN",
          url: routeOptions.url as string,
          authzHandlers,
          authzCount: authzHandlers.length,
          classified,
          roleHandlerCount: classified.filter((c) => c.kind === "role").length,
          permissionListHandlerCount: classified.filter(
            (c) => c.kind === "permission_list",
          ).length,
          flatCapabilityHandlerCount: classified.filter(
            (c) => c.kind === "flat",
          ).length,
          scopedCapabilityHandlerCount: classified.filter(
            (c) => c.kind === "scoped",
          ).length,
        });
      });
      // Synthetic route: a deliberately mixed chain the production inventory
      // must NEVER contain on an M10-B route. The auth plugins come from
      // buildTestApp (same production decorators that attach the
      // `_isRequireRole` / `_isRequirePermission` / `_isAuthenticate` tags).
      fastify.get(
        "/synthetic-negative-control",
        {
          preHandler: [
            fastify.authenticateAccount,
            fastify.requireRole(["Admin"]),
            fastify.requireCapability(Permission.ExamView),
          ],
        },
        // Handler is never invoked — the route exists only so onRoute fires
        // and the preHandler chain is captured.
        async () => "ok",
      );
    };

    const syntheticCtx = await buildTestApp(syntheticPlugin, {
      prefix: "/api",
    });
    await syntheticCtx.cleanup();

    expect(syntheticCaptured.length).toBeGreaterThanOrEqual(1);
    // Find the synthetic GET route explicitly — Fastify may also auto-register
    // a HEAD route for GET handlers, which is irrelevant to this control.
    const synthetic = syntheticCaptured.find(
      (r) =>
        r.method === "GET" && r.url.endsWith("/synthetic-negative-control"),
    );
    expect(
      synthetic,
      "synthetic negative-control route must be captured",
    ).toBeDefined();
    // The classifier MUST see the role gate. If it returns 0 here, the M10-B
    // assertion above is vacuous.
    expect(synthetic!.roleHandlerCount).toBe(1);
    expect(synthetic!.flatCapabilityHandlerCount).toBe(1);
    expect(synthetic!.permissionListHandlerCount).toBe(0);
    expect(synthetic!.scopedCapabilityHandlerCount).toBe(0);
    // The role handler's allowed-roles list is recoverable.
    const roleHandler = synthetic!.classified.find((c) => c.kind === "role");
    expect(roleHandler).toBeDefined();
    expect(roleHandler!.allowedRoles).toEqual(["Admin"]);
  });

  // ──────────────────────── M10-D conformance ────────────────────────

  /**
   * M10-D route identity allowlist: 17 organization/system administrative
   * surface routes. These are the routes that M10-D migrates from legacy
   * requireRole(["Admin"]) to flat requireCapability(permission).
   *
   * The allowlist contains method + path only — permission is read from
   * ROUTE_PERMISSION_REGISTRY, NOT duplicated here. This ensures registry
   * drift is detectable: if the registry's permission changes but the
   * runtime gate stays the same, this test fails.
   */
  const adminSurfaceRouteKeys = new Set([
    "GET /candidate-fields",
    "POST /candidate-fields",
    "PATCH /candidate-fields/:id",
    "DELETE /candidate-fields/:id",
    "GET /candidate-fields/template",
    "GET /admin/settings",
    "GET /admin/settings/branding",
    "PATCH /admin/settings/branding",
    "GET /system/health",
    "GET /system/dashboard",
    "GET /system/diagnostics",
    "GET /admin/import-logs",
    "POST /email/test",
    "GET /admin/audit-logs",
    "POST /candidates",
    "PATCH /candidates/:id",
    "POST /candidates/import",
  ]);

  /**
   * Select the 17 M10-D entries from ROUTE_PERMISSION_REGISTRY.
   * Permission values come from the registry — never hard-coded in the test.
   */
  const adminSurfaceRegistryEntries = ROUTE_PERMISSION_REGISTRY.filter((e) =>
    adminSurfaceRouteKeys.has(`${e.method} ${e.path}`),
  );

  it("admin-surface route key allowlist has exactly 17 entries", () => {
    expect(adminSurfaceRouteKeys.size).toBe(17);
  });

  it("ROUTE_PERMISSION_REGISTRY contains exactly 17 matching admin-surface entries", () => {
    expect(adminSurfaceRegistryEntries).toHaveLength(17);
  });

  it("no admin-surface allowlist key matches more than one registry entry", () => {
    const keyCounts = new Map<string, number>();
    for (const e of adminSurfaceRegistryEntries) {
      const key = `${e.method} ${e.path}`;
      keyCounts.set(key, (keyCounts.get(key) ?? 0) + 1);
    }
    for (const [key, count] of keyCounts) {
      expect(count, `${key} appears ${count} times in registry`).toBe(1);
    }
  });

  it.each(adminSurfaceRegistryEntries)(
    "$method $path — flat capability gate, no role/permission gate",
    (entry) => {
      const matches = capturedRoutes.filter(
        (r) => r.method === entry.method && r.url.endsWith(entry.path),
      );
      expect(
        matches,
        `no captured route for ${entry.method} ${entry.path}`,
      ).toHaveLength(1);
      const route = matches[0]!;
      expect(
        route.flatCapabilityHandlerCount,
        `${entry.method} ${entry.path} flat count`,
      ).toBe(1);
      expect(route.authzHandlers).toHaveLength(1);
      expect(route.authzHandlers[0]).toEqual({
        kind: "flat",
        permission: entry.permission,
      });
      expect(
        route.scopedCapabilityHandlerCount,
        `${entry.method} ${entry.path} scoped count`,
      ).toBe(0);
      expect(
        route.roleHandlerCount,
        `${entry.method} ${entry.path} role gate count`,
      ).toBe(0);
      expect(
        route.permissionListHandlerCount,
        `${entry.method} ${entry.path} permission-list gate count`,
      ).toBe(0);
    },
  );
});
