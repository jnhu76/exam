import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import {
  AttemptCommandReceiptResponseSchema,
  AttemptIdParamsSchema,
  ErrorResponseSchema,
  LeaseClaimRequestSchema,
  LeaseClaimResponseSchema,
  LeaseTakeoverRequestResponseSchema,
  LeaseTakeoverStaffRequestSchema,
} from "@exam/contracts";
import type { Exam } from "@exam/domain";
import {
  DEFAULT_TAKEOVER_REQUEST_TTL_SECONDS,
  LeaseConflictError,
  NotFoundError,
  requiresSingleDeviceAnswering,
} from "@exam/domain";
import { Permission } from "@exam/authz";
import { executeInTransaction } from "@exam/db/types";
import { createAttemptRepo } from "@exam/db/repository/attemptRepo";
import { createExamRepo } from "@exam/db/repository/examRepo";
import { createAttemptLeaseRepo } from "@exam/db/repository/attemptLeaseRepo";
import { createEnrollmentRepo } from "@exam/db/repository/enrollmentRepo";
import { hashToken } from "@exam/auth/tokens";
import { generateToken } from "@exam/auth/tokens";
import { lockEnrollmentAndAttempt } from "@exam/exam-engine";
import { createExamEngineRepos } from "../adapters/repoAdapters.js";
import {
  attemptLeaseCookieName,
  attemptLeaseCookieOptions,
  attemptLeaseExpiry,
} from "../lib/attemptLease.js";
import { takeoverAttemptLease } from "../orchestrators/leaseTakeoverExecution.js";
import { receiptRowToWireResponse } from "../orchestrators/attemptCommandReceiptExecution.js";
import { formatZodError, getRequestContext } from "./helpers.js";
import { getCandidateActor } from "../types/candidateActor.js";
import { cookieAuth } from "./attempts.shared.js";

const attemptParamsSchema = AttemptIdParamsSchema;

/**
 * Answer-lease routes (ADR-030 D8, #645).
 *
 * 1. `POST /attempts/:attemptId/lease/takeover-request` — the NEW device asks
 *    for a short-lived, NON-bearer request id bound to (attempt, its own
 *    session). Own-attempt scope; no staff permission.
 * 2. `POST /attempts/:attemptId/lease/takeover` — the scoped Admin executes
 *    `mode: handoff | revoke` with operationId idempotency. `handoff` advances
 *    the generation and mints the one-time handoff; `revoke` advances it and
 *    revokes the current lease (no handoff). Both are audited.
 * 3. `POST /attempts/:attemptId/lease/claim` — the new device CAS-consumes
 *    its one-time handoff; the new lease token is delivered by cookie only.
 *
 * NO route returns, logs, or accepts a raw lease token in a body/URL.
 */
export async function registerAttemptLeaseRoutes(fastify: FastifyInstance) {
  fastify.post(
    "/attempts/:attemptId/lease/takeover-request",
    {
      preHandler: [
        fastify.authenticateCandidateRuntime,
        fastify.requireOwnAttempt(Permission.AttemptStart, "attemptId"),
      ],
      schema: {
        params: attemptParamsSchema,
        security: cookieAuth,
        "x-role": ["Candidate"],
        response: {
          200: LeaseTakeoverRequestResponseSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const parsed = attemptParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        return reply.code(400).send(formatZodError(request.id, parsed.error));
      }
      const actor = getCandidateActor(request);
      const { attemptId } = parsed.data;
      const now = fastify.now();
      const attemptRepo = createAttemptRepo(fastify.db);
      const attempt = await attemptRepo.findById(actor, attemptId);
      if (!attempt) throw new NotFoundError("Attempt not found");
      const exam = (await createExamRepo(fastify.db).findById(
        actor,
        attempt.examId,
      )) as Exam | null;
      if (!exam) throw new NotFoundError("Exam not found");
      if (!requiresSingleDeviceAnswering(exam.controlFlags)) {
        throw new LeaseConflictError(
          "single-device answering is not enabled for this exam",
        );
      }
      if (
        attempt.status === "submitted" ||
        attempt.status === "graded" ||
        attempt.status === "voided"
      ) {
        throw new LeaseConflictError("attempt is already terminal");
      }
      // The request id is server-generated and NON-bearer: it is only a
      // locator for the operator. It cannot be claimed or used as a lease.
      // A repeated request from the SAME device session is idempotent: under
      // the Attempt row lock + READ COMMITTED, a concurrent duplicate blocks
      // and then observes the winner's request, so exactly one locator row
      // exists for (attempt, target session).
      const takeoverRequest = await executeInTransaction(
        fastify.db,
        async (tx) => {
          const leaseRepo = createAttemptLeaseRepo(tx);
          const locked = await leaseRepo.lockAttemptForTakeoverRequest(
            actor,
            attemptId,
          );
          if (!locked) throw new NotFoundError("Attempt not found");
          const pending = await leaseRepo.findPendingTakeoverRequest(actor, {
            attemptId,
            targetSessionId: actor.sessionRef.id,
            now,
          });
          if (pending) {
            return { requestId: pending.id, expiresAt: pending.expiresAt };
          }
          const requestId = randomUUID();
          const expiresAt = new Date(
            now.getTime() + DEFAULT_TAKEOVER_REQUEST_TTL_SECONDS * 1_000,
          );
          await leaseRepo.createTakeoverRequest(actor, {
            id: requestId,
            attemptId,
            targetSessionId: actor.sessionRef.id,
            now,
            expiresAt,
          });
          return { requestId, expiresAt };
        },
        { isolationLevel: "read committed" },
      );
      return LeaseTakeoverRequestResponseSchema.parse({
        attemptId,
        requestId: takeoverRequest.requestId,
        expiresAt: takeoverRequest.expiresAt.toISOString(),
      });
    },
  );

  fastify.post(
    "/attempts/:attemptId/lease/takeover",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireScopedCapability(
          Permission.AttemptDeviceTakeover,
          "attempt",
          "attemptId",
        ),
      ],
      schema: {
        params: attemptParamsSchema,
        body: LeaseTakeoverStaffRequestSchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: AttemptCommandReceiptResponseSchema,
          400: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const parsedParams = attemptParamsSchema.safeParse(request.params);
      if (!parsedParams.success) {
        return reply
          .code(400)
          .send(formatZodError(request.id, parsedParams.error));
      }
      const parsedBody = LeaseTakeoverStaffRequestSchema.safeParse(
        request.body,
      );
      if (!parsedBody.success) {
        return reply
          .code(400)
          .send(formatZodError(request.id, parsedBody.error));
      }
      const ctx = getRequestContext(request);
      const result = await takeoverAttemptLease(
        fastify.db,
        ctx,
        {
          attemptId: parsedParams.data.attemptId,
          operationId: parsedBody.data.operationId,
          mode: parsedBody.data.mode,
          expectedGeneration: parsedBody.data.expectedGeneration,
          requestId:
            parsedBody.data.mode === "handoff"
              ? (parsedBody.data.requestId ?? null)
              : null,
          basis: parsedBody.data.basis,
          now: fastify.now(),
        },
        { audit: { request } },
      );
      return AttemptCommandReceiptResponseSchema.parse(
        receiptRowToWireResponse(result.receipt, result.disposition),
      );
    },
  );

  fastify.post(
    "/attempts/:attemptId/lease/claim",
    {
      preHandler: [
        fastify.authenticateCandidateRuntime,
        fastify.requireOwnAttempt(Permission.AttemptStart, "attemptId"),
      ],
      schema: {
        params: attemptParamsSchema,
        body: LeaseClaimRequestSchema,
        security: cookieAuth,
        "x-role": ["Candidate"],
        response: {
          200: LeaseClaimResponseSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const parsedParams = attemptParamsSchema.safeParse(request.params);
      if (!parsedParams.success) {
        return reply
          .code(400)
          .send(formatZodError(request.id, parsedParams.error));
      }
      const parsedBody = LeaseClaimRequestSchema.safeParse(request.body);
      if (!parsedBody.success) {
        return reply
          .code(400)
          .send(formatZodError(request.id, parsedBody.error));
      }
      const actor = getCandidateActor(request);
      const { attemptId } = parsedParams.data;
      const { requestId } = parsedBody.data;
      const now = fastify.now();

      const claimed = await executeInTransaction(fastify.db, async (tx) => {
        const { exams, enrollments, attempts } = createExamEngineRepos(
          {
            examRepo: createExamRepo(tx),
            attemptRepo: createAttemptRepo(tx),
            enrollmentRepo: createEnrollmentRepo(tx),
          },
          actor,
        );
        await lockEnrollmentAndAttempt(enrollments, attempts, attemptId);
        const locked = await attempts.findByIdForUpdate(attemptId);
        if (!locked) throw new NotFoundError("Attempt not found");
        const exam = await exams.findById(locked.examId);
        if (!exam) throw new NotFoundError("Exam not found");
        if (!requiresSingleDeviceAnswering(exam.controlFlags)) {
          throw new LeaseConflictError(
            "single-device answering is not enabled for this exam",
          );
        }
        if (
          locked.status === "submitted" ||
          locked.status === "graded" ||
          locked.status === "voided"
        ) {
          throw new LeaseConflictError("attempt is already terminal");
        }
        const leaseRepo = createAttemptLeaseRepo(tx);
        const generation = await leaseRepo.readGeneration(actor, attemptId);
        if (generation === null) throw new NotFoundError("Attempt not found");

        // One-time CAS consumption. Session mismatch, consumed/expired
        // handoff, and a stale generation are all the SAME refusal.
        const handoff = await leaseRepo.consumeHandoff(actor, {
          attemptId,
          requestId,
          targetSessionId: actor.sessionRef.id,
          generation,
          now,
        });
        if (!handoff) {
          throw new LeaseConflictError(
            "handoff is unavailable for this session",
          );
        }

        // INVARIANT (ADR-030 D8, no defensive re-clear): a handoff generation
        // has no active lease — the takeover transaction superseded the old
        // lease under the SAME Enrollment→Attempt lock order this claim
        // re-acquires, positive generations never mint, and the handoff CAS
        // above is one-time. The partial unique active index is the DB
        // backstop: if an active lease somehow still existed, insertLease
        // fails and this WHOLE transaction rolls back, including the handoff
        // consumption (a consumed handoff without its lease cannot survive).
        const rawToken = generateToken();
        await leaseRepo.insertLease(actor, {
          attemptId,
          generation: handoff.generation,
          holderKind: actor.sessionRef.kind,
          holderSessionId: actor.sessionRef.id,
          tokenDigest: hashToken(rawToken),
          now,
          expiresAt: attemptLeaseExpiry(exam, now),
        });
        return { generation: handoff.generation, token: rawToken };
      });

      reply.setCookie(
        attemptLeaseCookieName(attemptId),
        claimed.token,
        attemptLeaseCookieOptions(),
      );
      return LeaseClaimResponseSchema.parse({
        claimed: true,
        attemptId,
        generation: claimed.generation,
      });
    },
  );
}

export default registerAttemptLeaseRoutes;
