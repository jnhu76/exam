import type { FastifyPluginAsync, FastifyRequest, FastifyReply } from "fastify";
import fp from "fastify-plugin";
import { verifyJWT, deriveSessionId } from "@exam/auth/session";
import type { Role, Permission } from "@exam/domain";
import { type PermissionKey } from "@exam/authz";
import { createUserRepo } from "@exam/db/repository/userRepo";
import { createAdmissionSessionRepo } from "@exam/db/repository/admissionSessionRepo";
import { hashToken } from "@exam/auth/tokens";
import { createCandidateSessionRequestContext } from "@exam/domain";
import { and, eq } from "drizzle-orm";
import { admissionSessions } from "@exam/db/schema/pg";
import { buildErrorResponse } from "../lib/errorResponse.js";
import { getRuntimeConfig } from "../config/runtimeConfig.js";
import type { AuthzPreHandler } from "../types/fastify-auth.d.js";
import type { RuntimeRequestContext } from "../types/requestContext.js";
import {
  loadAssignmentAuthority,
  type AssignmentAuthorityFailureReason,
} from "../authz/assignmentAuthority.js";

/**
 * Dependency-injection seam for the assignment authority loader. Production
 * wires the real {@link loadAssignmentAuthority}; tests inject a throwing
 * stub to prove `authenticate` fails closed end-to-end (E14) without falling
 * back to `users.role`.
 */
export type LoadAssignmentAuthorityFn = typeof loadAssignmentAuthority;

/** Reasons that map to 401 (the actor is genuinely not authorized). */
const AUTHORITY_401_REASONS = new Set<AssignmentAuthorityFailureReason>([
  "no_active_assignments",
]);

/**
 * ADR-030 D3 (#645): authenticates a roster candidate's admission session.
 *
 * The session token is a 256-bit capability token looked up by its SHA-256
 * digest (no users row, no role assignments — the principal is the session
 * itself, org-anchored and exam-scoped). Every failure (unknown, expired,
 * revoked) is the same 401 AUTH_REQUIRED: no existence oracle. The
 * capability set is the FIXED Candidate own-scope subset the ADR grants the
 * credential subject — it never comes from user_role_assignments and never
 * widens beyond the session's single exam.
 */
async function authenticateAdmissionSession(
  fastify: {
    db: Parameters<typeof createAdmissionSessionRepo>[0];
    log: FastifyRequest["log"];
    now: () => Date;
  },
  sessionToken: string,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  let session: Awaited<
    ReturnType<
      ReturnType<typeof createAdmissionSessionRepo>["findByIdByTokenDigest"]
    >
  >;
  try {
    session = await createAdmissionSessionRepo(
      fastify.db,
    ).findByIdByTokenDigest(hashToken(sessionToken));
  } catch (err) {
    request.log.error(
      { err, requestId: request.id },
      "Database error during admission-session authentication",
    );
    return reply
      .code(500)
      .send(buildErrorResponse(request.id, "INTERNAL_ERROR"));
  }
  if (
    !session ||
    session.revokedAt !== null ||
    session.expiresAt.getTime() <= fastify.now().getTime()
  ) {
    return reply
      .code(401)
      .send(buildErrorResponse(request.id, "AUTH_REQUIRED"));
  }
  const capabilities: readonly PermissionKey[] = [
    "exam.take",
    "attempt.view_own",
    "attempt.start",
    "attempt.answer.save",
    "attempt.submit",
    "attempt.restore",
    "attempt.heartbeat.send",
  ];
  const ctx: RuntimeRequestContext = {
    ...createCandidateSessionRequestContext({
      organizationId: session.organizationId,
      candidateId: session.candidateProfileId,
      examId: session.examId,
      sessionId: session.id,
    }),
    roles: ["Candidate"],
    capabilities,
  };
  request.ctx = ctx;
  request.log = request.log.child({
    principal: "candidate_session",
    candidateId: session.candidateProfileId,
    organizationId: session.organizationId,
  });
}

/**
 * Fastify plugin that registers authentication and authorization decorators
 * on the Fastify instance. Provides {@link authenticate} for JWT-based
 * request authentication and {@link requireCapability}/{@link requireRole}
 * for route-level authorization guards.
 *
 * `authenticate` resolves the actor's authority from ACTIVE
 * `user_role_assignments` rows (union-of-assignments authority) — NOT from `users.role` or the
 * JWT `role` claim. The JWT claim is telemetry only. All integrity / DB
 * failures fail closed; none fall back to `users.role`.
 */
export interface AuthPluginOptions {
  /** Override the assignment authority loader (test seam; default: real). */
  loadAssignmentAuthority?: LoadAssignmentAuthorityFn;
}

export function buildAuthPlugin(
  options: AuthPluginOptions = {},
): FastifyPluginAsync {
  const loadAuthority =
    options.loadAssignmentAuthority ?? loadAssignmentAuthority;
  const authPlugin: FastifyPluginAsync = async (fastify) => {
    const jwtSecret = getRuntimeConfig().authSecret.jwtSecret;
    /**
     * Pre-handler that authenticates a request via the `auth-token` cookie.
     * Verifies the JWT, loads the user from the database, resolves the
     * assignment-backed authority, and populates `request.ctx`. Replies 401
     * on missing/invalid token, inactive user, or no active assignment; 503
     * AUTHZ_UNAVAILABLE on assignment-authority failure (never 401 for an
     * operational failure — that would hide an authz-system outage). A DB
     * failure while loading the user row is 500 INTERNAL_ERROR, also never 401.
     */
    const authenticateFn = async (
      request: FastifyRequest,
      reply: FastifyReply,
    ) => {
      let token: string | undefined;
      try {
        token = request.cookies["auth-token"];
        if (!token) {
          // ADR-030 D3 (#645): no account cookie — try the admission-session
          // cookie (the roster candidate's ONLY credential). The session
          // token is a high-entropy capability token (SHA-256 digest lookup);
          // an unknown/expired/revoked session is the same 401 as a missing
          // one (no existence oracle).
          const sessionToken = request.cookies["admission-session"];
          if (sessionToken) {
            return authenticateAdmissionSession(
              fastify,
              sessionToken,
              request,
              reply,
            );
          }
          return reply
            .code(401)
            .send(buildErrorResponse(request.id, "AUTH_REQUIRED"));
        }
      } catch {
        return reply
          .code(401)
          .send(buildErrorResponse(request.id, "AUTH_REQUIRED"));
      }

      let payload: Awaited<ReturnType<typeof verifyJWT>>;
      try {
        payload = verifyJWT(token, jwtSecret);
      } catch {
        return reply
          .code(401)
          .send(buildErrorResponse(request.id, "AUTH_REQUIRED"));
      }

      let user: Awaited<
        ReturnType<ReturnType<typeof createUserRepo>["findByOrganizationAndId"]>
      >;
      try {
        user = await createUserRepo(fastify.db).findByOrganizationAndId(
          {
            kind: "user" as const,
            actorId: payload.actorId,
            organizationId: payload.organizationId,
            role: payload.role,
            permissions: [],
            sessionId: "",
          },
          payload.actorId,
        );
      } catch (err) {
        fastify.log.error(
          { err, actorId: payload.actorId, requestId: request.id },
          "Database error during authentication",
        );
        return reply
          .code(500)
          .send(buildErrorResponse(request.id, "INTERNAL_ERROR"));
      }

      if (!user?.isActive) {
        return reply
          .code(401)
          .send(buildErrorResponse(request.id, "AUTH_REQUIRED"));
      }

      // #325: durable revocation authority. The token's authEpoch claim must
      // equal the user's current credential generation; a mismatch means the
      // epoch advanced after issuance (logout / password change / reset) and
      // the token is revoked. Same generic failure surface as invalid or
      // expired tokens — no epoch values, no reason distinction.
      if (payload.authEpoch !== user.authEpoch) {
        return reply
          .code(401)
          .send(buildErrorResponse(request.id, "AUTH_REQUIRED"));
      }

      // The authoritative runtime authority is resolved from ACTIVE
      // user_role_assignments. users.role / JWT role are compatibility
      // projections only — never authority.
      const lookupCtx = {
        kind: "user" as const,
        actorId: user.id,
        organizationId: user.organizationId,
        role: user.role as Role,
        permissions: [] as Permission[],
        sessionId: "",
      };
      let authority: Awaited<ReturnType<LoadAssignmentAuthorityFn>>;
      try {
        authority = await loadAuthority(fastify.db, lookupCtx, user.id);
      } catch (err) {
        // The loader threw (unexpected failure). Treat identically to an
        // operational / integrity failure: 503, never masquerade as 401,
        // never fall back to users.role (E14 / ADR §3.9).
        fastify.log.error(
          { err, actorId: user.id, requestId: request.id },
          "authenticate: assignment authority loader threw — fail closed",
        );
        return reply
          .code(503)
          .send(buildErrorResponse(request.id, "AUTHZ_UNAVAILABLE"));
      }
      if (!authority.ok) {
        // 401: the actor is genuinely not authorized (no active assignment).
        // 503: an operational / integrity failure — never masquerade as auth
        // failure, never fall back to users.role (ADR §3.9).
        if (AUTHORITY_401_REASONS.has(authority.reason)) {
          fastify.log.warn(
            { actorId: user.id, reason: authority.reason },
            "authenticate: no active assignment authority — deny login",
          );
          return reply
            .code(401)
            .send(buildErrorResponse(request.id, "AUTH_REQUIRED"));
        }
        fastify.log.error(
          { actorId: user.id, reason: authority.reason, requestId: request.id },
          "authenticate: assignment authority resolution failed — fail closed",
        );
        return reply
          .code(503)
          .send(buildErrorResponse(request.id, "AUTHZ_UNAVAILABLE"));
      }

      const ctx: RuntimeRequestContext = {
        kind: "user" as const,
        actorId: user.id,
        organizationId: user.organizationId,
        role: authority.authority.primaryRole as Role,
        roles: authority.authority.activeRoles,
        capabilities: authority.authority.capabilities,
        // Legacy compatibility slot; documented non-authoritative. No
        // production authz decision reads it.
        permissions: [],
        sessionId: deriveSessionId(token),
      };
      request.ctx = ctx;

      // Drift telemetry ONLY: the JWT role claim is advisory. A mismatch must
      // NEVER widen access (it cannot — capabilities come from assignments,
      // not the claim). Logged at debug so staging can spot stale sessions.
      if (payload.role && payload.role !== authority.authority.primaryRole) {
        request.log.debug(
          {
            actorId: user.id,
            jwtRole: payload.role,
            assignmentPrimary: authority.authority.primaryRole,
          },
          "auth.role_drift: JWT role claim differs from assignment primary (non-authoritative)",
        );
      }

      request.log = request.log.child({
        actorId: user.id,
        actorRole: authority.authority.primaryRole,
        organizationId: user.organizationId,
      });
    };

    Object.assign(authenticateFn, { _isAuthenticate: true });
    fastify.decorate("authenticate", authenticateFn);

    /**
     * Returns a pre-handler that checks whether the authenticated actor's role
     * is one of the allowed roles. Replies 401 if no context is present, or
     * 403 if the role is not in the allowed list.
     *
     * Tagged with `_isRequireRole: true` so conformance tests can distinguish a
     * legacy role gate from a capability gate by reference identity / marker
     * (mirroring the existing `_isAuthenticate` pattern). Capability-gated routes must NOT
     * carry a role gate; the conformance test asserts this is zero.
     */
    fastify.decorate("requireRole", (roles: Role[]) => {
      const handler = async (request: FastifyRequest, reply: FastifyReply) => {
        const ctx = request.ctx;
        if (!ctx) {
          return reply
            .code(401)
            .send(buildErrorResponse(request.id, "AUTH_REQUIRED"));
        }

        if (!roles.includes(ctx.role)) {
          return reply
            .code(403)
            .send(buildErrorResponse(request.id, "PERMISSION_DENIED"));
        }
      };
      Object.assign(handler, { _isRequireRole: true, _allowedRoles: roles });
      return handler;
    });

    // The legacy `requireRole` decorator has zero production route consumers;
    // it is retained solely as the test-fixture seam for the whole-app
    // zero-requireRole regression lock's negative control (it lets the
    // conformance test prove the classifier detects a synthetic role gate).
    // The authoritative capability gate is `requireCapability` below.

    /**
     * Returns a pre-handler that checks the authenticated actor's EFFECTIVE
     * capability set for a Phase 3 {@link PermissionKey} (union-of-assignments runtime
     * authority). This is the capability gate replacing `requireRole` on
     * sensitive routes.
     *
     * Decision: consults `ctx.capabilities` — the union of every active role
     * assignment's preset, resolved at authenticate time from
     * `user_role_assignments` (NOT from `users.role` or a single primary role).
     * A multi-role actor (e.g. primary Candidate + secondary Teacher) holds the
     * union of both presets. Replies 401 if no ctx, 403 if the capability set
     * lacks the permission.
     *
     * NOTE: this base decorator is capability-only. Resource-aware checks
     * (org-anchor / ownership via resolvers) are layered on top in the route
     * preHandler chain (Step 3 resolvers) — not here.
     */
    fastify.decorate("requireCapability", (permission: PermissionKey) => {
      const preHandler: AuthzPreHandler = async (request, reply) => {
        const ctx = request.ctx;
        if (!ctx) {
          return reply
            .code(401)
            .send(buildErrorResponse(request.id, "AUTH_REQUIRED"));
        }

        if (!ctx.capabilities.includes(permission)) {
          return reply
            .code(403)
            .send(buildErrorResponse(request.id, "PERMISSION_DENIED"));
        }
      };
      preHandler.authz = { kind: "flat", permission };
      return preHandler;
    });
  };

  return authPlugin;
}

/** Default plugin instance (production wiring: real assignment loader). */
const authPlugin = buildAuthPlugin();

export default fp(authPlugin);

/**
 * Default fastify-plugin-wrapped plugin factory (production wiring). Tests
 * that need to override the assignment loader (e.g. to inject a throwing
 * stub for E14) call this and get an fp-wrapped plugin so decorators land on
 * the root instance (matching the default export's behavior).
 */
export function buildAuthPluginFp(options: AuthPluginOptions = {}) {
  return fp(buildAuthPlugin(options));
}
