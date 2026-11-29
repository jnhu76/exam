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
import { createAdmissionRecoveryRepo } from "@exam/db/repository/admissionRecoveryRepo";
import {
  ConflictError,
  ExamUpdateNotAllowedError,
  ValidationError,
  normalizeRosterRegistrationKey,
  validateRosterSnapshot,
} from "@exam/domain";
import {
  assertRosterEnablementOnFrozenSnapshot,
  cancelActiveAdmission,
  findRosterAttachmentViolations,
} from "@exam/exam-engine";
import { createExamRepo } from "@exam/db/repository/examRepo";
import { createExamAdmissionRepo } from "@exam/db/repository/examAdmissionRepo";
import { reconcileExamForMutation } from "./reconciliation.js";
import { createExamRepoAdapter } from "../adapters/repoAdapters.js";
import { createExamAdmissionRepoAdapter } from "../adapters/repoAdapters.js";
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
const recoveryRequestParamsSchema = z.object({
  examId: z.string().uuid(),
  requestId: z.string().uuid(),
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
          const repo = createExamRosterRepo(tx);
          const created = await repo.registerEntry(ctx, {
            examId,
            registrationKey,
            snapshot,
            now: fastify.now(),
          });
          // ADR-030 D3: registration materializes the account-less profile
          // in the SAME transaction ("registration or first redemption,
          // whichever is earlier"). The repo's materializeProfile is the
          // single roster-profile write path (source='roster' constant).
          await repo.materializeProfile(ctx, {
            rosterEntryId: created.id,
            now: fastify.now(),
          });
          const materialized = await repo.findById(ctx, created.id);
          return materialized ?? created;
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
     *
     * ADR-030 D3 "主动撤销" S2: when the candidate is QUEUED (an unconsumed
     * membership row exists), the SAME transaction also puts that membership
     * into its cancel/terminate terminal state — the row stays as history,
     * is never admitted/consumed afterwards, and stops counting ahead. S1
     * (no membership) and S3 (already consumed) are natural no-ops; the
     * admission termination rides the SAME audit row's metadata
     * (terminatedAdmissionId) because it is one command, one transaction
     * (B1 command-level closure).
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
        // D3 S2: terminate the candidate's unconsumed membership in the same
        // transaction. No-ops for S1/S3 (see the doclet above).
        const terminated = await cancelActiveAdmission(
          {
            repo: createExamAdmissionRepoAdapter(
              createExamAdmissionRepo(tx),
              ctx,
            ),
          },
          {
            organizationId: ctx.organizationId,
            examId,
            candidateId: updated.candidateProfileId,
            canceledAt: fastify.now(),
          },
        );
        await recordAtomicHttpAudit(tx, request, ctx, {
          action: AuditAction.AdmissionSessionRevoke,
          targetType: "admission_session",
          targetId: sessionId,
          metadata: {
            examId,
            sessionId,
            terminatedAdmissionId: terminated?.id ?? null,
          },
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

  fastify.post(
    "/exams/:examId/admission-sessions/recovery-requests/:requestId/approve",
    {
      preHandler: [
        fastify.authenticate,
        fastify.requireScopedCapability(
          Permission.ExamAdmissionSessionReissue,
          "exam",
          "examId",
        ),
      ],
      schema: {
        params: recoveryRequestParamsSchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: z.object({
            approved: z.literal(true),
            requestId: z.string().uuid(),
          }),
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    /**
     * Staff approval of a recovery request (ADR-030 D3 `session.reissue`,
     * #645). This is the OPERATOR half only: it revokes the previous
     * admission session(s) and marks the pending delivery approved. The new
     * session token is minted later on the new device's `recovery-claim`
     * (cookie-only) — this route NEVER creates a session or sets a session
     * cookie, so the operator console can never receive the token.
     */
    async (request, reply) => {
      const ctx = ensureTargetOrg(getRequestContext(request));
      const { examId, requestId } = request.params as {
        examId: string;
        requestId: string;
      };
      const now = fastify.now();

      let result: "approved" | "missing" | "conflict";
      try {
        result = await executeInTransaction(fastify.db, async (tx) => {
          const recoveryRepo = createAdmissionRecoveryRepo(tx);
          const pending = await recoveryRepo.findByIdForUpdate(
            ctx,
            examId,
            requestId,
          );
          if (!pending) return "missing" as const;
          if (
            pending.approvedAt !== null ||
            pending.consumedAt !== null ||
            pending.expiresAt.getTime() <= now.getTime()
          ) {
            throw new ConflictError("recovery request is no longer approvable");
          }
          // C2: revoke the old device's admission authorization(s) in the
          // same transaction that approves the replacement delivery. The
          // attempt (if any) is untouched — session revocation is not a
          // submission.
          await createAdmissionSessionRepo(tx).revokeActiveForCandidateExam(
            ctx,
            examId,
            pending.candidateProfileId,
            now,
          );
          const approved = await recoveryRepo.approve(ctx, {
            examId,
            requestId,
            approvedBy: ctx.actorId,
            now,
          });
          if (!approved) {
            throw new ConflictError("recovery request is no longer approvable");
          }
          await recordAtomicHttpAudit(tx, request, ctx, {
            action: AuditAction.AdmissionSessionReissue,
            targetType: "admission_session",
            targetId: approved.previousSessionId,
            metadata: {
              examId,
              recoveryRequestId: requestId,
              candidateProfileId: approved.candidateProfileId,
              previousSessionId: approved.previousSessionId,
            },
          });
          return "approved" as const;
        });
      } catch (err) {
        if (err instanceof ConflictError) {
          result = "conflict";
        } else {
          throw err;
        }
      }
      if (result === "missing") {
        return reply
          .code(404)
          .send(buildErrorResponse(request.id, "RESOURCE_NOT_FOUND"));
      }
      if (result === "conflict") {
        return reply
          .code(409)
          .send(buildErrorResponse(request.id, "RESOURCE_CONFLICT"));
      }
      return reply.code(200).send({ approved: true as const, requestId });
    },
  );

  fastify.post(
    "/exams/:examId/roster-admission/enable",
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
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: z.object({
            examId: z.string().uuid(),
            requireRosterAdmission: z.literal(true),
          }),
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    /**
     * Enable roster admission on ONE exam (ADR-030 D3/D7, Owner ruling 3) —
     * the REVERSE enablement order: "enable roster on an already published
     * paper". The Q4-d attachment-free rule is judged here against the
     * exam's ALREADY-FROZEN question snapshot (the forward order is judged
     * inside publishExam against the material being frozen); either order
     * names the offending questions on rejection.
     *
     * The command is guarded by the deployment ceiling
     * (assertRosterAdmissionCapability) — a default deployment cannot enable
     * roster admission on any exam. Draft exams set the flag through the
     * ordinary PATCH /exams/:id (controlFlags merge); this command exists
     * because published exams freeze controlFlags (schedule-only PATCH).
     *
     * Idempotent: enabling an already-roster exam is a 200 no-op. Once set,
     * the flag is NOT retractable on a published exam (controlFlags are
     * frozen post-publish; turning roster off would strand already-issued
     * credentials — a future disable command belongs with R2 planning).
     */
    async (request, reply) => {
      const ctx = ensureTargetOrg(getRequestContext(request));
      const { examId } = request.params as { examId: string };
      assertRosterAdmissionCapability();

      const result = await executeInTransaction(fastify.db, async (tx) => {
        const repo = createExamRepo(tx);
        const existing = (await repo.findByIdForUpdate(ctx, examId)) as
          | import("@exam/domain").Exam
          | null;
        if (!existing) return null;

        const reconciled = await reconcileExamForMutation(
          createExamRepoAdapter(repo, ctx),
          examId,
          fastify.now(),
        );
        const exam = reconciled?.exam ?? existing;
        // A published exam whose window opened reconciles to `open` —
        // that is still the same frozen paper; roster enablement is legal
        // on both (the frozen controlFlags/snapshot are identical).
        if (
          exam.status !== "published" &&
          exam.status !== "open" &&
          exam.status !== "draft"
        ) {
          throw new ExamUpdateNotAllowedError();
        }
        if (exam.controlFlags.requireRosterAdmission) {
          return { exam, alreadyEnabled: true };
        }
        // Q4-d reverse order: judge the FROZEN snapshot (published) — for a
        // draft the publish gate owns the material check, but judging here
        // too keeps the command's contract uniform across statuses. The
        // offending question ids ride the details channel (the top-level
        // message is the fixed registry text for the code).
        const attachmentViolations = findRosterAttachmentViolations(
          exam.questionSnapshot,
        );
        if (attachmentViolations.length > 0) {
          throw new ValidationError(
            "roster admission requires an attachment-free paper",
            { questions: attachmentViolations },
          );
        }
        const updated = (await repo.update(ctx, examId, {
          controlFlags: {
            ...exam.controlFlags,
            requireRosterAdmission: true,
          },
        })) as import("@exam/domain").Exam;
        return { exam: updated, alreadyEnabled: false };
      });
      if (!result) {
        return reply
          .code(404)
          .send(buildErrorResponse(request.id, "RESOURCE_NOT_FOUND"));
      }
      if (!result.alreadyEnabled) {
        // best-effort command record under the exam-update action (the
        // enablement mutates the exam row's frozen-policy flag; the audit
        // envelope carries the changed field, matching PATCH /exams/:id).
        recordBestEffortAudit(fastify, request, ctx, {
          action: AuditAction.ExamUpdate,
          targetType: "exam",
          targetId: examId,
          metadata: { changedFields: ["controlFlags.requireRosterAdmission"] },
        });
      }
      return reply.code(200).send({
        examId,
        requireRosterAdmission: true as const,
      });
    },
  );
};

export default admissionRosterRoutes;
