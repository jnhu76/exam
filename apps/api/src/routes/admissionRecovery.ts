import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import { randomUUID } from "node:crypto";
import {
  AdmissionRecoveryClaimRequestSchema,
  AdmissionRecoveryClaimResponseSchema,
  AdmissionRecoveryRequestResponseSchema,
  AdmissionRecoveryRequestSchema,
  ErrorResponseSchema,
} from "@exam/contracts";
import type { Exam } from "@exam/domain";
import { normalizeRosterRegistrationKey } from "@exam/domain";
import { createCandidateActorId } from "@exam/authz";
import { generateToken, hashToken } from "@exam/auth/tokens";
import { executeInTransaction } from "@exam/db/types";
import { createExamRepo } from "@exam/db/repository/examRepo";
import { createExamRosterRepo } from "@exam/db/repository/examRosterRepo";
import { createAdmissionSessionRepo } from "@exam/db/repository/admissionSessionRepo";
import { createAdmissionRecoveryRepo } from "@exam/db/repository/admissionRecoveryRepo";
import { createAttemptRepo } from "@exam/db/repository/attemptRepo";
import { recordAtomicHttpAudit } from "../audit/auditWriter.js";
import {
  ADMISSION_SESSION_COOKIE,
  RECOVERY_DEVICE_COOKIE,
  RECOVERY_REQUEST_TTL_MS,
  admissionSessionCookieOptions,
  recoveryDeviceCookieOptions,
} from "../lib/admissionSession.js";
import { admissionSessionExpiry } from "../lib/examSessionPolicy.js";
import { buildErrorResponse } from "../lib/errorResponse.js";
import {
  accountSessionTokenStatus,
  admissionSessionCookieStatus,
} from "../plugins/auth.js";
import { formatZodError } from "./helpers.js";

/**
 * Admission-session recovery delivery (ADR-030 D3, #645).
 *
 * The new device is NOT authenticated. It proves possession of the recovery
 * delivery only with the HttpOnly `recovery-device` cookie minted by
 * `recovery-request`; the request id is a NON-bearer locator for the operator.
 * Staff approval (in admissionRoster.ts) revokes the previous session and
 * marks the request approved; `recovery-claim` consumes the request once and
 * mints the NEW admission session, whose token is delivered by cookie ONLY.
 *
 * ANTI-ENUMERATION: `recovery-request` returns the SAME shape for a real,
 * unknown, unredeemed, or already-consumed selector; no row is created for an
 * unusable selector, and the operator approval of an unknown request id is a
 * generic NOT_FOUND. `recovery-claim` returns one generic 409 for every
 * failure (unknown request, wrong/missing device cookie, unapproved, expired,
 * consumed).
 */

const ADMISSION_RECOVERY_RATE_LIMIT = {
  rateLimit: { max: 10, timeWindow: 60 * 1_000 },
} as const;

const admissionRecoveryRoutes: FastifyPluginAsync = async (
  fastify: FastifyInstance,
) => {
  fastify.post(
    "/admission-sessions/recovery-request",
    {
      config: ADMISSION_RECOVERY_RATE_LIMIT,
      schema: {
        body: AdmissionRecoveryRequestSchema,
        response: {
          200: AdmissionRecoveryRequestResponseSchema,
          400: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const parsed = AdmissionRecoveryRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send(formatZodError(request.id, parsed.error));
      }
      const { examId } = parsed.data;
      const now = fastify.now();
      const requestId = randomUUID();
      const expiresAt = new Date(now.getTime() + RECOVERY_REQUEST_TTL_MS);
      // The device token is minted BEFORE the lookup so the response shape and
      // cookie are identical for every selector outcome. A device that already
      // presents a recovery-device token keeps it: a retried request returns
      // the same pending locator instead of rotating the proof and orphaning
      // the prior row.
      const deviceToken = generateToken();
      const presentedDeviceToken = request.cookies?.[RECOVERY_DEVICE_COOKIE];
      const presentation =
        typeof presentedDeviceToken === "string" &&
        presentedDeviceToken.length > 0
          ? {
              token: presentedDeviceToken,
              digest: hashToken(presentedDeviceToken),
            }
          : null;
      const shape = { requestId, expiresAt: expiresAt.toISOString() };
      const freshDeviceShape = () => {
        reply.setCookie(
          RECOVERY_DEVICE_COOKIE,
          deviceToken,
          recoveryDeviceCookieOptions(),
        );
        return shape;
      };

      const examRow = await createExamRepo(fastify.db).findByIdUnanchored(
        examId,
      );
      if (!examRow) return freshDeviceShape();
      const anchorCtx = {
        organizationId: examRow.organizationId,
        auditActorId: "anonymous:admission-recovery-request",
      } as const;
      const exam = examRow as unknown as Exam;
      if (!exam.controlFlags.requireRosterAdmission) return freshDeviceShape();

      let registrationKey: string;
      try {
        registrationKey = normalizeRosterRegistrationKey(
          parsed.data.registrationKey,
        );
      } catch {
        // Structurally unusable selector: same shape, no row.
        return freshDeviceShape();
      }
      const rosterEntry = await createExamRosterRepo(
        fastify.db,
      ).findByRegistrationKey(anchorCtx, examId, registrationKey);
      if (
        !rosterEntry ||
        rosterEntry.status !== "claimed" ||
        rosterEntry.candidateProfileId === null
      ) {
        return freshDeviceShape();
      }
      const sessionRepo = createAdmissionSessionRepo(fastify.db);
      const previous = await sessionRepo.findLatestByCandidateExam(
        anchorCtx,
        examId,
        rosterEntry.candidateProfileId,
      );
      if (!previous) {
        // Never redeemed: the correct action is credential redemption, not a
        // session reissue. Same shape, no row.
        return freshDeviceShape();
      }

      // Serialize duplicate requests for the same roster entry so a concurrent
      // retry observes the winner's committed row (READ COMMITTED; the lock
      // alone under REPEATABLE READ would keep the pre-insert snapshot).
      const created = await executeInTransaction(
        fastify.db,
        async (tx) => {
          const lockedEntry = await createExamRosterRepo(tx).findByIdForUpdate(
            anchorCtx,
            rosterEntry.id,
          );
          if (
            !lockedEntry ||
            lockedEntry.status !== "claimed" ||
            lockedEntry.candidateProfileId === null
          ) {
            return { kind: "unavailable" as const };
          }
          const recoveryRepo = createAdmissionRecoveryRepo(tx);
          if (presentation) {
            const pending = await recoveryRepo.findPendingByDeviceDigest(
              anchorCtx,
              {
                examId,
                candidateProfileId: lockedEntry.candidateProfileId,
                previousSessionId: previous.id,
                deviceTokenDigest: presentation.digest,
                now,
              },
            );
            if (pending) {
              return {
                kind: "pending" as const,
                row: pending,
                token: presentation.token,
              };
            }
          }
          const token = presentation?.token ?? deviceToken;
          const row = await recoveryRepo.create(anchorCtx, {
            id: requestId,
            examId,
            rosterEntryId: lockedEntry.id,
            candidateProfileId: lockedEntry.candidateProfileId,
            previousSessionId: previous.id,
            deviceTokenDigest: hashToken(token),
            now,
            expiresAt,
          });
          return { kind: "created" as const, row, token };
        },
        { isolationLevel: "read committed" },
      );
      if (created.kind === "unavailable") return freshDeviceShape();
      reply.setCookie(
        RECOVERY_DEVICE_COOKIE,
        created.token,
        recoveryDeviceCookieOptions(),
      );
      return {
        requestId: created.row.id,
        expiresAt: created.row.expiresAt.toISOString(),
      };
    },
  );

  fastify.post(
    "/admission-sessions/recovery-claim",
    {
      config: ADMISSION_RECOVERY_RATE_LIMIT,
      schema: {
        body: AdmissionRecoveryClaimRequestSchema,
        response: {
          200: AdmissionRecoveryClaimResponseSchema,
          400: ErrorResponseSchema,
          409: ErrorResponseSchema,
          503: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const parsed = AdmissionRecoveryClaimRequestSchema.safeParse(
        request.body,
      );
      if (!parsed.success) {
        return reply.code(400).send(formatZodError(request.id, parsed.error));
      }
      // ADR-030 D3 (2026-12-10 revision): dual-principal exclusion applies
      // to the claim delivery too.
      const accountToken = request.cookies?.["auth-token"];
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
      // ADR-030 D3 single-slot gate: a valid admission session presented by
      // this browser must not be overwritten by the recovery delivery.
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
      const rawDeviceToken = request.cookies?.[RECOVERY_DEVICE_COOKIE];
      const reject = () =>
        reply
          .code(409)
          .send(buildErrorResponse(request.id, "RESOURCE_CONFLICT"));
      if (typeof rawDeviceToken !== "string" || rawDeviceToken.length === 0) {
        return reject();
      }
      const now = fastify.now();
      const newSessionToken = generateToken();
      const deviceDigest = hashToken(rawDeviceToken);

      let claimed: { examId: string } | null;
      try {
        claimed = await executeInTransaction(fastify.db, async (tx) => {
          const recoveryRepo = createAdmissionRecoveryRepo(tx);
          // Preview (unanchored) to obtain the org/exam/candidate anchors.
          // The CAS below remains the one-time arbiter; two concurrent claims
          // may both insert a session, but only one CAS wins and the loser's
          // transaction rolls back.
          const preview = await recoveryRepo.findByIdUnanchored(
            parsed.data.requestId,
          );
          if (!preview) return null;
          if (
            preview.approvedAt === null ||
            preview.consumedAt !== null ||
            preview.expiresAt.getTime() <= now.getTime() ||
            preview.deviceTokenDigest !== deviceDigest
          ) {
            return null;
          }
          // A request without a bound candidate/session has no previous
          // session to replace; it receives the SAME-shape rejection, never a
          // 500.
          if (
            preview.candidateProfileId === null ||
            preview.previousSessionId === null
          ) {
            return null;
          }
          const candidateProfileId = preview.candidateProfileId;
          const previousSessionId = preview.previousSessionId;
          const anchorCtx = {
            organizationId: preview.organizationId,
            auditActorId: "anonymous:admission-recovery-claim",
          } as const;
          const examRow = await createExamRepo(tx).findById(
            anchorCtx,
            preview.examId,
          );
          if (!examRow) return null;
          const exam = examRow as unknown as Exam;
          const sessionRepo = createAdmissionSessionRepo(tx);
          const previous = await sessionRepo.findById(
            anchorCtx,
            previousSessionId,
          );
          if (!previous) return null;

          const activeAttempt = (
            await createAttemptRepo(tx).findByExamAndCandidate(
              anchorCtx,
              preview.examId,
              candidateProfileId,
            )
          ).find(
            (attempt) =>
              attempt.status === "in_progress" ||
              attempt.status === "disrupted",
          );
          // Insert the replacement session FIRST so the request's
          // new_session_id composite FK is satisfied by the CAS statement.
          const newSession = await sessionRepo.create(anchorCtx, {
            examId: preview.examId,
            rosterEntryId: preview.rosterEntryId,
            candidateProfileId,
            tokenDigest: hashToken(newSessionToken),
            issuedAt: now,
            expiresAt: admissionSessionExpiry(exam, now),
            // The original credential remains the admission fact this session
            // derives from (the credential row stays consumed; no new token).
            createdByCredentialId: previous.createdByCredentialId,
            boundAttemptId: activeAttempt?.id ?? null,
          });

          const consumed = await recoveryRepo.consumeByRequestId({
            requestId: parsed.data.requestId,
            deviceTokenDigest: deviceDigest,
            newSessionId: newSession.id,
            now,
          });
          if (!consumed) {
            // A concurrent claim won, or the request became unusable after the
            // preview. Roll the pre-inserted session back with the transaction.
            throw new RecoveryClaimConflictError();
          }

          // The claim is a candidate-side delivery fact; the audit actor is
          // the candidate namespace, never the (unauthenticated) request.
          await recordAtomicHttpAudit(
            tx,
            request,
            {
              organizationId: consumed.organizationId,
              auditActorId: createCandidateActorId(candidateProfileId),
            },
            {
              action: "admission.session.reissue",
              targetType: "admission_session",
              targetId: newSession.id,
              metadata: {
                examId: consumed.examId,
                recoveryRequestId: consumed.id,
                candidateProfileId,
                previousSessionId,
                newSessionId: newSession.id,
              },
            },
          );
          return { examId: consumed.examId };
        });
      } catch (err) {
        if (err instanceof RecoveryClaimConflictError) {
          return reject();
        }
        throw err;
      }
      if (!claimed) {
        return reject();
      }

      reply.clearCookie(RECOVERY_DEVICE_COOKIE, recoveryDeviceCookieOptions());
      reply.setCookie(
        ADMISSION_SESSION_COOKIE,
        newSessionToken,
        admissionSessionCookieOptions(),
      );
      return { reissued: true as const, examId: claimed.examId };
    },
  );
};

/** Internal CAS-lost marker (never crosses the wire). */
class RecoveryClaimConflictError extends Error {
  constructor() {
    super("recovery claim lost");
    this.name = "RecoveryClaimConflictError";
  }
}

export default admissionRecoveryRoutes;
