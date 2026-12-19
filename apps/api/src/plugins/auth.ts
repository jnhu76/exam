import type { FastifyPluginAsync, FastifyRequest, FastifyReply } from "fastify";
import fp from "fastify-plugin";
import { verifyJWT, deriveSessionId } from "@exam/auth/session";
import type {
  AccountRequestContext,
  ExamAttempt,
  Role,
  Permission,
} from "@exam/domain";
import {
  CANDIDATE_SESSION_CAPABILITIES,
  createCandidateActorId,
  type PermissionKey,
} from "@exam/authz";
import { createUserRepo } from "@exam/db/repository/userRepo";
import { createCandidateRepo } from "@exam/db/repository/candidateRepo";
import { createAttemptRepo } from "@exam/db/repository/attemptRepo";
import {
  createAdmissionSessionRepo,
  type AdmissionSessionRow,
} from "@exam/db/repository/admissionSessionRepo";
import { ADMISSION_SESSION_COOKIE } from "../lib/admissionSession.js";
import {
  resolveIntegrationIssuer,
  type IntegrationIssuerPrincipal,
} from "../lib/externalResult/integrationIssuerAuth.js";
import { createExternalResultQueryRepo } from "@exam/db/repository/externalResultQueryRepo";
import { hashToken } from "@exam/auth/tokens";
import { buildErrorResponse } from "../lib/errorResponse.js";
import type { ErrorCode } from "@exam/contracts";
import { getRuntimeConfig } from "../config/runtimeConfig.js";
import type { AuthzPreHandler } from "../types/fastify-auth.d.js";
import type { RuntimeRequestContext } from "../types/requestContext.js";
import type { CandidateActor } from "../types/candidateActor.js";
import { isAdmissionSessionEnded } from "../lib/examSessionPolicy.js";
import {
  loadAssignmentAuthority,
  type AssignmentAuthorityFailureReason,
} from "../authz/assignmentAuthority.js";
import { authDbFailureOrNull } from "./authDbFailure.js";

/**
 * Dependency-injection seam for the assignment authority loader. Production
 * wires the real {@link loadAssignmentAuthority}; tests inject a throwing
 * stub to prove the account boundary fails closed end-to-end (E14) without
 * falling back to `users.role`.
 */
export type LoadAssignmentAuthorityFn = typeof loadAssignmentAuthority;

/** Reasons that map to 401 (the actor is genuinely not authorized). */
const AUTHORITY_401_REASONS = new Set<AssignmentAuthorityFailureReason>([
  "no_active_assignments",
]);

type AuthFailure = {
  statusCode: 401 | 403 | 500 | 503;
  code: ErrorCode;
};

export type { AuthFailure };

type AccountResolution =
  | {
      ok: true;
      ctx: RuntimeRequestContext;
      token: string;
      authEpoch: number;
    }
  | { ok: false; failure: AuthFailure };

type AdmissionSessionResolution =
  | { ok: true; session: AdmissionSessionRow }
  | { ok: false; failure: AuthFailure };

/** Attempt statuses the continuity policy understands (domain union). */
type AttemptStatus = ExamAttempt["status"];

/**
 * Resolves the account authentication chain (ADR-030 D9.3): JWT signature and
 * expiry → active user row → current authEpoch → active assignment authority.
 *
 * Returns a failure descriptor instead of writing the reply so the three
 * boundaries (`authenticateAccount`, `authenticateCandidateRuntime`,
 * `resolveSessionPrincipal`) can apply their own optional/fallback rules
 * without duplicating the chain.
 */
async function resolveAccountContext(
  deps: {
    db: Parameters<typeof createUserRepo>[0];
    loadAuthority: LoadAssignmentAuthorityFn;
  },
  token: string,
  request: FastifyRequest,
): Promise<AccountResolution> {
  let payload: ReturnType<typeof verifyJWT>;
  try {
    payload = verifyJWT(token, getRuntimeConfig().authSecret.jwtSecret);
  } catch {
    return {
      ok: false,
      failure: { statusCode: 401, code: "AUTH_REQUIRED" },
    };
  }

  let user: Awaited<
    ReturnType<ReturnType<typeof createUserRepo>["findByOrganizationAndId"]>
  >;
  try {
    user = await createUserRepo(deps.db).findByOrganizationAndId(
      {
        organizationId: payload.organizationId,
        auditActorId: payload.actorId,
      },
      payload.actorId,
    );
  } catch (err) {
    // #1109: DB operational failures fail closed as 503 AUTHZ_UNAVAILABLE —
    // a dependency outage is neither a credentials failure (never 401) nor
    // an internal defect (never 500). Anything else reaching this catch is
    // an unexpected internal defect and keeps the 500 surface.
    const failure: AuthFailure = authDbFailureOrNull(err) ?? {
      statusCode: 500,
      code: "INTERNAL_ERROR",
    };
    request.log.error(
      {
        err,
        actorId: payload.actorId,
        requestId: request.id,
        failureCode: failure.code,
      },
      "Database error during authentication",
    );
    return { ok: false, failure };
  }

  if (!user?.isActive) {
    return {
      ok: false,
      failure: { statusCode: 401, code: "AUTH_REQUIRED" },
    };
  }

  // #325: durable revocation authority. The token's authEpoch claim must
  // equal the user's current credential generation; a mismatch means the
  // epoch advanced after issuance (logout / password change / reset) and
  // the token is revoked. Same generic failure surface as invalid or
  // expired tokens — no epoch values, no reason distinction.
  if (payload.authEpoch !== user.authEpoch) {
    return {
      ok: false,
      failure: { statusCode: 401, code: "AUTH_REQUIRED" },
    };
  }

  // The authoritative runtime authority is resolved from ACTIVE
  // user_role_assignments. users.role / JWT role are compatibility
  // projections only — never authority.
  const lookupCtx: AccountRequestContext = {
    actorId: user.id,
    organizationId: user.organizationId,
    role: user.role as Role,
    permissions: [] as Permission[],
    sessionId: "",
  };
  let authority: Awaited<ReturnType<LoadAssignmentAuthorityFn>>;
  try {
    authority = await deps.loadAuthority(deps.db, lookupCtx, user.id);
  } catch (err) {
    // The loader threw (unexpected failure). Treat identically to an
    // operational / integrity failure: 503, never masquerade as 401,
    // never fall back to users.role (E14 / ADR §3.9).
    request.log.error(
      {
        err,
        actorId: user.id,
        requestId: request.id,
        failureCode: "AUTHZ_UNAVAILABLE",
      },
      "authenticate: assignment authority loader threw — fail closed",
    );
    return {
      ok: false,
      failure: { statusCode: 503, code: "AUTHZ_UNAVAILABLE" },
    };
  }
  if (!authority.ok) {
    // 401: the actor is genuinely not authorized (no active assignment).
    // 503: an operational / integrity failure — never masquerade as auth
    // failure, never fall back to users.role (ADR §3.9).
    if (AUTHORITY_401_REASONS.has(authority.reason)) {
      request.log.warn(
        { actorId: user.id, reason: authority.reason },
        "authenticate: no active assignment authority — deny login",
      );
      return {
        ok: false,
        failure: { statusCode: 401, code: "AUTH_REQUIRED" },
      };
    }
    request.log.error(
      {
        actorId: user.id,
        reason: authority.reason,
        requestId: request.id,
        failureCode: "AUTHZ_UNAVAILABLE",
      },
      "authenticate: assignment authority resolution failed — fail closed",
    );
    return {
      ok: false,
      failure: { statusCode: 503, code: "AUTHZ_UNAVAILABLE" },
    };
  }

  const ctx: RuntimeRequestContext = {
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

  return { ok: true, ctx, token, authEpoch: payload.authEpoch };
}

/**
 * Resolves an admission-session cookie through the single
 * {@link isAdmissionSessionEnded} policy. Unknown, revoked, expired and
 * already-terminal sessions all yield the same 401; DB operational failures
 * fail closed as 503 AUTHZ_UNAVAILABLE (#1109) — never a 401 masquerade.
 */
async function resolveAdmissionSession(
  fastify: {
    db: Parameters<typeof createAdmissionSessionRepo>[0];
    now: () => Date;
  },
  sessionToken: string,
  request: FastifyRequest,
): Promise<AdmissionSessionResolution> {
  let session: AdmissionSessionRow | null;
  try {
    session = await createAdmissionSessionRepo(
      fastify.db,
    ).findByIdByTokenDigest(hashToken(sessionToken));
  } catch (err) {
    const failure: AuthFailure = authDbFailureOrNull(err) ?? {
      statusCode: 500,
      code: "INTERNAL_ERROR",
    };
    request.log.error(
      { err, requestId: request.id, failureCode: failure.code },
      "Database error during admission-session authentication",
    );
    return { ok: false, failure };
  }
  if (!session) {
    return {
      ok: false,
      failure: { statusCode: 401, code: "ADMISSION_SESSION_ENDED" },
    };
  }

  let boundAttempt: {
    status: AttemptStatus;
    deadlineAt: Date | null;
  } | null = null;
  if (session.boundAttemptId !== null) {
    try {
      const attempt = await createAttemptRepo(fastify.db).findById(
        {
          organizationId: session.organizationId,
          auditActorId: createCandidateActorId(session.candidateProfileId),
        },
        session.boundAttemptId,
      );
      boundAttempt = attempt
        ? {
            status: attempt.status as AttemptStatus,
            deadlineAt: attempt.deadlineAt,
          }
        : null;
    } catch (err) {
      const failure: AuthFailure = authDbFailureOrNull(err) ?? {
        statusCode: 500,
        code: "INTERNAL_ERROR",
      };
      request.log.error(
        { err, requestId: request.id, failureCode: failure.code },
        "Database error during admission-session continuity resolution",
      );
      return { ok: false, failure };
    }
  }

  // A bound id with no readable attempt row is an integrity failure: fail
  // closed rather than treating the session as unbound.
  if (session.boundAttemptId !== null && boundAttempt === null) {
    return {
      ok: false,
      failure: { statusCode: 401, code: "ADMISSION_SESSION_ENDED" },
    };
  }

  if (
    isAdmissionSessionEnded(
      {
        revokedAt: session.revokedAt,
        expiresAt: session.expiresAt,
        boundAttempt,
      },
      fastify.now(),
    )
  ) {
    return {
      ok: false,
      failure: { statusCode: 401, code: "ADMISSION_SESSION_ENDED" },
    };
  }

  return { ok: true, session };
}

/**
 * Classifies the admission-session cookie a request presents for the
 * single-browser / single-active-roster-session gate. Unknown, revoked,
 * expired and ended sessions count as absent (the same semantics as an
 * invalid auth-token); a database failure is reported separately so the
 * caller can fail closed.
 */
export async function admissionSessionCookieStatus(
  fastify: {
    db: Parameters<typeof createAdmissionSessionRepo>[0];
    now: () => Date;
  },
  request: FastifyRequest,
): Promise<"absent" | "valid" | "unavailable"> {
  const token = request.cookies?.[ADMISSION_SESSION_COOKIE];
  if (typeof token !== "string" || token.length === 0) return "absent";
  const resolved = await resolveAdmissionSession(fastify, token, request);
  if (resolved.ok) return "valid";
  // 401 = genuinely ended/unknown session (absent); anything else — DB
  // operational outage (503) or an internal defect (500) — is reported so
  // the caller fails closed (#1109 unified classification).
  return resolved.failure.statusCode === 401 ? "absent" : "unavailable";
}

/**
 * Builds the roster adapter's converged principal (ADR-030 D9.2). The
 * `onAttemptCreated` closure is mandatory and binds only the session's own
 * `bound_attempt_id`; it can never be overridden by a route.
 */
function buildAdmissionCandidateActor(
  fastify: { now: () => Date },
  session: AdmissionSessionRow,
): CandidateActor {
  const authenticatedAt = fastify.now();
  const tenant = {
    organizationId: session.organizationId,
    auditActorId: createCandidateActorId(session.candidateProfileId),
  };
  return {
    organizationId: session.organizationId,
    candidateId: session.candidateProfileId,
    examScope: { kind: "single", examId: session.examId },
    eligibilityMode: "session_scoped",
    sessionRef: { kind: "admission_session", id: session.id },
    auditActorId: createCandidateActorId(session.candidateProfileId),
    capabilities: CANDIDATE_SESSION_CAPABILITIES,
    onAttemptCreated: async (tx, attemptId) => {
      await createAdmissionSessionRepo(tx).bindAttemptIfAbsent(
        tenant,
        session.id,
        attemptId,
        authenticatedAt,
      );
    },
  };
}

/**
 * Account-session probe for the UNAUTHENTICATED admission entries (ADR-030
 * D3 dual-principal exclusion). Runs the FULL account chain; a valid account
 * session means the browser is already logged in, so redeem/recovery-claim
 * must fail closed instead of silently stacking two principals.
 *
 * Invalid/expired tokens are treated as absent (they must not block roster
 * entry). Operational failures are reported separately so the caller can
 * fail closed.
 */
export async function accountSessionTokenStatus(
  deps: {
    db: Parameters<typeof createUserRepo>[0];
    loadAuthority?: LoadAssignmentAuthorityFn;
  },
  token: string,
  request: FastifyRequest,
): Promise<"valid" | "invalid" | "unavailable"> {
  const resolved = await resolveAccountContext(
    {
      db: deps.db,
      loadAuthority: deps.loadAuthority ?? loadAssignmentAuthority,
    },
    token,
    request,
  );
  if (resolved.ok) return "valid";
  return resolved.failure.statusCode === 401 ? "invalid" : "unavailable";
}

function sendFailure(
  request: FastifyRequest,
  reply: FastifyReply,
  failure: AuthFailure,
): FastifyReply {
  return reply
    .code(failure.statusCode)
    .send(buildErrorResponse(request.id, failure.code));
}

/**
 * Fastify plugin that registers the FOUR authentication boundaries ADR-030
 * D9.3 and ADR-031 D8.6 require, plus the authorization decorators:
 *
 *   - `authenticateAccount` — account-only routes. Never parses
 *     `admission-session`; a roster principal is unauthenticated here.
 *   - `authenticateCandidateRuntime` — candidate exam routes. Accepts an
 *     account with a candidate profile or a roster admission session and
 *     produces the single {@link CandidateActor}.
 *   - `resolveSessionPrincipal` — `/auth/me` and `/auth/logout` only. Resolves
 *     both cookie families into a discriminated session principal without
 *     constructing `CandidateActor` (admins/teachers have no candidate
 *     profile but still need `/auth/me`).
 *   - `authenticateIntegrationIssuer` — the external Pull surface only
 *     (ADR-031 D8.6 :1706-1725, #645 C5.9). Authenticates the ISSUER by its
 *     Bearer API key digest; reads no cookie of either family and produces
 *     no CandidateActor or account context.
 *
 * The legacy umbrella `fastify.authenticateAccount` is deliberately not provided.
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
    const authenticateAccount = async (
      request: FastifyRequest,
      reply: FastifyReply,
    ) => {
      const token = request.cookies["auth-token"];
      if (!token) {
        const presentedAdmission =
          typeof request.cookies["admission-session"] === "string";
        return reply
          .code(401)
          .send(
            buildErrorResponse(
              request.id,
              presentedAdmission ? "ADMISSION_SESSION_ENDED" : "AUTH_REQUIRED",
            ),
          );
      }
      const resolved = await resolveAccountContext(
        { db: fastify.db, loadAuthority },
        token,
        request,
      );
      if (!resolved.ok) {
        return sendFailure(request, reply, resolved.failure);
      }
      request.ctx = resolved.ctx;
      request.log = request.log.child({
        actorId: resolved.ctx.actorId,
        actorRole: resolved.ctx.role,
        organizationId: resolved.ctx.organizationId,
      });
    };

    const authenticateCandidateRuntime = async (
      request: FastifyRequest,
      reply: FastifyReply,
    ) => {
      const accountToken = request.cookies["auth-token"];
      const admissionToken = request.cookies["admission-session"];

      if (accountToken) {
        const resolved = await resolveAccountContext(
          { db: fastify.db, loadAuthority },
          accountToken,
          request,
        );
        if (!resolved.ok) {
          return sendFailure(request, reply, resolved.failure);
        }
        let profile: Awaited<
          ReturnType<ReturnType<typeof createCandidateRepo>["findByUserId"]>
        >;
        try {
          profile = await createCandidateRepo(fastify.db).findByUserId(
            {
              organizationId: resolved.ctx.organizationId,
              auditActorId: resolved.ctx.actorId,
            },
            resolved.ctx.actorId,
          );
        } catch (err) {
          const failure: AuthFailure = authDbFailureOrNull(err) ?? {
            statusCode: 500,
            code: "INTERNAL_ERROR",
          };
          request.log.error(
            { err, requestId: request.id, failureCode: failure.code },
            "Database error during candidate profile resolution",
          );
          return sendFailure(request, reply, failure);
        }
        // Authenticated account WITHOUT a candidate profile (Admin, Teacher,
        // Proctor, Grader, Maintainer): the candidate runtime is not theirs.
        if (!profile) {
          return sendFailure(request, reply, {
            statusCode: 403,
            code: "PERMISSION_DENIED",
          });
        }
        const actor: CandidateActor = {
          organizationId: resolved.ctx.organizationId,
          candidateId: profile.id,
          examScope: { kind: "all" },
          eligibilityMode: "enrollment",
          sessionRef: {
            kind: "account_session",
            id: resolved.ctx.sessionId,
          },
          auditActorId: resolved.ctx.actorId,
          capabilities: resolved.ctx.capabilities,
        };
        request.ctx = resolved.ctx;
        request.candidateActor = actor;
        request.log = request.log.child({
          actorId: resolved.ctx.actorId,
          actorRole: resolved.ctx.role,
          organizationId: resolved.ctx.organizationId,
        });
        return;
      }

      if (!admissionToken) {
        return reply
          .code(401)
          .send(buildErrorResponse(request.id, "AUTH_REQUIRED"));
      }

      const resolved = await resolveAdmissionSession(
        { db: fastify.db, now: fastify.now },
        admissionToken,
        request,
      );
      if (!resolved.ok) {
        return sendFailure(request, reply, resolved.failure);
      }
      const actor = buildAdmissionCandidateActor(fastify, resolved.session);
      request.candidateActor = actor;
      request.log = request.log.child({
        principal: "candidate_session",
        candidateId: actor.candidateId,
        organizationId: actor.organizationId,
      });
    };

    const resolveSessionPrincipal = (options?: { optional?: boolean }) => {
      const optional = options?.optional === true;
      return async (request: FastifyRequest, reply: FastifyReply) => {
        const accountToken = request.cookies["auth-token"];
        const admissionToken = request.cookies["admission-session"];

        let account: NonNullable<
          FastifyRequest["sessionPrincipals"]
        >["account"] = null;
        let admission: NonNullable<
          FastifyRequest["sessionPrincipals"]
        >["admission"] = null;

        // #1109: a PRESENTED principal that fails to RESOLVE (any non-401
        // outcome — an operational 503 or an internal 500) fails the
        // request IMMEDIATELY, before the other principal is looked up.
        // Account precedence must not turn an unresolvable principal into
        // a silent skip (logout would then clear the admission cookie
        // without the durable revocation the #1079 revoke-first contract
        // requires), and resolving the second principal against the same
        // dead DB would double the outage-mode latency and open a window
        // where a later failure overwrites the first. A 401 outcome stays
        // skippable: an unknown/expired principal is genuinely absent,
        // not unresolved.
        if (accountToken) {
          const resolved = await resolveAccountContext(
            { db: fastify.db, loadAuthority },
            accountToken,
            request,
          );
          if (resolved.ok) {
            account = {
              kind: "account",
              ctx: resolved.ctx,
              token: resolved.token,
              authEpoch: resolved.authEpoch,
            };
          } else if (resolved.failure.statusCode !== 401) {
            return sendFailure(request, reply, resolved.failure);
          }
        }

        if (admissionToken) {
          const resolved = await resolveAdmissionSession(
            { db: fastify.db, now: fastify.now },
            admissionToken,
            request,
          );
          if (resolved.ok) {
            admission = {
              kind: "admission_session",
              session: resolved.session,
            };
          } else if (resolved.failure.statusCode !== 401) {
            return sendFailure(request, reply, resolved.failure);
          }
        }

        request.sessionPrincipals = {
          account,
          admission,
          presentedAccountToken: typeof accountToken === "string",
          presentedAdmissionSession: typeof admissionToken === "string",
        };

        const effective = account ?? admission;
        if (effective) {
          request.log = request.log.child(
            effective.kind === "account"
              ? {
                  actorId: effective.ctx.actorId,
                  actorRole: effective.ctx.role,
                  organizationId: effective.ctx.organizationId,
                }
              : {
                  principal: "candidate_session",
                  candidateId: effective.session.candidateProfileId,
                  organizationId: effective.session.organizationId,
                },
          );
          return;
        }
        // #1109: "optional" means ABSENT principals are fine (anonymous
        // logout stays a 204). A principal that failed to RESOLVE never gets
        // here — it failed closed above, in both modes.
        if (optional) return;
        // Zero-oracle split: no auth-token + an admission-session cookie
        // presented → ADMISSION_SESSION_ENDED; otherwise AUTH_REQUIRED.
        return reply
          .code(401)
          .send(
            buildErrorResponse(
              request.id,
              !accountToken && admissionToken
                ? "ADMISSION_SESSION_ENDED"
                : "AUTH_REQUIRED",
            ),
          );
      };
    };

    // ADR-031 D8.6 :1706-1725 / D13 :2062-2066 (#645 C5.9): the fourth
    // authentication boundary — the external Pull surface. Every failure
    // (absent/malformed header, unknown key, disabled issuer, key mismatch,
    // digest multi-hit) answers the SAME opaque 401 INTEGRATION_UNAUTHORIZED
    // (D8.6 :1754-1756); no distinction, no CandidateActor, no cookie read.
    const authenticateIntegrationIssuer = async (
      request: FastifyRequest,
      reply: FastifyReply,
    ) => {
      const resolved = await resolveIntegrationIssuer({
        authorization: request.headers.authorization,
        queryRepo: createExternalResultQueryRepo(fastify.db),
      });
      if (!resolved.ok) {
        return reply
          .code(401)
          .send(buildErrorResponse(request.id, "INTEGRATION_UNAUTHORIZED"));
      }
      request.integrationIssuer = resolved.principal;
      request.log = request.log.child({
        actorId: resolved.principal.tenant.auditActorId,
        organizationId: resolved.principal.organizationId,
      });
    };

    Object.assign(authenticateAccount, { _isAuthenticate: true });
    fastify.decorate("authenticateAccount", authenticateAccount);

    Object.assign(authenticateCandidateRuntime, {
      _isAuthenticate: true,
    });
    fastify.decorate(
      "authenticateCandidateRuntime",
      authenticateCandidateRuntime,
    );

    Object.assign(authenticateIntegrationIssuer, { _isAuthenticate: true });
    fastify.decorate(
      "authenticateIntegrationIssuer",
      authenticateIntegrationIssuer,
    );

    fastify.decorate("resolveSessionPrincipal", resolveSessionPrincipal);

    /**
     * Returns a pre-handler that checks whether the authenticated actor's role
     * is one of the allowed roles. Replies 401 if no context is present, or
     * 403 if the role is not in the allowed list.
     *
     * Tagged with `_isRequireRole: true` so conformance tests can distinguish a
     * legacy role gate from a capability gate by reference identity / marker.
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
    // zero-requireRole regression lock's negative control.
    // The authoritative capability gate is `requireCapability` below.

    /**
     * Returns a pre-handler that checks the authenticated actor's EFFECTIVE
     * capability set for a Phase 3 {@link PermissionKey} (union-of-assignments
     * runtime authority). This is the capability gate replacing `requireRole`
     * on sensitive routes.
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

/**
 * Fastify surface of the integration issuer boundary (ADR-031 D8.6, #645
 * C5.9). Declared here — beside the boundary it describes — because the
 * principal is Pull-specific: no account context, no CandidateActor, and
 * the repository tenant context is projected by the resolution itself.
 */
declare module "fastify" {
  interface FastifyRequest {
    /**
     * The authenticated external issuer (D8.6 :1715-1725). Set ONLY by
     * `authenticateIntegrationIssuer`; Pull handlers read the issuer identity
     * and the repository tenant context from here.
     */
    integrationIssuer?: IntegrationIssuerPrincipal;
  }

  interface FastifyInstance {
    /**
     * Integration issuer authentication boundary (ADR-031 D8.6): Bearer API
     * key digest lookup on external_issuers. Zero and multiple digest hits,
     * disabled issuers and malformed headers all fail with the same-shape
     * 401 INTEGRATION_UNAUTHORIZED. Mounted only on the Pull surface.
     */
    authenticateIntegrationIssuer: (
      request: FastifyRequest,
      reply: FastifyReply,
    ) => Promise<void>;
  }
}
