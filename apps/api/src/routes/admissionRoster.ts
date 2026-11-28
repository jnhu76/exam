import { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import {
  ErrorResponseSchema,
  IssueAdmissionCredentialRequestSchema,
  IssuedAdmissionCredentialSchema,
  RegisterRosterEntryRequestSchema,
  RosterEntrySchema,
  UpdateRosterEntryRequestSchema,
} from "@exam/contracts";
import { Permission, AuditAction } from "@exam/authz";
import { generateToken, hashToken } from "@exam/auth/tokens";
import { executeInTransaction } from "@exam/db/types";
import { createExamRosterRepo } from "@exam/db/repository/examRosterRepo";
import { createAdmissionCredentialRepo } from "@exam/db/repository/admissionCredentialRepo";
import { createAdmissionSessionRepo } from "@exam/db/repository/admissionSessionRepo";
import {
  normalizeRosterRegistrationKey,
  validateRosterSnapshot,
} from "@exam/domain";
import {
  recordAtomicHttpAudit,
  recordBestEffortAudit,
} from "../audit/auditWriter.js";
import {
  buildErrorResponse,
  buildValidationErrorResponse,
} from "../lib/errorResponse.js";
import { ensureTargetOrg, getRequestContext } from "./helpers.js";
import { assertRosterAdmissionCapability } from "../product/admissionCapabilityGuard.js";

/**
 * Staff-side roster admission commands (ADR-030 D3 / D7 step 4-5, #645).
 *
 * First slice scope: roster register / key correction / revocation,
 * admission-credential issue / revocation, and admission-session revocation
 * — the operator command surface. The CANDIDATE-facing redemption flow
 * (CAS-consume + session creation + HttpOnly cookie delivery) and per-exam
 * enablement (the frozen roster flag) are the S4-c slice; profile
 * materialization does not exist here, so roster rows keep
 * candidate_profile_id NULL and credentials can be issued but not yet
 * redeemed. EXSEM-19: this slice does not claim roster admission "supported"
 * end-to-end.
 *
 * Authorization: exam-scoped capabilities (Admin-only first round), resolved
 * through the exam resolver under the org anchor. New-commitment commands
 * (register, credential issue) are additionally gated by the deployment
 * product ceiling (assertRosterAdmissionCapability); corrections and
 * revocations stay available when the ceiling has roster admission disabled
 * (R2 keeps the shutdown path open).
 *
 * Session REISSUE (admission.session.reissue, the W3 recovery-request/claim
 * flow) is intentionally absent: its audit action is registered and reserved;
 * no route or emitter exists for it in this slice.
 */

const examIdParamsSchema = z.object({ examId: z.string().uuid() });
const rosterEntryParamsSchema = z.object({
  examId: z.string().uuid(),
  entryId: z.string().uuid(),
});
const credentialParamsSchema = z.object({
  examId: z.string().uuid(),
  credentialId: z.string().uuid(),
});
const sessionParamsSchema = z.object({
  examId: z.string().uuid(),
  sessionId: z.string().uuid(),
});

const cookieAuth = [{ cookieAuth: [] }] as const;

const revokedResponseSchema = z.object({
  revoked: z.literal(true),
  id: z.string().uuid(),
});

/** Walks drizzle's error-cause chain for the driver SQLSTATE. */
function pgCode(err: unknown): string | undefined {
  let current: unknown = err;
  while (current && typeof current === "object") {
    const code = (current as { code?: string }).code;
    if (code) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/**
 * Wire projection of a roster-entry repo row: the DB row's timestamps are
 * Date objects; the contract projects them as ISO-8601 strings
 * (z.string().datetime()).
 */
function toWireRosterEntry(row: {
  id: string;
  examId: string;
  registrationKey: string;
  snapshot: Record<string, unknown>;
  candidateProfileId: string | null;
  status: "registered" | "claimed" | "revoked";
  revokedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
    id: row.id,
    examId: row.examId,
    registrationKey: row.registrationKey,
    snapshot: row.snapshot,
    candidateProfileId: row.candidateProfileId,
    status: row.status,
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

const admissionRosterRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.post(
    "/exams/:examId/roster",
    {
      preHandler: [
        fastify.authenticate,
        fastify.requireScopedCapability(
          Permission.ExamRosterManage,
          "exam",
          "examId",
        ),
      ],
      schema: {
        params: examIdParamsSchema,
        body: RegisterRosterEntryRequestSchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          201: RosterEntrySchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    /**
     * Register one roster entry with its write-once frozen snapshot (Q10-a).
     * The snapshot is never rewritten after this transaction; the only
     * later writes are key correction and revocation.
     */
    async (request, reply) => {
      const ctx = ensureTargetOrg(getRequestContext(request));
      const { examId } = request.params as { examId: string };
      const parsed = RegisterRosterEntryRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply
          .code(400)
          .send(buildValidationErrorResponse(request.id, parsed.error));
      }
      assertRosterAdmissionCapability();
      const registrationKey = normalizeRosterRegistrationKey(
        parsed.data.registrationKey,
      );
      const snapshot = validateRosterSnapshot(parsed.data.snapshot);

      try {
        const entry = await executeInTransaction(fastify.db, async (tx) => {
          const created = await createExamRosterRepo(tx).registerEntry(ctx, {
            examId,
            registrationKey,
            snapshot,
            now: fastify.now(),
          });
          return created;
        });
        // Domain-state durability (the Course* precedent): the admission
        // evidence is the roster row itself; the command record is
        // best-effort post-commit.
        recordBestEffortAudit(fastify, request, ctx, {
          action: AuditAction.AdmissionRosterRegister,
          targetType: "exam_roster_entry",
          targetId: entry.id,
          metadata: {
            examId,
            rosterEntryId: entry.id,
            registrationKey,
          },
        });
        return reply.code(201).send(toWireRosterEntry(entry));
      } catch (err: unknown) {
        if (pgCode(err) === "23505") {
          return reply
            .code(409)
            .send(buildErrorResponse(request.id, "RESOURCE_CONFLICT"));
        }
        throw err;
      }
    },
  );

  fastify.patch(
    "/exams/:examId/roster/:entryId",
    {
      preHandler: [
        fastify.authenticate,
        fastify.requireScopedCapability(
          Permission.ExamRosterManage,
          "exam",
          "examId",
        ),
      ],
      schema: {
        params: rosterEntryParamsSchema,
        body: UpdateRosterEntryRequestSchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: RosterEntrySchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    /**
     * Correct the registration key (a locator). The frozen snapshot is not
     * part of the update surface; the audit row pins the before/after keys
     * so the correction is explainable from the ledger alone.
     */
    async (request, reply) => {
      const ctx = ensureTargetOrg(getRequestContext(request));
      const { examId, entryId } = request.params as {
        examId: string;
        entryId: string;
      };
      const parsed = UpdateRosterEntryRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply
          .code(400)
          .send(buildValidationErrorResponse(request.id, parsed.error));
      }
      const registrationKey = normalizeRosterRegistrationKey(
        parsed.data.registrationKey,
      );

      const existing = await createExamRosterRepo(fastify.db).findById(
        ctx,
        entryId,
      );
      if (!existing || existing.examId !== examId) {
        return reply
          .code(404)
          .send(buildErrorResponse(request.id, "RESOURCE_NOT_FOUND"));
      }
      if (existing.status === "revoked") {
        return reply
          .code(409)
          .send(buildErrorResponse(request.id, "RESOURCE_CONFLICT"));
      }
      if (existing.registrationKey === registrationKey) {
        return reply.code(200).send(toWireRosterEntry(existing));
      }

      try {
        const entry = await executeInTransaction(fastify.db, async (tx) => {
          const updated = await createExamRosterRepo(tx).updateRegistrationKey(
            ctx,
            entryId,
            registrationKey,
            fastify.now(),
          );
          return updated ?? null;
        });
        if (entry) {
          recordBestEffortAudit(fastify, request, ctx, {
            action: AuditAction.AdmissionRosterUpdate,
            targetType: "exam_roster_entry",
            targetId: entryId,
            metadata: {
              examId,
              rosterEntryId: entryId,
              previousRegistrationKey: existing.registrationKey,
              registrationKey,
            },
          });
        }
        if (!entry) {
          // CAS loss: a concurrent correction/revocation won.
          return reply
            .code(409)
            .send(buildErrorResponse(request.id, "RESOURCE_CONFLICT"));
        }
        return reply.code(200).send(toWireRosterEntry(entry));
      } catch (err: unknown) {
        if (pgCode(err) === "23505") {
          return reply
            .code(409)
            .send(buildErrorResponse(request.id, "RESOURCE_CONFLICT"));
        }
        throw err;
      }
    },
  );

  fastify.delete(
    "/exams/:examId/roster/:entryId",
    {
      preHandler: [
        fastify.authenticate,
        fastify.requireScopedCapability(
          Permission.ExamRosterManage,
          "exam",
          "examId",
        ),
      ],
      schema: {
        params: rosterEntryParamsSchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: revokedResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    /**
     * Revoke a roster entry (terminal, B1: closes the register/update/revoke
     * lifecycle). Not gated by the product ceiling — revocation is never a
     * new commitment (R2 keeps the shutdown path open).
     */
    async (request, reply) => {
      const ctx = ensureTargetOrg(getRequestContext(request));
      const { examId, entryId } = request.params as {
        examId: string;
        entryId: string;
      };

      const existing = await createExamRosterRepo(fastify.db).findById(
        ctx,
        entryId,
      );
      if (!existing || existing.examId !== examId) {
        return reply
          .code(404)
          .send(buildErrorResponse(request.id, "RESOURCE_NOT_FOUND"));
      }
      if (existing.status === "revoked") {
        return reply
          .code(409)
          .send(buildErrorResponse(request.id, "RESOURCE_CONFLICT"));
      }

      const revoked = await executeInTransaction(fastify.db, async (tx) => {
        const updated = await createExamRosterRepo(tx).revokeEntry(
          ctx,
          entryId,
          fastify.now(),
        );
        return updated ?? null;
      });
      if (revoked) {
        recordBestEffortAudit(fastify, request, ctx, {
          action: AuditAction.AdmissionRosterRevoke,
          targetType: "exam_roster_entry",
          targetId: entryId,
          metadata: { examId, rosterEntryId: entryId },
        });
      }
      if (!revoked) {
        return reply
          .code(409)
          .send(buildErrorResponse(request.id, "RESOURCE_CONFLICT"));
      }
      return reply.code(200).send({ revoked: true as const, id: entryId });
    },
  );

  fastify.post(
    "/exams/:examId/admission-credentials",
    {
      preHandler: [
        fastify.authenticate,
        fastify.requireScopedCapability(
          Permission.ExamAdmissionCredentialIssue,
          "exam",
          "examId",
        ),
      ],
      schema: {
        params: examIdParamsSchema,
        body: IssueAdmissionCredentialRequestSchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          201: IssuedAdmissionCredentialSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    /**
     * Issue a single-exam high-entropy admission credential for one roster
     * entry. Only the SHA-256 digest is persisted (tokens.ts pattern); the
     * RAW token appears exactly once, in THIS response, and never again — an
     * idempotent replay (same operationId) returns the same credential with
     * token: null. The audit row carries no token material.
     */
    async (request, reply) => {
      const ctx = ensureTargetOrg(getRequestContext(request));
      const { examId } = request.params as { examId: string };
      const parsed = IssueAdmissionCredentialRequestSchema.safeParse(
        request.body,
      );
      if (!parsed.success) {
        return reply
          .code(400)
          .send(buildValidationErrorResponse(request.id, parsed.error));
      }
      assertRosterAdmissionCapability();
      const { rosterEntryId, operationId, ttlSeconds } = parsed.data;

      const rosterRepo = createExamRosterRepo(fastify.db);
      const entry = await rosterRepo.findById(ctx, rosterEntryId);
      if (!entry || entry.examId !== examId) {
        return reply
          .code(404)
          .send(buildErrorResponse(request.id, "RESOURCE_NOT_FOUND"));
      }
      if (entry.status === "revoked") {
        // A revoked roster row can no longer mint admission proofs.
        return reply
          .code(409)
          .send(buildErrorResponse(request.id, "RESOURCE_CONFLICT"));
      }

      const now = fastify.now();
      const expiresAt = new Date(now.getTime() + ttlSeconds * 1_000);

      const { row, newlyIssued, rawToken } = await executeInTransaction(
        fastify.db,
        async (tx) => {
          const rawToken = generateToken();
          const issued = await createAdmissionCredentialRepo(tx).issue(ctx, {
            examId,
            rosterEntryId,
            tokenDigest: hashToken(rawToken),
            issuedAt: now,
            expiresAt,
            issuedBy: ctx.actorId,
            operationId,
          });
          await recordAtomicHttpAudit(tx, request, ctx, {
            action: AuditAction.AdmissionCredentialIssue,
            targetType: "admission_credential",
            targetId: issued.row.id,
            metadata: {
              examId,
              rosterEntryId,
              credentialId: issued.row.id,
              operationId,
              newlyIssued: issued.newlyIssued,
            },
          });
          return { row: issued.row, newlyIssued: issued.newlyIssued, rawToken };
        },
      );

      return reply.code(201).send({
        credentialId: row.id,
        examId: row.examId,
        rosterEntryId: row.rosterEntryId,
        expiresAt: row.expiresAt.toISOString(),
        token: newlyIssued ? rawToken : null,
        newlyIssued,
      });
    },
  );

  fastify.delete(
    "/exams/:examId/admission-credentials/:credentialId",
    {
      preHandler: [
        fastify.authenticate,
        fastify.requireScopedCapability(
          Permission.ExamAdmissionCredentialRevoke,
          "exam",
          "examId",
        ),
      ],
      schema: {
        params: credentialParamsSchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: revokedResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    /**
     * Revoke a not-yet-consumed credential: revocation blocks NEW redemption
     * only (C2 dichotomy) — it never touches sessions or attempts. Not gated
     * by the product ceiling (shutdown path stays open under R2).
     */
    async (request, reply) => {
      const ctx = ensureTargetOrg(getRequestContext(request));
      const { examId, credentialId } = request.params as {
        examId: string;
        credentialId: string;
      };

      const credentialRepo = createAdmissionCredentialRepo(fastify.db);
      const existing = await credentialRepo.findById(ctx, credentialId);
      if (!existing || existing.examId !== examId) {
        return reply
          .code(404)
          .send(buildErrorResponse(request.id, "RESOURCE_NOT_FOUND"));
      }
      if (existing.revokedAt !== null) {
        return reply
          .code(409)
          .send(buildErrorResponse(request.id, "RESOURCE_CONFLICT"));
      }

      const revoked = await executeInTransaction(fastify.db, async (tx) => {
        const updated = await createAdmissionCredentialRepo(tx).revokeById(
          ctx,
          credentialId,
          fastify.now(),
        );
        if (!updated) return null;
        await recordAtomicHttpAudit(tx, request, ctx, {
          action: AuditAction.AdmissionCredentialRevoke,
          targetType: "admission_credential",
          targetId: credentialId,
          metadata: {
            examId,
            rosterEntryId: updated.rosterEntryId,
            credentialId,
          },
        });
        return updated;
      });
      if (!revoked) {
        return reply
          .code(409)
          .send(buildErrorResponse(request.id, "RESOURCE_CONFLICT"));
      }
      return reply.code(200).send({ revoked: true as const, id: credentialId });
    },
  );

  fastify.delete(
    "/exams/:examId/admission-sessions/:sessionId",
    {
      preHandler: [
        fastify.authenticate,
        fastify.requireScopedCapability(
          Permission.ExamAdmissionSessionRevoke,
          "exam",
          "examId",
        ),
      ],
      schema: {
        params: sessionParamsSchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: revokedResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    /**
     * Revoke an admission session — the explicit C2 command "revoke the
     * current answering authorization": the candidate's protected access is
     * blocked, but this is NOT a submission (the attempt keeps in_progress,
     * its confirmed answers and its original deadline; continuing requires
     * the W3 reissue flow, ending early goes through force-submit). Not
     * gated by the product ceiling.
     */
    async (request, reply) => {
      const ctx = ensureTargetOrg(getRequestContext(request));
      const { examId, sessionId } = request.params as {
        examId: string;
        sessionId: string;
      };

      const sessionRepo = createAdmissionSessionRepo(fastify.db);
      const existing = await sessionRepo.findById(ctx, sessionId);
      if (!existing || existing.examId !== examId) {
        return reply
          .code(404)
          .send(buildErrorResponse(request.id, "RESOURCE_NOT_FOUND"));
      }
      if (existing.revokedAt !== null) {
        return reply
          .code(409)
          .send(buildErrorResponse(request.id, "RESOURCE_CONFLICT"));
      }

      const revoked = await executeInTransaction(fastify.db, async (tx) => {
        const updated = await createAdmissionSessionRepo(tx).revokeById(
          ctx,
          sessionId,
          fastify.now(),
        );
        if (!updated) return null;
        await recordAtomicHttpAudit(tx, request, ctx, {
          action: AuditAction.AdmissionSessionRevoke,
          targetType: "admission_session",
          targetId: sessionId,
          metadata: { examId, sessionId },
        });
        return updated;
      });
      if (!revoked) {
        return reply
          .code(409)
          .send(buildErrorResponse(request.id, "RESOURCE_CONFLICT"));
      }
      return reply.code(200).send({ revoked: true as const, id: sessionId });
    },
  );
};

export default admissionRosterRoutes;
