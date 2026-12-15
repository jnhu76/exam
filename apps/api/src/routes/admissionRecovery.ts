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
import { createExternalIssuerRepo } from "@exam/db/repository/externalIssuerRepo";
import { createExternalExamBindingRepo } from "@exam/db/repository/externalExamBindingRepo";
import { createExternalIdentityBindingRepo } from "@exam/db/repository/externalIdentityBindingRepo";
import { createCandidateRepo } from "@exam/db/repository/candidateRepo";
import { createAdmissionCredentialRepo } from "@exam/db/repository/admissionCredentialRepo";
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

      /**
       * Resolve the selector into the identity/session binding the request
       * row will carry. The pre-transaction read is only a fast refusal; the
       * binding and its lifecycle facts are re-checked under the transaction
       * below (D2.7 step 1).
       */
      let selector:
        | {
            kind: "roster";
            rosterEntryId: string;
            candidateProfileId: string;
            previousSessionId: string;
          }
        | {
            kind: "provisional";
            rosterEntryId: null;
            credentialId: string;
            candidateProfileId: string;
            previousSessionId: string;
          }
        | {
            kind: "handoff";
            rosterEntryId: null;
            requestId: string;
            handoffCodeDigest: string;
            candidateProfileId: string;
            previousSessionId: string;
          };

      if ("handoffCode" in parsed.data) {
        // ADR-031 D7.1 step 2: the one-time handoff code is the selector.
        // Its digest addresses at most one proposal (UNIQUE); only an
        // unexpired, unapproved, unconsumed proposal whose exam matches the
        // request initiates — every other outcome is the SAME-shape no-row
        // response below (no oracle), and the device digest is written back
        // inside the transaction.
        const handoffCodeDigest = hashToken(parsed.data.handoffCode);
        const matched = await createAdmissionRecoveryRepo(
          fastify.db,
        ).findPendingByHandoffCodeDigest({ handoffCodeDigest, now });
        if (
          !matched ||
          matched.examId !== examId ||
          matched.candidateProfileId === null ||
          matched.previousSessionId === null
        ) {
          return freshDeviceShape();
        }
        selector = {
          kind: "handoff",
          rosterEntryId: null,
          requestId: matched.id,
          handoffCodeDigest,
          candidateProfileId: matched.candidateProfileId,
          previousSessionId: matched.previousSessionId,
        };
      } else if ("token" in parsed.data) {
        // ADR-031 D2.7: a CONSUMED provisional ticket is the recovery
        // selector. Its own expires_at only gates redemption (SI3), so it is
        // deliberately ignored here; a revoked-but-unconsumed or roster ticket
        // stays in the same-shape no-row failure set.
        const credential = await createAdmissionCredentialRepo(
          fastify.db,
        ).findByTokenDigest(hashToken(parsed.data.token));
        if (
          !credential ||
          credential.consumedAt === null ||
          credential.revokedAt !== null ||
          credential.examId !== examId ||
          credential.organizationId !== exam.organizationId ||
          credential.rosterEntryId !== null
        ) {
          return freshDeviceShape();
        }
        const session = await createAdmissionSessionRepo(
          fastify.db,
        ).findLatestByCredentialId(anchorCtx, credential.id);
        if (!session) return freshDeviceShape();
        selector = {
          kind: "provisional",
          rosterEntryId: null,
          credentialId: credential.id,
          candidateProfileId: session.candidateProfileId,
          previousSessionId: session.id,
        };
      } else {
        // Roster branch (ADR-030 D3): unchanged, including the
        // requireRosterAdmission gate. The provisional branch above
        // deliberately does not use that flag (ADR-031 D2.7).
        if (!exam.controlFlags.requireRosterAdmission)
          return freshDeviceShape();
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
        const previous = await createAdmissionSessionRepo(
          fastify.db,
        ).findLatestByCandidateExam(
          anchorCtx,
          examId,
          rosterEntry.candidateProfileId,
        );
        if (!previous) {
          // Never redeemed: the correct action is credential redemption, not a
          // session reissue. Same shape, no row.
          return freshDeviceShape();
        }
        selector = {
          kind: "roster",
          rosterEntryId: rosterEntry.id,
          candidateProfileId: rosterEntry.candidateProfileId,
          previousSessionId: previous.id,
        };
      }

      // Serialize duplicate requests for the same binding so a concurrent
      // retry observes the winner's committed row (READ COMMITTED; the lock
      // alone under REPEATABLE READ would keep the pre-insert snapshot).
      const created = await executeInTransaction(
        fastify.db,
        async (tx) => {
          const recoveryRepo = createAdmissionRecoveryRepo(tx);
          if (selector.kind === "handoff") {
            // The request row is the single-slot fact (D7 :1360-1361: the
            // request-row CAS lock is outside the unified order). The first
            // initiating device owns the code; attachDeviceDigest's WHERE
            // re-judges approval/TTL/empty-or-same-device under the row
            // lock, so a concurrent claim of the same code by another device
            // loses to the same-shape no-row response.
            const locked = await recoveryRepo.findByIdForUpdate(
              anchorCtx,
              examId,
              selector.requestId,
            );
            if (!locked) return { kind: "unavailable" as const };
            const token = presentation?.token ?? deviceToken;
            const attached = await recoveryRepo.attachDeviceDigest({
              requestId: selector.requestId,
              handoffCodeDigest: selector.handoffCodeDigest,
              deviceTokenDigest: hashToken(token),
              now,
            });
            if (!attached) return { kind: "unavailable" as const };
            return { kind: "created" as const, row: attached, token };
          }
          let rosterEntryId: string | null;
          let candidateProfileId: string;
          let previousSessionId: string;
          if (selector.kind === "roster") {
            const lockedEntry = await createExamRosterRepo(
              tx,
            ).findByIdForUpdate(anchorCtx, selector.rosterEntryId);
            if (
              !lockedEntry ||
              lockedEntry.status !== "claimed" ||
              lockedEntry.candidateProfileId === null
            ) {
              return { kind: "unavailable" as const };
            }
            rosterEntryId = lockedEntry.id;
            candidateProfileId = lockedEntry.candidateProfileId;
            previousSessionId = selector.previousSessionId;
          } else {
            // D7: lock the EXAM row FIRST. The request insert takes an exam
            // FK KEY SHARE, while approval/claim take exam -> profile;
            // profile-first would create the forbidden profile -> exam edge
            // under concurrency.
            const examLocked = await createExamRepo(tx).findByIdForUpdate(
              anchorCtx,
              examId,
            );
            if (!examLocked) return { kind: "unavailable" as const };
            // The candidate profile is the provisional request's identity
            // anchor; its row lock also serializes duplicate requests for the
            // same candidate.
            const profile = await createCandidateRepo(tx).findByIdForUpdate(
              anchorCtx,
              selector.candidateProfileId,
            );
            if (!profile) return { kind: "unavailable" as const };
            const latest = await createAdmissionSessionRepo(
              tx,
            ).findLatestByCredentialId(anchorCtx, selector.credentialId);
            if (!latest) return { kind: "unavailable" as const };
            rosterEntryId = null;
            candidateProfileId = profile.id;
            previousSessionId = latest.id;
          }
          if (presentation) {
            const pending = await recoveryRepo.findPendingByDeviceDigest(
              anchorCtx,
              {
                examId,
                candidateProfileId,
                previousSessionId,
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
            rosterEntryId,
            candidateProfileId,
            previousSessionId,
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
        claimed = await executeInTransaction(
          fastify.db,
          async (tx) => {
            const recoveryRepo = createAdmissionRecoveryRepo(tx);
            // Preview (unanchored) to obtain the org/exam/candidate anchors.
            // The CAS below remains the one-time arbiter; two concurrent claims
            // may both insert a session, but only one CAS wins and the loser's
            // transaction rolls back.
            const preview = await recoveryRepo.findByIdUnanchored(
              parsed.data.requestId,
            );
            if (!preview) return null;
            // A request without a bound candidate/session has no previous
            // session to replace; it receives the SAME-shape rejection in the
            // same condition (never a 500), and the nullable columns narrow.
            if (
              preview.approvedAt === null ||
              preview.consumedAt !== null ||
              preview.expiresAt.getTime() <= now.getTime() ||
              preview.deviceTokenDigest !== deviceDigest ||
              preview.candidateProfileId === null ||
              preview.previousSessionId === null
            ) {
              return null;
            }
            const candidateProfileId = preview.candidateProfileId;
            const previousSessionId = preview.previousSessionId;
            // `requested_by` is the handoff marker (D13-4): only a staff
            // federated proposal writes it, so it selects the D7.1 claim
            // branch without a second discriminator column (SI6).
            const isFederatedHandoff = preview.requestedBy !== null;
            const isProvisional = preview.rosterEntryId === null;
            const anchorCtx = {
              organizationId: preview.organizationId,
              auditActorId: "anonymous:admission-recovery-claim",
            } as const;

            // D7 places the provisional D2.7 approval/claim and the federated
            // D7.1 claim in the unified order (exam row → … → session →
            // request CAS); the roster reissue keeps its as-built shape and
            // must NOT take the exam row (roster redemption holds the roster
            // row, and the reverse edge would cycle).
            const sessionRepo = createAdmissionSessionRepo(tx);
            let exam: Exam;
            let previous: Awaited<ReturnType<typeof sessionRepo.findById>>;
            // The federated replacement copies the ORIGINAL launch grant
            // (D7.1 :1483); the D2.7 arms copy the granting credential.
            let federatedLaunchGrantId: string | null = null;
            if (isFederatedHandoff) {
              const examRow = await createExamRepo(tx).findByIdForUpdate(
                anchorCtx,
                preview.examId,
              );
              if (!examRow) return null;
              exam = examRow as unknown as Exam;
              if (exam.status === "canceled" || exam.status === "archived") {
                return null;
              }
              if (exam.controlFlags.requireRosterAdmission) {
                return null;
              }
              // Federated origin chain (grant rows are immutable evidence —
              // plain identifier reads; every status re-check rides the locks
              // in the D7 order below, so a disable/revoke committed between
              // approval and claim is caught HERE — Acceptance 23).
              const origin = await sessionRepo.findById(
                anchorCtx,
                previousSessionId,
              );
              if (
                !origin ||
                origin.examId !== preview.examId ||
                origin.launchGrantId === null
              ) {
                return null;
              }
              const grantOrigin = await recoveryRepo.findLaunchGrantOrigin(
                anchorCtx,
                origin.launchGrantId,
              );
              if (!grantOrigin) return null;
              const issuer = await createExternalIssuerRepo(
                tx,
              ).findByIdForUpdate(anchorCtx, grantOrigin.issuerId);
              if (!issuer || issuer.status !== "enabled") return null;
              const examBinding = await createExternalExamBindingRepo(
                tx,
              ).findActiveByIssuerAndExamKey(
                anchorCtx,
                grantOrigin.issuerId,
                grantOrigin.externalExamKey,
              );
              if (!examBinding) return null;
              const lockedExamBinding = await createExternalExamBindingRepo(
                tx,
              ).findByIdForUpdate(anchorCtx, examBinding.id);
              if (!lockedExamBinding || lockedExamBinding.status !== "active") {
                return null;
              }
              const identityBinding = await createExternalIdentityBindingRepo(
                tx,
              ).findActiveByIssuerAndProfile(
                anchorCtx,
                grantOrigin.issuerId,
                candidateProfileId,
              );
              if (!identityBinding) return null;
              const lockedIdentityBinding =
                await createExternalIdentityBindingRepo(tx).findByIdForUpdate(
                  anchorCtx,
                  identityBinding.id,
                );
              if (
                !lockedIdentityBinding ||
                lockedIdentityBinding.status !== "active"
              ) {
                return null;
              }
              const profile = await createCandidateRepo(tx).findByIdForUpdate(
                anchorCtx,
                candidateProfileId,
              );
              if (!profile) return null;
              previous = await sessionRepo.findByIdForUpdate(
                anchorCtx,
                previousSessionId,
              );
              if (
                !previous ||
                previous.examId !== preview.examId ||
                previous.launchGrantId === null
              ) {
                return null;
              }
              federatedLaunchGrantId = previous.launchGrantId;
              if (
                await sessionRepo.hasOtherNonRevokedByCandidateExam(
                  anchorCtx,
                  preview.examId,
                  candidateProfileId,
                  previousSessionId,
                )
              ) {
                // Same slot rule as the D2.7 arm — and the guard that keeps
                // this insert off the federated single-active unique index.
                return null;
              }
            } else if (isProvisional) {
              const examRow = await createExamRepo(tx).findByIdForUpdate(
                anchorCtx,
                preview.examId,
              );
              if (!examRow) return null;
              exam = examRow as unknown as Exam;
              if (exam.status === "canceled" || exam.status === "archived") {
                return null;
              }
              if (exam.controlFlags.requireRosterAdmission) {
                // D2.5 clearance guarantees no provisional continuation after
                // roster admission is enabled on the paper.
                return null;
              }
              const profile = await createCandidateRepo(tx).findByIdForUpdate(
                anchorCtx,
                candidateProfileId,
              );
              if (!profile) return null;
              previous = await sessionRepo.findByIdForUpdate(
                anchorCtx,
                previousSessionId,
              );
              if (!previous || previous.examId !== preview.examId) return null;
              if (
                await sessionRepo.hasOtherNonRevokedByCandidateExam(
                  anchorCtx,
                  preview.examId,
                  candidateProfileId,
                  previousSessionId,
                )
              ) {
                // D2.7 step 3: `revoked_at IS NULL` only — a naturally ended but
                // unrevoked session still holds the slot.
                return null;
              }
            } else {
              const examRow = await createExamRepo(tx).findById(
                anchorCtx,
                preview.examId,
              );
              if (!examRow) return null;
              exam = examRow as unknown as Exam;
              previous = await sessionRepo.findById(
                anchorCtx,
                previousSessionId,
              );
              if (!previous) return null;
            }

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
            // INVARIANT (ADR-031 D1): the replacement always carries the
            // request's origin — a federated handoff copies the ORIGINAL
            // launch grant and has no credential; a D2.7 claim copies the
            // granting credential (the credential row stays consumed; no new
            // token).
            let createdByCredentialId: string | null = null;
            if (!isFederatedHandoff) {
              const previousCredentialId = previous.createdByCredentialId;
              if (previousCredentialId === null) {
                throw new RecoveryClaimConflictError();
              }
              createdByCredentialId = previousCredentialId;
            }
            const newSession = await sessionRepo.create(anchorCtx, {
              examId: preview.examId,
              rosterEntryId: preview.rosterEntryId,
              candidateProfileId,
              tokenDigest: hashToken(newSessionToken),
              issuedAt: now,
              expiresAt: admissionSessionExpiry(exam, now),
              createdByCredentialId,
              launchGrantId: federatedLaunchGrantId,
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
                  // The claim knows the kind from the request binding; it never
                  // carries the approval basis (D2.7 D12).
                  credentialKind: isFederatedHandoff
                    ? "federated"
                    : isProvisional
                      ? "provisional"
                      : "roster",
                },
              },
            );
            return { examId: consumed.examId };
          },
          { isolationLevel: "read committed" },
        );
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
