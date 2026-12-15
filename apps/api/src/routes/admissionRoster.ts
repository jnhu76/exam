import { FastifyPluginAsync } from "fastify";
import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  AdmissionConsoleCredentialListSchema,
  AdmissionConsoleLeaseListSchema,
  AdmissionConsoleRosterListSchema,
  AdmissionConsoleSessionListSchema,
  AdmissionRecoveryApproveRequestSchema,
  AdmissionRecoveryHandoffConfirmRequestSchema,
  AdmissionRecoveryHandoffProposeRequestSchema,
  AdmissionRecoveryHandoffProposeResponseSchema,
  ErrorResponseSchema,
  IssueAdmissionCredentialRequestSchema,
  IssuedAdmissionCredentialSchema,
  RegisterRosterEntryRequestSchema,
  RosterEntrySchema,
  UpdateRosterEntryRequestSchema,
} from "@exam/contracts";
import { Permission, AuditAction } from "@exam/authz";
import { generateToken, hashToken } from "@exam/auth/tokens";
import { executeInTransaction, hasPostgresErrorCode } from "@exam/db/types";
import { createExamRosterRepo } from "@exam/db/repository/examRosterRepo";
import { createAdmissionCredentialRepo } from "@exam/db/repository/admissionCredentialRepo";
import {
  createAdmissionSessionRepo,
  type AdmissionSessionRow,
} from "@exam/db/repository/admissionSessionRepo";
import { createAdmissionRecoveryRepo } from "@exam/db/repository/admissionRecoveryRepo";
import { createExternalIssuerRepo } from "@exam/db/repository/externalIssuerRepo";
import { createExternalExamBindingRepo } from "@exam/db/repository/externalExamBindingRepo";
import { createExternalIdentityBindingRepo } from "@exam/db/repository/externalIdentityBindingRepo";
import {
  candidateShortCode,
  ConflictError,
  ExamUpdateNotAllowedError,
  ValidationError,
  isTerminalAttemptStatus,
  normalizeRosterRegistrationKey,
  validateRosterSnapshot,
  type Exam,
  type ExamAttempt,
} from "@exam/domain";
import {
  cancelActiveAdmission,
  findRosterAttachmentViolations,
} from "@exam/exam-engine";
import { createExamRepo } from "@exam/db/repository/examRepo";
import { createExamAdmissionRepo } from "@exam/db/repository/examAdmissionRepo";
import { createAttemptRepo } from "@exam/db/repository/attemptRepo";
import { createCandidateRepo } from "@exam/db/repository/candidateRepo";
import { createAttemptLeaseRepo } from "@exam/db/repository/attemptLeaseRepo";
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
import {
  assertProvisionalAdmissionCapability,
  assertRosterAdmissionCapability,
} from "../product/admissionCapabilityGuard.js";
import { admissionSessionExpiry } from "../lib/examSessionPolicy.js";
import { assertProvisionalAdmissionCleared } from "../lib/admissionClearance.js";

/**
 * Staff-side admission commands (ADR-030 D3 / ADR-031 D2.3, #645).
 *
 * Operator command surface: roster register / key correction / revocation,
 * roster and provisional credential issue / revocation, admission-session
 * revocation, and the staff approval leg of session reissue
 * (recovery-request approval — the candidate-side request/claim delivery
 * lives in admissionRecovery.ts). Registration materializes the account-less
 * candidate profile and backfills `candidate_profile_id` on the roster row.
 *
 * Whether a DEPLOYMENT exposes an admission mode is decided by the product
 * ceiling (R2), not by this module: the capability ids are REGISTERED
 * (EXSEM-19) and the bootstrap append channel gates new entry.
 *
 * Authorization: exam-scoped capabilities (Admin-only first round), resolved
 * through the exam resolver under the org anchor. New-commitment commands are
 * additionally gated by the deployment product ceiling: roster register and
 * roster credential issue by `assertRosterAdmissionCapability`; provisional
 * credential issue independently by `assertProvisionalAdmissionCapability`
 * (appending only `admission.provisional` suffices). Corrections and
 * revocations stay available when the ceiling has admission disabled (R2
 * keeps the shutdown path open).
 */

const examIdParam = z.string().uuid();

const examIdParamsSchema = z.object({ examId: examIdParam });
const rosterEntryParamsSchema = z.object({
  examId: examIdParam,
  entryId: z.string().uuid(),
});
const credentialParamsSchema = z.object({
  examId: examIdParam,
  credentialId: z.string().uuid(),
});
const sessionParamsSchema = z.object({
  examId: examIdParam,
  sessionId: z.string().uuid(),
});
const recoveryRequestParamsSchema = z.object({
  examId: examIdParam,
  requestId: z.string().uuid(),
});

/**
 * One-time federated handoff code (ADR-031 D7.1 :1463-1466): 16 Crockford
 * base32 characters (~80 bit). The alphabet has 32 letters and a byte has
 * 256 = 8 x 32 values, so `byte % 32` is EXACTLY uniform — no rejection
 * sampling (any rejected residue class would shrink that class's preimage
 * count and bias the alphabet). The raw code is returned to the proposing
 * operator ONCE and only its SHA-256 hex digest is persisted (D7.1/P4,
 * same digest convention as admission tokens).
 */
const HANDOFF_CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const HANDOFF_REQUEST_TTL_MS = 5 * 60_000;

function generateHandoffCode(): string {
  const bytes = randomBytes(16);
  let code = "";
  for (const byte of bytes) {
    code += HANDOFF_CODE_ALPHABET[byte % 32]!;
  }
  return code;
}

const cookieAuth = [{ cookieAuth: [] }] as const;

const revokedResponseSchema = z.object({
  revoked: z.literal(true),
  id: z.string().uuid(),
});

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

type CredentialStatus = "issued" | "consumed" | "revoked" | "expired";
type SessionStatus = "active" | "revoked" | "expired" | "ended";

/** Derived credential state (revoked > consumed > expired > issued). */
function credentialStatus(
  row: {
    revokedAt: Date | null;
    consumedAt: Date | null;
    expiresAt: Date;
  },
  now: Date,
): CredentialStatus {
  if (row.revokedAt !== null) return "revoked";
  if (row.consumedAt !== null) return "consumed";
  if (row.expiresAt.getTime() <= now.getTime()) return "expired";
  return "issued";
}

/**
 * Derived session state. `ended` covers a terminal bound attempt (and a
 * bound id with no readable attempt); an in-flight bound attempt follows the
 * attempt deadline, exactly like ExamSessionPolicy. `expired` is the natural
 * end of an unbound/terminal session past expiresAt.
 */
function sessionStatus(
  row: AdmissionSessionRow,
  attemptById: ReadonlyMap<string, ExamAttempt>,
  now: Date,
): SessionStatus {
  if (row.revokedAt !== null) return "revoked";
  if (row.boundAttemptId !== null) {
    const attempt = attemptById.get(row.boundAttemptId);
    if (!attempt) return "ended";
    if (isTerminalAttemptStatus(attempt.status)) return "ended";
    if (
      attempt.deadlineAt != null &&
      attempt.deadlineAt.getTime() <= now.getTime()
    ) {
      return "expired";
    }
    return "active";
  }
  if (row.expiresAt.getTime() <= now.getTime()) return "expired";
  return "active";
}

const admissionRosterRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.post(
    "/exams/:examId/roster",
    {
      preHandler: [
        fastify.authenticateAccount,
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
        if (hasPostgresErrorCode(err, "23505")) {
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
        fastify.authenticateAccount,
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
        if (hasPostgresErrorCode(err, "23505")) {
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
        fastify.authenticateAccount,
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
        fastify.authenticateAccount,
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
     * Issue a single-exam high-entropy admission credential on one of two
     * provenance branches (ADR-031 D2.3):
     *
     * - roster form (`rosterEntryId` + operationId + ttlSeconds): the S4-c
     *   command, unchanged — ceiling, roster-row existence/ownership and
     *   revoked state;
     * - provisional form (`kind: 'provisional'` + operationId + ttlSeconds):
     *   an unrostered ticket for exams that do NOT require roster admission,
     *   allowed only on published/open papers and only while the deployment
     *   ceiling admits `admission.provisional`; the ticket may not outlive
     *   the admission-session entry window.
     *
     * Only the SHA-256 digest is persisted (tokens.ts pattern); the RAW
     * token appears exactly once, in THIS response, and never again — an
     * idempotent replay (same operationId) returns the same credential with
     * token: null. The operation identity is deployment-wide, so a replay
     * that disagrees on the exam or the provenance shape is a same-shape
     * conflict, never a cross-exam/cross-form credential leak. The audit row
     * carries no token material.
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
      const { operationId, ttlSeconds } = parsed.data;
      const now = fastify.now();
      const expiresAt = new Date(now.getTime() + ttlSeconds * 1_000);

      let rosterEntryId: string | null;
      if ("kind" in parsed.data) {
        assertProvisionalAdmissionCapability();
        const exam = (await createExamRepo(fastify.db).findById(
          ctx,
          examId,
        )) as Exam | null;
        if (!exam) {
          return reply
            .code(404)
            .send(buildErrorResponse(request.id, "RESOURCE_NOT_FOUND"));
        }
        if (exam.status !== "published" && exam.status !== "open") {
          return reply
            .code(409)
            .send(buildErrorResponse(request.id, "RESOURCE_CONFLICT"));
        }
        if (exam.controlFlags.requireRosterAdmission) {
          // Provisional tickets belong to non-roster exams only (D2.5).
          return reply
            .code(409)
            .send(buildErrorResponse(request.id, "RESOURCE_CONFLICT"));
        }
        if (expiresAt.getTime() > admissionSessionExpiry(exam, now).getTime()) {
          // A ticket must not outlive the window in which it can be
          // redeemed into a session.
          return reply
            .code(409)
            .send(buildErrorResponse(request.id, "RESOURCE_CONFLICT"));
        }
        rosterEntryId = null;
      } else {
        assertRosterAdmissionCapability();
        const entry = await createExamRosterRepo(fastify.db).findById(
          ctx,
          parsed.data.rosterEntryId,
        );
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
        rosterEntryId = entry.id;
      }
      const issued = await executeInTransaction(fastify.db, async (tx) => {
        const rawToken = generateToken();
        const result = await createAdmissionCredentialRepo(tx).issue(ctx, {
          examId,
          rosterEntryId,
          tokenDigest: hashToken(rawToken),
          issuedAt: now,
          expiresAt,
          issuedBy: ctx.actorId,
          operationId,
        });
        // D2.3: the deployment-wide operation identity must agree with THIS
        // command's exam and provenance SHAPE (`roster_entry_id` null vs
        // non-null). The roster row itself is not part of the identity: a
        // same-exam, same-shape retry returns the winner row with token null,
        // matching the baseline roster behavior. A disagreeing retry is a
        // same-shape conflict — the winner row (and its token) is never
        // revealed to the loser.
        if (
          !result.newlyIssued &&
          (result.row.examId !== examId ||
            (result.row.rosterEntryId === null) !== (rosterEntryId === null))
        ) {
          return { conflict: true as const };
        }
        await recordAtomicHttpAudit(tx, request, ctx, {
          action: AuditAction.AdmissionCredentialIssue,
          targetType: "admission_credential",
          targetId: result.row.id,
          metadata: {
            examId,
            rosterEntryId: result.row.rosterEntryId,
            credentialId: result.row.id,
            operationId,
            newlyIssued: result.newlyIssued,
            credentialKind: result.row.kind,
          },
        });
        return {
          conflict: false as const,
          row: result.row,
          newlyIssued: result.newlyIssued,
          rawToken,
        };
      });
      if (issued.conflict) {
        return reply
          .code(409)
          .send(buildErrorResponse(request.id, "RESOURCE_CONFLICT"));
      }

      return reply.code(201).send({
        credentialId: issued.row.id,
        examId: issued.row.examId,
        rosterEntryId: issued.row.rosterEntryId,
        expiresAt: issued.row.expiresAt.toISOString(),
        token: issued.newlyIssued ? issued.rawToken : null,
        newlyIssued: issued.newlyIssued,
      });
    },
  );

  fastify.delete(
    "/exams/:examId/admission-credentials/:credentialId",
    {
      preHandler: [
        fastify.authenticateAccount,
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
      if (existing.revokedAt !== null || existing.consumedAt !== null) {
        // D2.2: revocation only blocks UNREDEEMED tickets. A consumed row is
        // already spent; it must never be stamped revoked by a late command.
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
            credentialKind: updated.kind,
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
        fastify.authenticateAccount,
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
            credentialKind: updated.kind,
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
        fastify.authenticateAccount,
        fastify.requireScopedCapability(
          Permission.ExamAdmissionSessionReissue,
          "exam",
          "examId",
        ),
      ],
      schema: {
        params: recoveryRequestParamsSchema,
        body: AdmissionRecoveryApproveRequestSchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: z.object({
            approved: z.literal(true),
            requestId: z.string().uuid(),
          }),
          400: ErrorResponseSchema,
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
      const parsed = AdmissionRecoveryApproveRequestSchema.safeParse(
        request.body,
      );
      if (!parsed.success) {
        return reply
          .code(400)
          .send(buildValidationErrorResponse(request.id, parsed.error));
      }
      const { verificationBasis } = parsed.data;
      const now = fastify.now();

      let result: "approved" | "missing" | "conflict";
      try {
        result = await executeInTransaction(
          fastify.db,
          async (tx) => {
            const recoveryRepo = createAdmissionRecoveryRepo(tx);
            // Unanchored preview to learn the binding; the resource locks and
            // the request CAS below re-check every fact (D2.7 step 2).
            const preview = await recoveryRepo.findByIdUnanchored(requestId);
            if (
              !preview ||
              preview.organizationId !== ctx.organizationId ||
              preview.examId !== examId
            ) {
              return "missing" as const;
            }
            // FAMILY FENCE (D7.1 :1487-1489): `requested_by` marks a federated
            // handoff proposal, which is confirmed by a DIFFERENT account on
            // /confirm — never approved here, not even by the proposer. The
            // device-initiated D2.7 families (requested_by NULL) are the only
            // rows this command approves; the mirror guard lives on /confirm
            // (requested_by NULL → missing).
            if (preview.requestedBy !== null) {
              throw new ConflictError(
                "federated handoff requests are confirmed, not approved",
              );
            }
            // A request row without a bound candidate/session has no session
            // to revoke or audit, so it is rejected in the SAME conflict
            // condition (same-shape 409, never a 500) and the nullable
            // columns narrow to strings below.
            if (
              preview.approvedAt !== null ||
              preview.consumedAt !== null ||
              preview.expiresAt.getTime() <= now.getTime() ||
              preview.candidateProfileId === null ||
              preview.previousSessionId === null
            ) {
              throw new ConflictError(
                "recovery request is no longer approvable",
              );
            }
            const candidateProfileId = preview.candidateProfileId;
            const previousSessionId = preview.previousSessionId;
            const isProvisional = preview.rosterEntryId === null;

            const sessionRepo = createAdmissionSessionRepo(tx);
            if (isProvisional) {
              // ADR-031 D7 unified order (D2.7 provisional approval):
              //   exam row -> candidate profile -> session -> request CAS.
              // The roster reissue is NOT in this table and keeps its as-built
              // shape (no exam-row lock), avoiding the roster-row reverse edge.
              const examRow = await createExamRepo(tx).findByIdForUpdate(
                ctx,
                examId,
              );
              if (!examRow) {
                throw new ConflictError("exam is no longer available");
              }
              const exam = examRow as unknown as Exam;
              if (exam.status === "canceled" || exam.status === "archived") {
                throw new ConflictError(
                  "exam no longer admits provisional entry",
                );
              }
              const profile = await createCandidateRepo(tx).findByIdForUpdate(
                ctx,
                candidateProfileId,
              );
              if (!profile) {
                throw new ConflictError(
                  "candidate profile is no longer available",
                );
              }
              const previous = await sessionRepo.findByIdForUpdate(
                ctx,
                previousSessionId,
              );
              if (!previous || previous.examId !== examId) {
                throw new ConflictError(
                  "previous session does not belong to exam",
                );
              }
              // INVARIANT (ADR-031 D1): this arm re-judges the PROVISIONAL
              // ticket chain, so the previous session must carry its
              // credential origin; a federated-origin session (launch_grant_id
              // set) has no granting credential and is refused the same way
              // until the D7.1 federated approve branch lands.
              const previousCredentialId = previous.createdByCredentialId;
              if (previousCredentialId === null) {
                throw new ConflictError("granting credential is unavailable");
              }
              const credential = await createAdmissionCredentialRepo(
                tx,
              ).findById(ctx, previousCredentialId);
              if (!credential) {
                throw new ConflictError("granting credential is unavailable");
              }
              // D2.7: the request's session must have been granted by a
              // PROVISIONAL ticket, and enabling roster admission after the
              // request is a lock-under refusal (never a stale approval).
              if (credential.rosterEntryId !== null) {
                throw new ConflictError(
                  "previous session was not granted by a provisional ticket",
                );
              }
              if (exam.controlFlags.requireRosterAdmission) {
                throw new ConflictError(
                  "exam no longer admits provisional reissue",
                );
              }
            }

            // Re-lock the request after the resource locks and re-check it: the
            // row is the authority for what is being approved.
            const pending = await recoveryRepo.findByIdForUpdate(
              ctx,
              examId,
              requestId,
            );
            if (!pending) return "missing" as const;
            if (
              pending.approvedAt !== null ||
              pending.consumedAt !== null ||
              pending.expiresAt.getTime() <= now.getTime() ||
              pending.candidateProfileId !== candidateProfileId ||
              pending.previousSessionId !== previousSessionId
            ) {
              throw new ConflictError(
                "recovery request is no longer approvable",
              );
            }

            // C2: revoke the old device's admission authorization(s) in the
            // same transaction that approves the replacement delivery. The
            // attempt (if any) is untouched — session revocation is not a
            // submission. "Revoke first, approve second" (D2.7).
            await sessionRepo.revokeActiveForCandidateExam(
              ctx,
              examId,
              candidateProfileId,
              now,
            );
            const approved = await recoveryRepo.approve(ctx, {
              examId,
              requestId,
              approvedBy: ctx.actorId,
              now,
              verificationBasis,
            });
            if (!approved) {
              throw new ConflictError(
                "recovery request is no longer approvable",
              );
            }
            await recordAtomicHttpAudit(tx, request, ctx, {
              action: AuditAction.AdmissionSessionReissue,
              targetType: "admission_session",
              targetId: previousSessionId,
              metadata: {
                examId,
                recoveryRequestId: requestId,
                candidateProfileId,
                previousSessionId,
                credentialKind: isProvisional ? "provisional" : "roster",
                verificationBasis,
              },
            });
            return "approved" as const;
          },
          { isolationLevel: "read committed" },
        );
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
    "/exams/:examId/admission-sessions/recovery-handoffs",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireScopedCapability(
          Permission.ExamAdmissionSessionReissue,
          "exam",
          "examId",
        ),
      ],
      schema: {
        params: examIdParamsSchema,
        body: AdmissionRecoveryHandoffProposeRequestSchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          201: AdmissionRecoveryHandoffProposeResponseSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    /**
     * Federated offline recovery, step 1 — PROPOSE (ADR-031 D7.1 :1456-1462).
     * The operator pins the console-selected federated session and its
     * candidate; the server mints the one-time handoff code, persists ONLY
     * its digest, records the proposer in `requested_by`, and returns the
     * plaintext exactly once for the face-to-face handoff. The REVIEW and
     * the CLAIM are separate commands (another account; the candidate's new
     * device) — this route never approves or mints a session.
     */
    async (request, reply) => {
      const ctx = ensureTargetOrg(getRequestContext(request));
      const { examId } = request.params as { examId: string };
      const parsed = AdmissionRecoveryHandoffProposeRequestSchema.safeParse(
        request.body,
      );
      if (!parsed.success) {
        return reply
          .code(400)
          .send(buildValidationErrorResponse(request.id, parsed.error));
      }
      const { candidateProfileId, sessionId, verificationBasis } = parsed.data;
      const now = fastify.now();

      const examRow = await createExamRepo(fastify.db).findById(ctx, examId);
      if (!examRow) {
        return reply
          .code(404)
          .send(buildErrorResponse(request.id, "RESOURCE_NOT_FOUND"));
      }
      // The proposal's locators must address a real FEDERATED session of
      // THIS exam and candidate; anything else is the same generic
      // not-found (the operator console only offers real rows, so no extra
      // oracle is needed). INVARIANT (D7.1): handoff rows exist only over
      // launch-grant-carrying sessions — a credential- or roster-origin
      // session would make the row approvable through the D2.7 /approve
      // arm by the proposer's own account, bypassing the reviewer
      // separation; confirm and the federated claim re-check this same
      // origin under their locks.
      const session = await createAdmissionSessionRepo(fastify.db).findById(
        ctx,
        sessionId,
      );
      if (
        !session ||
        session.examId !== examId ||
        session.candidateProfileId !== candidateProfileId ||
        session.launchGrantId === null
      ) {
        return reply
          .code(404)
          .send(buildErrorResponse(request.id, "RESOURCE_NOT_FOUND"));
      }

      const handoffCode = generateHandoffCode();
      const created = await executeInTransaction(
        fastify.db,
        async (tx) => {
          const row = await createAdmissionRecoveryRepo(tx).create(ctx, {
            id: randomUUID(),
            examId,
            rosterEntryId: null,
            candidateProfileId,
            previousSessionId: sessionId,
            deviceTokenDigest: null,
            requestedBy: ctx.actorId,
            handoffCodeDigest: hashToken(handoffCode),
            now,
            expiresAt: new Date(now.getTime() + HANDOFF_REQUEST_TTL_MS),
          });
          await recordAtomicHttpAudit(tx, request, ctx, {
            action: AuditAction.AdmissionSessionRecoverPropose,
            targetType: "admission_session_recovery_request",
            targetId: row.id,
            metadata: {
              examId,
              recoveryRequestId: row.id,
              requestedBy: ctx.actorId,
              verificationBasis,
            },
          });
          return row;
        },
        { isolationLevel: "read committed" },
      );
      return reply.code(201).send({
        requestId: created.id,
        expiresAt: created.expiresAt.toISOString(),
        handoffCode,
      });
    },
  );

  fastify.post(
    "/exams/:examId/admission-sessions/recovery-requests/:requestId/confirm",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireScopedCapability(
          Permission.ExamAdmissionSessionReissueApprove,
          "exam",
          "examId",
        ),
      ],
      schema: {
        params: recoveryRequestParamsSchema,
        body: AdmissionRecoveryHandoffConfirmRequestSchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: z.object({
            approved: z.literal(true),
            requestId: z.string().uuid(),
          }),
          400: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    /**
     * Federated offline recovery, step 3 — CONFIRM (ADR-031 D7.1
     * :1467-1476). A DIFFERENT account (the reviewer is resolved from the
     * authenticated context, never a request field) re-judges the kill
     * switches under the D7 unified lock order — exam row → issuer → exam
     * binding → identity binding → candidate profile → session(s) — and,
     * when every re-check holds, revokes the candidate's sessions for the
     * exam and approves the request IN THE SAME transaction. READ COMMITTED
     * keeps a disable/revoke committed between approval and claim visible to
     * the claim's own re-check (D2.7 approve precedent :1014).
     */
    async (request, reply) => {
      const ctx = ensureTargetOrg(getRequestContext(request));
      const { examId, requestId } = request.params as {
        examId: string;
        requestId: string;
      };
      const parsed = AdmissionRecoveryHandoffConfirmRequestSchema.safeParse(
        request.body,
      );
      if (!parsed.success) {
        return reply
          .code(400)
          .send(buildValidationErrorResponse(request.id, parsed.error));
      }
      const { verificationBasis } = parsed.data;
      const now = fastify.now();

      let result: "approved" | "missing" | "forbidden" | "conflict";
      try {
        result = await executeInTransaction(
          fastify.db,
          async (tx) => {
            const recoveryRepo = createAdmissionRecoveryRepo(tx);
            const preview = await recoveryRepo.findByIdUnanchored(requestId);
            if (
              !preview ||
              preview.organizationId !== ctx.organizationId ||
              preview.examId !== examId ||
              // Only a federated handoff proposal is confirmable here; the
              // D2.7 provisional/roster approvals live on the /approve route.
              preview.requestedBy === null
            ) {
              return "missing" as const;
            }
            // The reviewer is the authenticated caller and must differ from
            // the proposer (D7.1 :1487-1488) — no request field can select
            // the reviewer.
            if (preview.requestedBy === ctx.actorId) {
              return "forbidden" as const;
            }

            // D7 unified order, step 1: the exam row is the first lock and
            // the exam-state re-check rides under it.
            const examRow = await createExamRepo(tx).findByIdForUpdate(
              ctx,
              examId,
            );
            if (!examRow) {
              throw new ConflictError("exam is no longer available");
            }
            const exam = examRow as unknown as Exam;
            if (exam.status === "canceled" || exam.status === "archived") {
              throw new ConflictError("exam no longer admits reissue");
            }
            if (exam.controlFlags.requireRosterAdmission) {
              throw new ConflictError("exam no longer admits reissue");
            }

            const candidateProfileId = preview.candidateProfileId;
            const previousSessionId = preview.previousSessionId;
            if (candidateProfileId === null || previousSessionId === null) {
              throw new ConflictError(
                "recovery request is no longer confirmable",
              );
            }

            // Federated origin chain: grant rows are immutable evidence, so
            // plain reads resolve the identifiers; the LOCKS below follow the
            // D7 order (issuer → exam binding → identity binding → profile →
            // session) and re-read every status under the lock.
            const sessionRepo = createAdmissionSessionRepo(tx);
            const origin = await sessionRepo.findById(ctx, previousSessionId);
            if (
              !origin ||
              origin.examId !== examId ||
              origin.launchGrantId === null
            ) {
              throw new ConflictError(
                "previous session is not a federated session",
              );
            }
            const grantOrigin = await recoveryRepo.findLaunchGrantOrigin(
              ctx,
              origin.launchGrantId,
            );
            if (!grantOrigin) {
              throw new ConflictError("launch grant is unavailable");
            }

            const issuer = await createExternalIssuerRepo(tx).findByIdForUpdate(
              ctx,
              grantOrigin.issuerId,
            );
            if (!issuer || issuer.status !== "enabled") {
              // The D3.3 kill switch is not bypassed by the manual channel.
              throw new ConflictError("issuer is not enabled");
            }

            const examBinding = await createExternalExamBindingRepo(
              tx,
            ).findActiveByIssuerAndExamKey(
              ctx,
              grantOrigin.issuerId,
              grantOrigin.externalExamKey,
            );
            if (!examBinding) {
              throw new ConflictError("exam binding is no longer active");
            }
            const lockedExamBinding = await createExternalExamBindingRepo(
              tx,
            ).findByIdForUpdate(ctx, examBinding.id);
            if (!lockedExamBinding || lockedExamBinding.status !== "active") {
              throw new ConflictError("exam binding is no longer active");
            }

            const identityBinding = await createExternalIdentityBindingRepo(
              tx,
            ).findActiveByIssuerAndProfile(
              ctx,
              grantOrigin.issuerId,
              candidateProfileId,
            );
            if (!identityBinding) {
              throw new ConflictError("identity binding is no longer active");
            }
            const lockedIdentityBinding =
              await createExternalIdentityBindingRepo(tx).findByIdForUpdate(
                ctx,
                identityBinding.id,
              );
            if (
              !lockedIdentityBinding ||
              lockedIdentityBinding.status !== "active"
            ) {
              throw new ConflictError("identity binding is no longer active");
            }

            const profile = await createCandidateRepo(tx).findByIdForUpdate(
              ctx,
              candidateProfileId,
            );
            if (!profile) {
              throw new ConflictError(
                "candidate profile is no longer available",
              );
            }
            const previous = await sessionRepo.findByIdForUpdate(
              ctx,
              previousSessionId,
            );
            if (
              !previous ||
              previous.examId !== examId ||
              previous.launchGrantId === null
            ) {
              throw new ConflictError(
                "previous session is not a federated session",
              );
            }

            // Re-lock the request row and approve it CAS-style; the session
            // revocation lands in the SAME transaction ("revoke first,
            // approve second" — D2.7).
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
              throw new ConflictError(
                "recovery request is no longer confirmable",
              );
            }
            await sessionRepo.revokeActiveForCandidateExam(
              ctx,
              examId,
              candidateProfileId,
              now,
            );
            const approved = await recoveryRepo.approve(ctx, {
              examId,
              requestId,
              approvedBy: ctx.actorId,
              now,
              verificationBasis,
            });
            if (!approved) {
              throw new ConflictError(
                "recovery request is no longer confirmable",
              );
            }
            await recordAtomicHttpAudit(tx, request, ctx, {
              action: AuditAction.AdmissionSessionRecoverApprove,
              targetType: "admission_session_recovery_request",
              targetId: requestId,
              metadata: {
                examId,
                recoveryRequestId: requestId,
                requestedBy: pending.requestedBy ?? ctx.actorId,
                verificationBasis,
              },
            });
            return "approved" as const;
          },
          { isolationLevel: "read committed" },
        );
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
      if (result === "forbidden") {
        return reply
          .code(403)
          .send(buildErrorResponse(request.id, "PERMISSION_DENIED"));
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
        fastify.authenticateAccount,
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
      const now = fastify.now();
      assertRosterAdmissionCapability();

      const result = await executeInTransaction(
        fastify.db,
        async (tx) => {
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
          // ADR-031 D2.5: enabling the roster mechanism on a live paper CLEARS
          // anonymous admission. Any outstanding provisional state would let an
          // unverified candidate enter (redeemable ticket), continue (active
          // session/live attempt) or reissue (approved request) after the
          // declaration; refuse until the operator has cleared it. Naturally
          // ended sessions and expired/consumed tickets do not block. The
          // checks run inside the exam row lock taken above; READ COMMITTED is
          // required so state committed while this transaction waited on that
          // lock is visible (a REPEATABLE READ snapshot taken before the wait
          // would miss it).
          await assertProvisionalAdmissionCleared(tx, ctx, examId, now);
          const updated = (await repo.update(ctx, examId, {
            controlFlags: {
              ...exam.controlFlags,
              requireRosterAdmission: true,
            },
          })) as import("@exam/domain").Exam;
          return { exam: updated, alreadyEnabled: false };
        },
        { isolationLevel: "read committed" },
      );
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

  // ── AdmissionConsole read model (ADR-030 D6, #645) ───────────────────
  //
  // Exam-scoped, Admin-only READ endpoints. They exist so an operator (and
  // E2E) can DISCOVER rosterEntryId / sessionId / lease_generation without
  // remembering ids from earlier command responses. No token or digest is
  // ever projected.

  fastify.get(
    "/exams/:examId/roster",
    {
      preHandler: [
        fastify.authenticateAccount,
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
          200: AdmissionConsoleRosterListSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (request) => {
      const ctx = ensureTargetOrg(getRequestContext(request));
      const { examId } = examIdParamsSchema.parse(request.params);
      const now = fastify.now();
      const [entries, credentials, sessions, attemptRows] = await Promise.all([
        createExamRosterRepo(fastify.db).listByExam(ctx, examId),
        createAdmissionCredentialRepo(fastify.db).listByExam(ctx, examId),
        createAdmissionSessionRepo(fastify.db).listByExam(ctx, examId),
        createAttemptRepo(fastify.db).listByExam(ctx, examId),
      ]);
      const attemptById = new Map<string, ExamAttempt>(
        attemptRows.map((row) => [row.attempt.id, row.attempt as ExamAttempt]),
      );
      const credentialCounts = new Map<
        string,
        {
          total: number;
          issued: number;
          consumed: number;
          revoked: number;
          expired: number;
        }
      >();
      for (const credential of credentials) {
        // Unrostered (provisional) rows do not belong to any roster summary.
        if (credential.rosterEntryId === null) continue;
        const counts = credentialCounts.get(credential.rosterEntryId) ?? {
          total: 0,
          issued: 0,
          consumed: 0,
          revoked: 0,
          expired: 0,
        };
        counts.total += 1;
        counts[credentialStatus(credential, now)] += 1;
        credentialCounts.set(credential.rosterEntryId, counts);
      }
      const sessionCounts = new Map<
        string,
        {
          total: number;
          active: number;
          revoked: number;
          expired: number;
          ended: number;
        }
      >();
      for (const session of sessions) {
        // Unrostered (provisional) sessions do not belong to any roster
        // summary.
        if (session.rosterEntryId === null) continue;
        const counts = sessionCounts.get(session.rosterEntryId) ?? {
          total: 0,
          active: 0,
          revoked: 0,
          expired: 0,
          ended: 0,
        };
        counts.total += 1;
        counts[sessionStatus(session, attemptById, now)] += 1;
        sessionCounts.set(session.rosterEntryId, counts);
      }
      return AdmissionConsoleRosterListSchema.parse(
        entries.map((entry) => ({
          id: entry.id,
          examId: entry.examId,
          registrationKey: entry.registrationKey,
          snapshot: entry.snapshot,
          candidateProfileId: entry.candidateProfileId,
          status: entry.status,
          revokedAt: entry.revokedAt?.toISOString() ?? null,
          createdAt: entry.createdAt.toISOString(),
          credentialSummary: credentialCounts.get(entry.id) ?? {
            total: 0,
            issued: 0,
            consumed: 0,
            revoked: 0,
            expired: 0,
          },
          sessionSummary: sessionCounts.get(entry.id) ?? {
            total: 0,
            active: 0,
            revoked: 0,
            expired: 0,
            ended: 0,
          },
        })),
      );
    },
  );

  fastify.get(
    "/exams/:examId/admission-credentials",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireScopedCapability(
          Permission.ExamAdmissionCredentialRevoke,
          "exam",
          "examId",
        ),
      ],
      schema: {
        params: examIdParamsSchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: AdmissionConsoleCredentialListSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (request) => {
      const ctx = ensureTargetOrg(getRequestContext(request));
      const { examId } = examIdParamsSchema.parse(request.params);
      const now = fastify.now();
      const rows = await createAdmissionCredentialRepo(fastify.db).listByExam(
        ctx,
        examId,
      );
      return AdmissionConsoleCredentialListSchema.parse(
        rows.map((row) => ({
          credentialId: row.id,
          rosterEntryId: row.rosterEntryId,
          source: row.kind,
          status: credentialStatus(row, now),
          issuedAt: row.issuedAt.toISOString(),
          expiresAt: row.expiresAt.toISOString(),
          consumedAt: row.consumedAt?.toISOString() ?? null,
          revokedAt: row.revokedAt?.toISOString() ?? null,
        })),
      );
    },
  );

  fastify.get(
    "/exams/:examId/admission-sessions",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireScopedCapability(
          Permission.ExamAdmissionSessionView,
          "exam",
          "examId",
        ),
      ],
      schema: {
        params: examIdParamsSchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: AdmissionConsoleSessionListSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (request) => {
      const ctx = ensureTargetOrg(getRequestContext(request));
      const { examId } = examIdParamsSchema.parse(request.params);
      const now = fastify.now();
      const [rows, attemptRows] = await Promise.all([
        createAdmissionSessionRepo(fastify.db).listByExam(ctx, examId),
        createAttemptRepo(fastify.db).listByExam(ctx, examId),
      ]);
      const attemptById = new Map<string, ExamAttempt>(
        attemptRows.map((row) => [row.attempt.id, row.attempt as ExamAttempt]),
      );
      return AdmissionConsoleSessionListSchema.parse(
        rows.map((row) => {
          return {
            sessionId: row.id,
            rosterEntryId: row.rosterEntryId,
            candidateProfileId: row.candidateProfileId,
            source: row.kind,
            credentialId: row.createdByCredentialId,
            candidateShortCode: candidateShortCode(
              row.kind,
              row.candidateProfileId,
            ),
            boundAttemptId: row.boundAttemptId,
            status: sessionStatus(row, attemptById, now),
            issuedAt: row.issuedAt.toISOString(),
            expiresAt: row.expiresAt.toISOString(),
            revokedAt: row.revokedAt?.toISOString() ?? null,
          };
        }),
      );
    },
  );

  fastify.get(
    "/exams/:examId/attempt-leases",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireScopedCapability(
          Permission.AttemptDeviceTakeover,
          "exam",
          "examId",
        ),
      ],
      schema: {
        params: examIdParamsSchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: AdmissionConsoleLeaseListSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (request) => {
      const ctx = ensureTargetOrg(getRequestContext(request));
      const { examId } = examIdParamsSchema.parse(request.params);
      const now = fastify.now();
      const rows = await createAttemptLeaseRepo(fastify.db).listByExam(
        ctx,
        examId,
      );
      return AdmissionConsoleLeaseListSchema.parse(
        rows.map((row) => ({
          attemptId: row.attemptId,
          leaseGeneration: row.leaseGeneration,
          holderKind: row.holderKind,
          holderSessionId: row.holderSessionId,
          issuedAt: row.issuedAt.toISOString(),
          expiresAt: row.expiresAt.toISOString(),
          revokedAt: row.revokedAt?.toISOString() ?? null,
          supersededAt: row.supersededAt?.toISOString() ?? null,
          active:
            row.revokedAt === null &&
            row.supersededAt === null &&
            row.expiresAt.getTime() > now.getTime(),
        })),
      );
    },
  );
};

export default admissionRosterRoutes;
