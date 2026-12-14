import {
  FastifyPluginAsync,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import {
  ErrorResponseSchema,
  FederatedLaunchRequestSchema,
  FederatedLaunchResponseSchema,
} from "@exam/contracts";
import {
  AuditAction,
  createCandidateActorId,
  createIssuerActorId,
} from "@exam/authz";
import { generateToken, hashToken } from "@exam/auth/tokens";
import {
  executeInTransaction,
  type Database,
  type TransactionDatabase,
} from "@exam/db/types";
import { createExamRepo } from "@exam/db/repository/examRepo";
import { createAdmissionSessionRepo } from "@exam/db/repository/admissionSessionRepo";
import type { AdmissionSessionRow } from "@exam/db/repository/admissionSessionRepo";
import { createCandidateRepo } from "@exam/db/repository/candidateRepo";
import { createEnrollmentRepo } from "@exam/db/repository/enrollmentRepo";
import { createAttemptRepo } from "@exam/db/repository/attemptRepo";
import { createExternalIssuerRepo } from "@exam/db/repository/externalIssuerRepo";
import { createExternalExamBindingRepo } from "@exam/db/repository/externalExamBindingRepo";
import { createExternalIdentityBindingRepo } from "@exam/db/repository/externalIdentityBindingRepo";
import {
  createLaunchGrantRepo,
  LaunchGrantReplayConflict,
} from "@exam/db/repository/launchGrantRepo";
import {
  planFederatedAdmission,
  type FederatedAdmissionPlan,
} from "@exam/domain";
import type { Exam, ExamAttempt } from "@exam/domain";
import { getRuntimeConfig } from "../config/runtimeConfig.js";
import {
  ADMISSION_SESSION_COOKIE,
  admissionSessionCookieOptions,
} from "../lib/admissionSession.js";
import {
  admissionSessionExpiry,
  isAdmissionSessionEnded,
} from "../lib/examSessionPolicy.js";
import { accountSessionTokenStatus } from "../plugins/auth.js";
import { buildErrorResponse } from "../lib/errorResponse.js";
import { recordAtomicHttpAudit } from "../audit/auditWriter.js";
import {
  LaunchGrantRejection,
  verifyLaunchGrant,
  type LaunchGrantVerification,
} from "../lib/federation/launchGrantVerifier.js";

/**
 * Federated launch — the Mode D public admission entry (ADR-031 D4/D6/D7,
 * #645): POST /federation/launch, body `{ grant }`.
 *
 * PROTOCOL (frozen by the ADR):
 *  - The auth-token gate runs BEFORE verification (D7 :1297-1298): a valid
 *    account session is 409 ACCOUNT_SESSION_ACTIVE and the grant is never
 *    read. The admission-session gate runs inside the transaction, after
 *    identity resolution, because it must know which candidate the cookie
 *    belongs to (D7 :1299-1300).
 *  - Verification (D4.2 steps 1–10) happens once, in the single funnel
 *    (launchGrantVerifier.ts); the transaction re-verifies the
 *    exam/issuer/binding facts under their row locks (D7 steps 1–3, unified
 *    lock order 考试行 → 签发方 → 考试绑定 → 身份绑定 → 考生档案 → 会话,
 *    :1340-1355).
 *  - The grant row is inserted at transaction step 4 (D7 :1314-1316, the
 *    numbered list rules over the prose's "step 3" typo): UNIQUE
 *    (issuer_id, jti) is the sole replay arbiter, and the named replay
 *    conflict precedes any Cookie judgment so a replay never becomes a 409
 *    oracle (D7 :1300-1303).
 *  - The transaction runs with EXPLICIT READ COMMITTED (the D2.7
 *    claim/approve and roster-enable precedent): the loser of a concurrent
 *    launch must SEE the winner's committed binding/session after its lock
 *    wait to converge (D6 "原样使用") or supersede (D7 :1425-1426) — a
 *    REPEATABLE READ snapshot would hide those INSERTs forever.
 *  - EVERY refusal — verification steps, replay, a D6 rejection, the
 *    in-progress-attempt gate, a lost concurrent race — is the SAME opaque
 *    401 LAUNCH_GRANT_INVALID. The discriminable failures are the two
 *    Cookie conflicts (409) and a gate dependency outage (503
 *    AUTHZ_UNAVAILABLE, SI5 :438-440, both gates) — none of them consumes
 *    the grant (the whole-transaction rollback removes the inserted grant
 *    row).
 *  - Failure logs carry ONLY the coarse category + parsed issuerKey +
 *    requestId (D4.2 :1033-1034): no token, no fragment, no digest.
 *  - The session TTL comes from the exam window (admissionSessionExpiry),
 *    never from the grant's exp (SI3); the token is delivered only by the
 *    HttpOnly admission-session cookie (D7 :1265-1268).
 */

/** Internal marker for in-transaction refusals (never crosses the wire). */
class LaunchRedemptionRefused extends Error {
  constructor(readonly category: string) {
    super(`federated launch refused: ${category}`);
    this.name = "LaunchRedemptionRefused";
  }
}

/** Internal marker for the discriminable Cookie conflicts (409s). */
class LaunchCookieConflict extends Error {
  constructor(readonly code: "ADMISSION_SESSION_ACTIVE") {
    super("federated launch cookie conflict");
    this.name = "LaunchCookieConflict";
  }
}

/**
 * Internal marker for SI5's fail-closed operational failure (D1 SI5
 * :438-440): a gate could not confirm whether a Cookie was valid, which is
 * NOT a grant rejection — it surfaces as the discriminable 503
 * AUTHZ_UNAVAILABLE with the whole transaction rolled back (no consumption).
 */
class LaunchGateUnavailable extends Error {
  constructor() {
    super("federated launch gate dependency unavailable");
    this.name = "LaunchGateUnavailable";
  }
}

const LAUNCH_RATE_LIMIT = {
  rateLimit: { max: 30, timeWindow: 60 * 1_000 },
} as const;

/**
 * The admission-session gate's cookie read (D7 :1406-1413). Invalid,
 * revoked or naturally-ended cookies count as ABSENT (SI5) — they never
 * block a fresh entry. A read failure returns { ok: false }: the caller
 * fails closed as 503 AUTHZ_UNAVAILABLE (SI5 :438-440), never a grant
 * rejection. The row's static identity (candidate, exam) is what
 * the gate compares; the lifecycle judgment mirrors the authentication
 * boundary's ExamSessionPolicy use.
 */
async function resolveCookieSession(
  db: Database,
  request: FastifyRequest,
  now: Date,
): Promise<{ ok: true; session: AdmissionSessionRow | null } | { ok: false }> {
  const token = request.cookies?.[ADMISSION_SESSION_COOKIE];
  if (typeof token !== "string" || token.length === 0) {
    return { ok: true, session: null };
  }
  let session: AdmissionSessionRow | null;
  try {
    session = await createAdmissionSessionRepo(db).findByIdByTokenDigest(
      hashToken(token),
    );
  } catch (err) {
    request.log.error(
      { err, requestId: request.id },
      "Database error while resolving the admission-session cookie for launch",
    );
    return { ok: false };
  }
  if (!session || session.revokedAt !== null) {
    return { ok: true, session: null };
  }
  let boundAttempt: {
    status: ExamAttempt["status"];
    deadlineAt?: Date | null;
  } | null = null;
  if (session.boundAttemptId !== null) {
    const attempt = await createAttemptRepo(db).findById(
      {
        organizationId: session.organizationId,
        auditActorId: "anonymous:federated-launch",
      },
      session.boundAttemptId,
    );
    boundAttempt = attempt
      ? {
          status: attempt.status as ExamAttempt["status"],
          deadlineAt: attempt.deadlineAt,
        }
      : null;
  }
  if (
    isAdmissionSessionEnded(
      {
        revokedAt: session.revokedAt,
        expiresAt: session.expiresAt,
        boundAttempt,
      },
      now,
    )
  ) {
    return { ok: true, session: null };
  }
  return { ok: true, session };
}

/** Same-shape 401 with the structured warn (D4.2 :1026-1034). */
function rejectLaunch(
  request: FastifyRequest,
  reply: FastifyReply,
  category: string,
  issuerKey: string | null,
) {
  request.log.warn(
    {
      event: "federated_launch_rejected",
      category,
      issuerKey: issuerKey ?? null,
      requestId: request.id,
    },
    "federated launch rejected",
  );
  return reply
    .code(401)
    .send(buildErrorResponse(request.id, "LAUNCH_GRANT_INVALID"));
}

const federationRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.post(
    "/federation/launch",
    {
      config: LAUNCH_RATE_LIMIT,
      schema: {
        body: FederatedLaunchRequestSchema,
        response: {
          200: FederatedLaunchResponseSchema,
          400: ErrorResponseSchema,
          401: ErrorResponseSchema,
          409: ErrorResponseSchema,
          503: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const parsed = FederatedLaunchRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: "VALIDATION_ERROR",
            message: "请求参数无效",
            requestId: request.id,
          },
        });
      }

      // Cookie gate 1 (auth-token) — BEFORE any verification work (D7
      // :1297-1298), same order as the credential redemption.
      const accountToken = request.cookies["auth-token"];
      if (typeof accountToken === "string" && accountToken.length > 0) {
        const accountStatus = await accountSessionTokenStatus(
          { db: fastify.db },
          accountToken,
          request,
        );
        if (accountStatus === "unavailable") {
          return reply
            .code(503)
            .send(buildErrorResponse(request.id, "AUTHZ_UNAVAILABLE"));
        }
        if (accountStatus === "valid") {
          return reply
            .code(409)
            .send(buildErrorResponse(request.id, "ACCOUNT_SESSION_ACTIVE"));
        }
      }

      const now = fastify.now();
      const audience = getRuntimeConfig().federation.audience;

      // D4.2 steps 1–10 in the single funnel. The org anchor comes from the
      // issuer row — never from client input.
      let verified: LaunchGrantVerification;
      try {
        verified = await verifyLaunchGrant(
          { db: fastify.db, audience },
          { grant: parsed.data.grant, now },
        );
      } catch (err) {
        if (err instanceof LaunchGrantRejection) {
          return rejectLaunch(request, reply, err.category, err.issuerKey);
        }
        throw err;
      }
      const { issuer, examBinding, claims } = verified;

      const anchorCtx = {
        organizationId: issuer.organizationId,
        auditActorId: "anonymous:federated-launch",
      } as const;

      interface LaunchOutcome {
        sessionToken: string | null;
        examId: string;
      }

      let outcome: LaunchOutcome;
      try {
        outcome = await executeInTransaction(
          fastify.db,
          async (tx: TransactionDatabase): Promise<LaunchOutcome> => {
            // D7 step 1 — the exam row is THE serialization point against
            // cancel/clearance/other launches; the pre-read facts are
            // re-judged under the lock.
            const lockedExam = (await createExamRepo(tx).findByIdForUpdate(
              anchorCtx,
              examBinding.examId,
            )) as Exam | null;
            if (
              !lockedExam ||
              (lockedExam.status !== "published" &&
                lockedExam.status !== "open") ||
              lockedExam.controlFlags.requireRosterAdmission
            ) {
              // D7 step 1 / D4.2 :1019-1021: only a live exam admits; the
              // lock makes the cancel/clearance/close writers serialize here.
              throw new LaunchRedemptionRefused("exam_state");
            }
            // D7 step 2 — issuer re-read: a disable that committed first
            // means this launch must not mint a session.
            const lockedIssuer = await createExternalIssuerRepo(
              tx,
            ).findByIdForUpdate(anchorCtx, issuer.id);
            if (!lockedIssuer || lockedIssuer.status !== "enabled") {
              throw new LaunchRedemptionRefused("issuer");
            }
            // D7 step 3 — exam binding re-read: still active and still
            // mapping exam_key to THIS exam.
            const lockedBinding = await createExternalExamBindingRepo(
              tx,
            ).findByIdForUpdate(anchorCtx, examBinding.id);
            if (
              !lockedBinding ||
              lockedBinding.status !== "active" ||
              lockedBinding.examId !== lockedExam.id
            ) {
              throw new LaunchRedemptionRefused("binding");
            }

            // D7 step 4 — the grant row is the replay arbiter. A replay
            // (sequential or concurrent) throws the named conflict and the
            // whole transaction rolls back with no session side effect.
            const grant = await createLaunchGrantRepo(tx).insert(anchorCtx, {
              issuerId: issuer.id,
              jti: claims.jti,
              externalSubject: claims.sub,
              externalExamKey: claims.exam_key,
              examId: lockedExam.id,
              iat: new Date(claims.iat * 1000),
              expiresAt: new Date(claims.exp * 1000),
              consumedAt: now,
            });

            // D7 step 5 — identity resolution under the E0/JIT rules (the
            // D6 conflict table's authority is the @exam/domain planner).
            const bindingRepo = createExternalIdentityBindingRepo(tx);
            const decide = async (
              identity: Awaited<
                ReturnType<typeof bindingRepo.resolveForLaunch>
              >,
            ): Promise<FederatedAdmissionPlan> => {
              const enrollment = identity.active
                ? await createEnrollmentRepo(tx).findByExamAndCandidate(
                    anchorCtx,
                    lockedExam.id,
                    identity.active.candidateProfileId,
                  )
                : null;
              return planFederatedAdmission({
                activeIdentityBindingExists: identity.active !== null,
                revokedIdentityBindingExists: identity.revokedExists,
                enrollmentExists: enrollment !== null,
                jitDualAuthorized:
                  lockedIssuer.allowJit && lockedBinding.allowJitEnrollment,
              });
            };

            let identity = await bindingRepo.resolveForLaunch(
              anchorCtx,
              issuer.id,
              claims.sub,
            );
            let plan = await decide(identity);
            let candidateProfileId: string;
            let jitBindingId: string;
            const created = {
              profile: false,
              binding: false,
              enrollment: false,
            };

            if (plan.verdict === "provisionFederatedCandidate") {
              // D6 JIT arm: the speculative profile + binding(origin='jit')
              // pair is provisioned through the repository's savepoint
              // composite — the JIT-race loser, whose binding insert hits
              // the winner's committed partial unique, gets `null` back
              // with ONLY its speculative rows rolled back, and converges
              // on the winner's candidate by re-reading under READ
              // COMMITTED (no 23505 ever reaches the wire, D6 :1216).
              const provisioned = await createExternalIdentityBindingRepo(
                tx,
              ).provisionForLaunch(anchorCtx, {
                issuerId: issuer.id,
                externalSubject: claims.sub,
                now,
              });
              if (provisioned) {
                candidateProfileId = provisioned.profileId;
                jitBindingId = provisioned.bindingId;
                created.profile = true;
                created.binding = true;
                created.enrollment = true;
              } else {
                identity = await bindingRepo.resolveForLaunch(
                  anchorCtx,
                  issuer.id,
                  claims.sub,
                );
                plan = await decide(identity);
                if (plan.verdict === "ensureEnrollmentOnly") {
                  // The loser converged on the winner's candidate and still
                  // owes the enrollment: record it as THIS transaction's JIT
                  // creation so the audit row states the truth.
                  created.enrollment = true;
                }
                if (plan.verdict === "reject" || identity.active === null) {
                  throw new LaunchRedemptionRefused("identity");
                }
                candidateProfileId = identity.active.candidateProfileId;
                jitBindingId = identity.active.id;
              }
            } else if (plan.verdict === "reject") {
              // 无绑定且 JIT 未双授权 / 仅 revoked 绑定：身份 ≠ 资格。
              throw new LaunchRedemptionRefused("identity");
            } else {
              // E0 with an existing binding: the binding row and the
              // profile row are taken under lock in the unified order
              // (身份绑定 → 考生档案) — this serializes concurrent launches
              // for the same candidate.
              if (identity.active === null) {
                throw new LaunchRedemptionRefused("identity");
              }
              const lockedIdentity = await bindingRepo.findByIdForUpdate(
                anchorCtx,
                identity.active.id,
              );
              if (!lockedIdentity || lockedIdentity.status !== "active") {
                throw new LaunchRedemptionRefused("identity");
              }
              await createCandidateRepo(tx).findByIdForUpdate(
                anchorCtx,
                lockedIdentity.candidateProfileId,
              );
              candidateProfileId = lockedIdentity.candidateProfileId;
              jitBindingId = lockedIdentity.id;
              if (plan.verdict === "ensureEnrollmentOnly") {
                created.enrollment = true;
              }
            }

            // The admission-session gate (D7 :1406-1413) — the cookie's
            // static identity is compared against the RESOLVED candidate.
            const cookie = await resolveCookieSession(tx, request, now);
            if (!cookie.ok) {
              // SI5 :438-440: the gate cannot confirm the Cookie's validity
              // — fail closed 503 AUTHZ_UNAVAILABLE (an operational failure,
              // not a grant rejection); the rollback removes the inserted
              // grant row, so nothing is consumed.
              throw new LaunchGateUnavailable();
            }
            let sessionToken: string | null = null;
            let supersededSessionId: string | null = null;
            let sessionId: string;
            if (cookie.session !== null) {
              if (
                cookie.session.candidateProfileId !== candidateProfileId ||
                cookie.session.examId !== lockedExam.id
              ) {
                // Gate row 4: another (candidate, exam) — the discriminable
                // 409; the grant is NOT consumed (rollback removes the row).
                throw new LaunchCookieConflict("ADMISSION_SESSION_ACTIVE");
              }
              // Gate row 3: idempotent reuse — consume the grant, audit the
              // delivered session, mint nothing, revoke nothing.
              sessionId = cookie.session.id;
            } else {
              // Gate row 2: no cookie + an in-progress/disrupted attempt is
              // NEVER silently superseded — same-shape 401, and the rollback
              // removes the inserted grant row (D7 :1410-1411).
              const attempts = await createAttemptRepo(
                tx,
              ).findByExamAndCandidate(
                anchorCtx,
                lockedExam.id,
                candidateProfileId,
              );
              const inFlight = attempts.some(
                (attempt) =>
                  attempt.status === "in_progress" ||
                  attempt.status === "disrupted",
              );
              if (inFlight) {
                throw new LaunchRedemptionRefused("attempt_in_flight");
              }
              // Gate row 1: the latest valid launch supersedes every
              // unrevoked session of this (candidate, exam) — the revocation
              // precedes the insert so the federated single-active partial
              // unique never fires (D7 :1425-1429).
              const superseded = await createAdmissionSessionRepo(
                tx,
              ).revokeActiveForCandidateExam(
                anchorCtx,
                lockedExam.id,
                candidateProfileId,
                now,
              );
              supersededSessionId =
                superseded.length > 0
                  ? superseded[superseded.length - 1]!.id
                  : null;
              const rawSessionToken = generateToken();
              const session = await createAdmissionSessionRepo(tx).create(
                anchorCtx,
                {
                  examId: lockedExam.id,
                  rosterEntryId: null,
                  candidateProfileId,
                  tokenDigest: hashToken(rawSessionToken),
                  issuedAt: now,
                  expiresAt: admissionSessionExpiry(lockedExam, now),
                  createdByCredentialId: null,
                  launchGrantId: grant.id,
                  boundAttemptId: null,
                },
              );
              sessionId = session.id;
              sessionToken = rawSessionToken;
            }

            // D7 step 7 — the grant row's single in-transaction update pins
            // the redeemed candidate (evidence integrity).
            await createLaunchGrantRepo(tx).pinCandidateProfile(anchorCtx, {
              grantId: grant.id,
              candidateProfileId,
              now,
            });

            // D7 step 8 — enrollment: E0 reuse writes nothing; the JIT arms
            // walk the ONE ensureAssigned write path (D6 :1206/:1216).
            if (
              plan.verdict === "provisionFederatedCandidate" ||
              plan.verdict === "ensureEnrollmentOnly"
            ) {
              await createEnrollmentRepo(tx).ensureAssigned(anchorCtx, {
                examId: lockedExam.id,
                candidateId: candidateProfileId,
                now,
              });
            }

            // D7 step 10 — same-transaction audits. The redemption row is
            // the candidate's self-action naming the delivered session; the
            // JIT row (when JIT created something) is the issuer's synthetic
            // action. An audit failure rolls the whole launch back.
            await recordAtomicHttpAudit(
              tx,
              request,
              {
                organizationId: issuer.organizationId,
                auditActorId: createCandidateActorId(candidateProfileId),
              },
              {
                action: AuditAction.IntegrationLaunchRedeem,
                targetType: "launch_grant",
                targetId: grant.id,
                metadata: {
                  issuerId: issuer.id,
                  examId: lockedExam.id,
                  sessionId,
                  supersededSessionId,
                },
              },
            );
            if (
              plan.verdict === "provisionFederatedCandidate" ||
              plan.verdict === "ensureEnrollmentOnly"
            ) {
              await recordAtomicHttpAudit(
                tx,
                request,
                {
                  organizationId: issuer.organizationId,
                  auditActorId: createIssuerActorId(issuer.id),
                },
                {
                  action: AuditAction.IntegrationJitProvision,
                  targetType: "candidate_profile",
                  targetId: candidateProfileId,
                  metadata: {
                    issuerId: issuer.id,
                    launchGrantId: grant.id,
                    bindingId: jitBindingId,
                    examId: lockedExam.id,
                    createdProfile: created.profile,
                    createdBinding: created.binding,
                    createdEnrollment: created.enrollment,
                  },
                },
              );
            }

            return { sessionToken, examId: lockedExam.id };
          },
          { isolationLevel: "read committed" },
        );
      } catch (err) {
        if (err instanceof LaunchGrantReplayConflict) {
          return rejectLaunch(request, reply, "replay", issuer.issuerKey);
        }
        if (err instanceof LaunchRedemptionRefused) {
          return rejectLaunch(request, reply, err.category, issuer.issuerKey);
        }
        if (err instanceof LaunchGateUnavailable) {
          return reply
            .code(503)
            .send(buildErrorResponse(request.id, "AUTHZ_UNAVAILABLE"));
        }
        if (err instanceof LaunchCookieConflict) {
          return reply.code(409).send(buildErrorResponse(request.id, err.code));
        }
        throw err;
      }

      // COOKIE-ONLY delivery on the mint path; the reuse path keeps the
      // browser's existing cookie untouched.
      if (outcome.sessionToken !== null) {
        reply.setCookie(
          ADMISSION_SESSION_COOKIE,
          outcome.sessionToken,
          admissionSessionCookieOptions(),
        );
      }
      return reply
        .code(200)
        .send({ launched: true as const, examId: outcome.examId });
    },
  );
};

export default federationRoutes;
