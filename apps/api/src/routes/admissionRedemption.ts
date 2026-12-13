import { FastifyPluginAsync } from "fastify";
import {
  ErrorResponseSchema,
  RedeemAdmissionCredentialRequestSchema,
  RedeemAdmissionCredentialResponseSchema,
} from "@exam/contracts";
import { AuditAction, createCandidateActorId } from "@exam/authz";
import { generateToken, hashToken } from "@exam/auth/tokens";
import { executeInTransaction } from "@exam/db/types";
import { createExamRosterRepo } from "@exam/db/repository/examRosterRepo";
import { createAdmissionCredentialRepo } from "@exam/db/repository/admissionCredentialRepo";
import { createAdmissionSessionRepo } from "@exam/db/repository/admissionSessionRepo";
import { createCandidateRepo } from "@exam/db/repository/candidateRepo";
import { createEnrollmentRepo } from "@exam/db/repository/enrollmentRepo";
import { createExamRepo } from "@exam/db/repository/examRepo";
import type { Exam } from "@exam/domain";
import { getResolvedProductConfiguration } from "../product/compositionRoot.js";
import {
  ADMISSION_SESSION_COOKIE,
  admissionSessionCookieOptions,
} from "../lib/admissionSession.js";
import { admissionSessionExpiry } from "../lib/examSessionPolicy.js";
import {
  accountSessionTokenStatus,
  admissionSessionCookieStatus,
} from "../plugins/auth.js";
import { buildErrorResponse } from "../lib/errorResponse.js";
import { recordAtomicHttpAudit } from "../audit/auditWriter.js";

/**
 * Credential redemption — the CANDIDATE-facing admission entry (ADR-030
 * D3, #645): POST /admission-sessions/redeem.
 *
 * PROTOCOL (frozen by the ADR): the raw high-entropy credential is the
 * admission PROOF (identity ≠ proof); the registration key is only a
 * locator and is never accepted here. Redemption is UNAUTHENTICATED — the
 * credential IS the authorization — and executes in ONE transaction:
 *
 *   1. CAS-consume the credential by SHA-256 digest (single-statement
 *      arbiter: two devices redeeming the same credential yield exactly one
 *      winner; the loser gets the same-shape rejection);
 *   2. perform the arm's materialization under a lock: the ROSTER arm
 *      re-verifies the roster entry under a row lock (a revocation that
 *      committed while this redemption was in flight loses here) and
 *      materializes the profile via the single roster write path
 *      (source='roster'); the PROVISIONAL arm (ADR-031 D2.4) re-verifies the
 *      EXAM row under a lock (status/roster-flag changes committed after the
 *      pre-read lose here) and inserts the positive unbound identity
 *      (source='provisional', userId NULL);
 *   3. converge enrollment and create the pre-attempt admission session row
 *      (rosterEntryId empty for the provisional arm);
 *   4. write the atomic redemption audit naming the credential kind.
 *
 * EXISTENCE NON-DISCLOSURE: every failure (unknown token, already consumed,
 * revoked credential, revoked roster entry, canceled/archived or
 * roster-declared exam, expired credential, roster/provisional not enabled)
 * returns the SAME 409 shape with the SAME body — no oracle distinguishes
 * them (D3/D2.4 anti-enumeration).
 *
 * COOKIE DELIVERY: the session token is delivered ONLY as an HttpOnly +
 * SameSite=Strict cookie on the redemption response — never in the response
 * body, never in a URL/query (kiosk header delivery is a later slice). The
 * session TTL covers the exam window plus a late-entry buffer: expiry only
 * gates NEW redemption and never removes an already-admitted candidate
 * (natural expiry ≠ revocation, D3).
 *
 * W3 seam: boundAttemptId stays null here and is backfilled atomically by
 * attempt start; in-session authorization revocation/restore (C2) rides the
 * lease entities of W3.
 */

// Admission-session cookie name/expiry/transport authority lives in
// ../lib/admissionSession.ts (shared with the recovery-request/claim flow).

const admissionRedemptionRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.post(
    "/admission-sessions/redeem",
    {
      schema: {
        body: RedeemAdmissionCredentialRequestSchema,
        response: {
          200: RedeemAdmissionCredentialResponseSchema,
          400: ErrorResponseSchema,
          409: ErrorResponseSchema,
          503: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const parsed = RedeemAdmissionCredentialRequestSchema.safeParse(
        request.body,
      );
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: "VALIDATION_ERROR",
            message: "请求参数无效",
            requestId: request.id,
          },
        });
      }
      // ADR-030 D3 (2026-12-10 revision): no silent dual-principal
      // coexistence. A VALID account session blocks roster entry (409
      // ACCOUNT_SESSION_ACTIVE); an invalid/expired token counts as absent;
      // an operational failure fails closed.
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

      // ADR-030 D3 (single-browser single-active-roster-session): the
      // browser holds ONE admission-session cookie. A second redemption
      // would overwrite the in-progress exam's session, so refuse explicitly
      // instead of silently evicting it. Invalid/ended cookies count as
      // absent and never block a fresh entry.
      const admissionStatus = await admissionSessionCookieStatus(
        { db: fastify.db, now: fastify.now },
        request,
      );
      if (admissionStatus === "unavailable") {
        return reply
          .code(503)
          .send(buildErrorResponse(request.id, "AUTHZ_UNAVAILABLE"));
      }
      if (admissionStatus === "valid") {
        return reply
          .code(409)
          .send(buildErrorResponse(request.id, "ADMISSION_SESSION_ACTIVE"));
      }

      const token = parsed.data.token;
      const now = fastify.now();
      const tokenDigest = hashToken(token);

      // Same-shape rejection for EVERY failure: no existence oracle.
      const reject = () =>
        reply.code(409).send({
          error: {
            code: "RESOURCE_CONFLICT",
            message: "准考凭证无效或不可用",
            requestId: request.id,
          },
        });

      // The credential is org-anchored through its exam; redemption does
      // not carry an actor context (it is the anonymous admission entry),
      // so the repos are driven with a synthetic tenant context resolved
      // from the credential's own rows — the token digest lookup is global
      // (256-bit unique), and org isolation follows the row's org.
      const credentialRepo = createAdmissionCredentialRepo(fastify.db);
      const preview = await credentialRepo.findByTokenDigest(tokenDigest);
      if (
        !preview ||
        preview.revokedAt !== null ||
        preview.consumedAt !== null ||
        preview.expiresAt.getTime() <= now.getTime()
      ) {
        return reject();
      }

      // Read the roster entry + exam to anchor the session before the
      // transaction. This read is only a fast refusal: the lifecycle
      // decision is re-made under a lock inside the transaction (step 2).
      // Anonymous admission entry: the credential itself is the proof. The
      // tenant anchor comes from the credential row; no account actor exists.
      const anchorCtx = {
        organizationId: preview.organizationId,
        auditActorId: "anonymous:admission-redemption",
      } as const;
      // Provenance is DERIVED from the row (ADR-031 SI6): an empty roster
      // locator is a PROVISIONAL ticket; a non-empty one is the roster path.
      // The two branches share the CAS, session minting, cookie delivery and
      // the ONE CandidateActor, and differ only in materialization and the
      // exam/flag/ceiling judgment.
      const rosterEntryId = preview.rosterEntryId;
      if (rosterEntryId !== null) {
        const rosterRepo = createExamRosterRepo(fastify.db);
        const entry = await rosterRepo.findById(anchorCtx, rosterEntryId);
        if (!entry || entry.status === "revoked") {
          return reject();
        }
      }

      // Org anchor comes from the credential row — never client input.
      const exam = (await createExamRepo(fastify.db).findById(
        anchorCtx,
        preview.examId,
      )) as Exam | null;
      if (!exam) {
        return reject();
      }
      if (rosterEntryId === null) {
        // ADR-031 D2.4: a provisional ticket is admitted only onto a live,
        // non-roster exam. A canceled/archived paper, a roster-declared exam
        // and a deployment that does not admit the capability all reject
        // with the SAME shape as an invalid credential (no oracle).
        if (exam.status === "canceled" || exam.status === "archived") {
          return reject();
        }
        if (exam.controlFlags.requireRosterAdmission) {
          return reject();
        }
        if (
          !getResolvedProductConfiguration().allows("admission.provisional")
        ) {
          return reject();
        }
      } else {
        // The exam must have roster admission enabled (frozen flag on
        // published papers; drafts cannot be redeemed against because
        // credentials are issued for published exams in practice — but the
        // flag check is authoritative regardless).
        if (!exam.controlFlags.requireRosterAdmission) {
          return reject();
        }
        // R2 (Q9 ruling): the DEPLOYMENT ceiling is the authoritative gate
        // for NEW entry. When the bootstrap append configuration is
        // withdrawn (admission.roster no longer admitted), a holder of a
        // still-valid, un-redeemed credential must NOT be able to enter —
        // the SAME-shape rejection keeps the withdrawal indistinguishable
        // from an invalid credential (no existence or configuration oracle).
        // Already-redeemed sessions are unaffected: the authenticate path
        // never consults the ceiling, so admitted candidates keep
        // queueing/answering/submitting.
        if (!getResolvedProductConfiguration().allows("admission.roster")) {
          return reject();
        }
      }

      let sessionToken: string;
      try {
        sessionToken = await executeInTransaction(fastify.db, async (tx) => {
          // 1. CAS-consume (the arbiter): the loser of a concurrent
          //    redemption gets null and maps to the same-shape rejection.
          const consumed = await createAdmissionCredentialRepo(
            tx,
          ).consumeByTokenDigest(anchorCtx, { tokenDigest, now });
          if (!consumed) {
            throw new RedemptionConflictError();
          }
          // Each provenance arm performs ONLY its materialization step; the
          // enrollment convergence, session minting and atomic audit below are
          // the ONE shared tail for both arms (ADR-031 SI2).
          let candidateProfileId: string;
          let sessionExam: Exam;
          let sessionRosterEntryId: string | null;
          let credentialKind: "roster" | "provisional";
          if (rosterEntryId === null) {
            // ADR-031 D2.4 (provisional branch): re-verify the EXAM under a
            // lock. A plain read answers from the REPEATABLE READ snapshot
            // taken at the consume and cannot see a concurrent
            // cancel/archive or a roster enable; the lock serializes against
            // those writers (they lock the exam row first), so a stale
            // snapshot fails with a serialization error, is retried, and the
            // retried run observes the terminal/roster state.
            const lockedExam = (await createExamRepo(tx).findByIdForUpdate(
              anchorCtx,
              consumed.examId,
            )) as Exam | null;
            if (
              !lockedExam ||
              lockedExam.status === "canceled" ||
              lockedExam.status === "archived" ||
              lockedExam.controlFlags.requireRosterAdmission
            ) {
              throw new RedemptionConflictError();
            }
            // D2.1: a REAL unbound identity row — userId NULL with the
            // explicit provenance. The CAS single winner guarantees one
            // ticket → one profile; no lazy creation, no second row.
            const profile = await createCandidateRepo(tx).createUnboundProfile(
              anchorCtx,
              { source: "provisional", now },
            );
            candidateProfileId = profile.id;
            sessionExam = lockedExam;
            sessionRosterEntryId = null;
            credentialKind = "provisional";
          } else {
            // 2. Re-verify the roster entry UNDER A LOCK. The pre-transaction
            //    read cannot see a revocation that commits while this
            //    redemption is in flight, and a plain read would answer from
            //    the REPEATABLE READ snapshot taken at the consume — minting
            //    a session for a revoked entry. The lock serializes the
            //    decision against the revocation: a snapshot that predates it
            //    fails this read with a serialization error, the transaction
            //    is retried, and the retried run observes the terminal
            //    status.
            const entry = await createExamRosterRepo(tx).findByIdForUpdate(
              anchorCtx,
              rosterEntryId,
            );
            if (!entry || entry.status === "revoked") {
              throw new RedemptionConflictError();
            }
            // 3. Materialize (single roster-profile write path; idempotent).
            const materialized = await createExamRosterRepo(
              tx,
            ).materializeProfile(anchorCtx, {
              rosterEntryId,
              now,
            });
            candidateProfileId = materialized.candidateProfileId;
            sessionExam = exam;
            sessionRosterEntryId = rosterEntryId;
            credentialKind = "roster";
          }
          // 4. Converge the eligibility authority (ADR-030 D3, #645): the
          // admitted subject joins the ONE enrollment system here — in the
          // same transaction as the CAS consumption — with an idempotent
          // conflict-targeted write. This is the ONLY enrollment write on the
          // candidate path: the queue join and the details read never create
          // or mutate it, and an existing staff enrollment keeps its
          // lifecycle untouched (DO NOTHING).
          await createEnrollmentRepo(tx).ensureAssigned(anchorCtx, {
            examId: consumed.examId,
            candidateId: candidateProfileId,
            now,
          });
          // 5. Create the pre-attempt session (token digest only).
          const rawSessionToken = generateToken();
          const session = await createAdmissionSessionRepo(tx).create(
            anchorCtx,
            {
              examId: consumed.examId,
              rosterEntryId: sessionRosterEntryId,
              candidateProfileId,
              tokenDigest: hashToken(rawSessionToken),
              issuedAt: now,
              expiresAt: admissionSessionExpiry(sessionExam, now),
              createdByCredentialId: consumed.id,
            },
          );
          // 6. Redemption is an authority event (ADR-030 D4/D5): the audit
          // row commits with the consumption/materialization/session, so a
          // failed write rolls the whole redemption back. The actor is the
          // admitted candidate projected at this boundary — the request
          // itself is anonymous.
          await recordAtomicHttpAudit(
            tx,
            request,
            {
              organizationId: consumed.organizationId,
              auditActorId: createCandidateActorId(candidateProfileId),
            },
            {
              action: AuditAction.AdmissionCredentialRedeem,
              targetType: "admission_credential",
              targetId: consumed.id,
              metadata: {
                credentialId: consumed.id,
                rosterEntryId: sessionRosterEntryId,
                examId: consumed.examId,
                sessionId: session.id,
                credentialKind,
              },
            },
          );
          return rawSessionToken;
        });
      } catch (err) {
        if (err instanceof RedemptionConflictError) {
          return reject();
        }
        throw err;
      }

      // COOKIE-ONLY delivery (HttpOnly + SameSite=Strict; never body/URL).
      // `Secure` derives from the canonical origin scheme through the ONE
      // transport-policy authority (publicWebOrigin.isSecure — the same
      // derivation the auth cookie uses), so an https origin hardens the
      // cookie and a LAN/on-prem http origin keeps it deliverable.
      reply.setCookie(
        ADMISSION_SESSION_COOKIE,
        sessionToken,
        admissionSessionCookieOptions(),
      );
      return reply.code(200).send({
        redeemed: true as const,
        examId: preview.examId,
      });
    },
  );
};

/** Internal marker for the CAS-lost branch (never crosses the wire). */
class RedemptionConflictError extends Error {
  constructor() {
    super("redemption conflict");
    this.name = "RedemptionConflictError";
  }
}

export default admissionRedemptionRoutes;
