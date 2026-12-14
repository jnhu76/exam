import {
  FastifyPluginAsync,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import { z } from "zod";
import {
  CandidateBindingBasisSchema,
  CandidateBindingResponseSchema,
  CandidateBindingRebindSchema,
  CandidateBindingTargetSchema,
  CandidateBindingUnbindSchema,
  ErrorResponseSchema,
} from "@exam/contracts";
import { Permission, AuditAction } from "@exam/authz";
import { hashToken } from "@exam/auth/tokens";
import { executeInTransaction, hasPostgresErrorCode } from "@exam/db/types";
import { createAdmissionCredentialRepo } from "@exam/db/repository/admissionCredentialRepo";
import { createAdmissionSessionRepo } from "@exam/db/repository/admissionSessionRepo";
import { createCandidateRepo } from "@exam/db/repository/candidateRepo";
import { createUserRepo } from "@exam/db/repository/userRepo";
import {
  AuthzUnavailableError,
  ConflictError,
  NotFoundError,
  PermissionDeniedError,
  ValidationError,
  planCandidateBindingTransition,
} from "@exam/domain";
import { loadAssignmentAuthority } from "../authz/assignmentAuthority.js";
import { recordAtomicHttpAudit } from "../audit/auditWriter.js";
import {
  buildErrorResponse,
  buildValidationErrorResponse,
} from "../lib/errorResponse.js";
import { ensureTargetOrg, getRequestContext } from "./helpers.js";

/**
 * Candidate binding commands (ADR-030 D2, #645): staff-verified account
 * association for candidate profiles. The state rules live in ONE domain
 * authority (`planCandidateBindingTransition`); the repo CAS enforces them
 * against concurrent writers; every command commits with its binding-ledger
 * audit row in the same transaction (operator, basis/依据, before/after
 * account pointers — D5 evidence).
 *
 * Rulings encoded here:
 * - Q5.1: unbind is an APPROVED capability (BOUND → UNBOUND); the original
 *   account loses view access through the live candidate_profiles.user_id
 *   the own-scope chain already reads — no read-path change needed.
 * - C1 = NO: after a rebind, the new account follows the EXISTING score
 *   visibility rules — no per-access re-review gate exists here or anywhere.
 * - D2: binding a profile to an account that already owns a profile in this
 *   org is REJECTED (CANDIDATE_IDENTITY_CONFLICT via the (org, user_id)
 *   unique index) — no auto-unbind, no merge.
 * - D2: rebind is a privileged correction and requires a reviewer DISTINCT
 *   from the operator.
 * - ADR-031 D2.6: a provisional (anonymous, account-less) profile's FIRST
 *   account binding requires the holder's consumed admission ticket; the
 *   ticket plaintext is body-only and the audit records its credential id.
 *
 * First round is Admin-only (permission grants); claim is the roster-source
 * profile path; bind is the general unbound path. These routes are NOT
 * gated by the product capability ceiling — account binding is candidate
 * identity management, not a roster-admission commitment.
 */

const candidateIdParamsSchema = z.object({ id: z.string().uuid() });

const cookieAuth = [{ cookieAuth: [] }] as const;

const candidateBindingRoutes: FastifyPluginAsync = async (fastify) => {
  /**
   * Shared command executor: resolves the profile, plans the transition
   * through the ONE domain authority, runs the repo CAS + the binding-ledger
   * audit in one transaction, and maps the two fail-closed outcomes
   * (concurrent CAS loss → 409 conflict; unique-index rejection →
   * CANDIDATE_IDENTITY_CONFLICT).
   */
  async function executeBindingCommand(
    request: FastifyRequest,
    reply: FastifyReply,
    command: "bind" | "claim" | "unbind" | "rebind",
    targetUserId: string | null,
    basis: string,
    reviewerId?: string,
    ticketToken?: string,
  ): Promise<unknown> {
    const ctx = ensureTargetOrg(getRequestContext(request));
    const { id: profileId } = request.params as { id: string };

    // Privileged correction requires operator/reviewer separation (D2) AND a
    // reviewer that is a real, active same-org account holding the rebind
    // capability. Existence, org membership and capability failures are the
    // SAME 403 (no cross-org existence oracle); an authority-resolution
    // infrastructure failure stays fail-closed as 503.
    if (command === "rebind") {
      if (!reviewerId || reviewerId === ctx.actorId) {
        throw new PermissionDeniedError(
          "binding rebind requires a reviewer distinct from the operator",
        );
      }
      const reviewer = await createUserRepo(fastify.db).findByOrganizationAndId(
        ctx,
        reviewerId,
      );
      if (!reviewer || !reviewer.isActive) {
        throw new PermissionDeniedError(
          "binding rebind reviewer is not an active account in this organization",
        );
      }
      const authority = await loadAssignmentAuthority(
        fastify.db,
        ctx,
        reviewerId,
      );
      if (!authority.ok) {
        throw new AuthzUnavailableError(
          "binding rebind reviewer authority unavailable",
        );
      }
      if (
        !authority.authority.capabilities.includes(
          Permission.CandidateBindingRebind,
        )
      ) {
        throw new PermissionDeniedError(
          "binding rebind reviewer lacks the rebind capability",
        );
      }
    }

    const candidateRepo = createCandidateRepo(fastify.db);
    const profile = await candidateRepo.findById(ctx, profileId);
    if (!profile) {
      // The scoped resolver already fail-closed on cross-org/missing ids;
      // this guards the same-transaction read.
      return reply
        .code(404)
        .send(buildErrorResponse(request.id, "RESOURCE_NOT_FOUND"));
    }

    // ADR-031 D2.6: a provisional profile has no account, no roster row and
    // no other identity material. Its FIRST account binding must therefore
    // be backed by the holder's CONSUMED ticket: the digest must resolve, the
    // ticket must be consumed, and the session the ticket created must belong
    // to THIS profile. The plaintext travels only in the request body and is
    // never written to the audit ledger. Every mismatch is the same 409 and
    // no binding is written.
    let ticketCredentialId: string | undefined;
    if (command === "bind" && profile.source === "provisional") {
      if (!ticketToken) {
        throw new ValidationError(
          "binding a provisional profile requires the holder's consumed ticket",
        );
      }
      const credential = await createAdmissionCredentialRepo(
        fastify.db,
      ).findByTokenDigest(hashToken(ticketToken));
      const session =
        credential && credential.consumedAt !== null
          ? await createAdmissionSessionRepo(
              fastify.db,
            ).findLatestByCredentialId(ctx, credential.id)
          : null;
      if (
        !credential ||
        credential.consumedAt === null ||
        !session ||
        session.candidateProfileId !== profileId
      ) {
        throw new ConflictError("admission ticket is invalid or unavailable");
      }
      ticketCredentialId = credential.id;
    }

    // The ONE state authority: every precondition is judged here, never
    // re-derived in the route.
    const transition = planCandidateBindingTransition(
      { userId: profile.userId, source: profile.source },
      command,
      targetUserId,
    );

    try {
      const updated = await executeInTransaction(fastify.db, async (tx) => {
        const repo = createCandidateRepo(tx);
        // The target account must exist in THIS organization before the write:
        // a missing/cross-org id is a 404, never the FK's 500. The composite
        // (organization_id, user_id) FK remains the DB-level backstop.
        if (transition.nextUserId) {
          const target = await createUserRepo(tx).findByOrganizationAndId(
            ctx,
            transition.nextUserId,
          );
          if (!target) {
            throw new NotFoundError(
              "candidate binding target account not found in this organization",
            );
          }
        }
        let row: typeof profile | null = null;
        switch (command) {
          case "bind":
          case "claim":
            row = await repo.bindUser(
              ctx,
              profileId,
              transition.nextUserId!,
              fastify.now(),
            );
            break;
          case "unbind":
            row = await repo.unbindUser(
              ctx,
              profileId,
              transition.previousUserId!,
              fastify.now(),
            );
            break;
          case "rebind":
            row = await repo.rebindUser(
              ctx,
              profileId,
              transition.previousUserId!,
              transition.nextUserId!,
              fastify.now(),
            );
            break;
        }
        if (!row) return null;
        // Binding-ledger evidence (ADR-030 D5): the audit row IS the event
        // ledger, so it commits atomically with the transition, each branch
        // naming its own action and before/after pointers.
        switch (command) {
          case "bind":
            await recordAtomicHttpAudit(tx, request, ctx, {
              action: AuditAction.CandidateBindingBind,
              targetType: "candidate",
              targetId: profileId,
              metadata: {
                candidateProfileId: profileId,
                userId: transition.nextUserId!,
                basis,
                source: profile.source,
                ...(ticketCredentialId === undefined
                  ? {}
                  : { credentialId: ticketCredentialId }),
              },
            });
            break;
          case "claim":
            await recordAtomicHttpAudit(tx, request, ctx, {
              action: AuditAction.CandidateBindingClaim,
              targetType: "candidate",
              targetId: profileId,
              metadata: {
                candidateProfileId: profileId,
                userId: transition.nextUserId!,
                basis,
                source: profile.source,
              },
            });
            break;
          case "unbind":
            await recordAtomicHttpAudit(tx, request, ctx, {
              action: AuditAction.CandidateBindingUnbind,
              targetType: "candidate",
              targetId: profileId,
              metadata: {
                candidateProfileId: profileId,
                previousUserId: transition.previousUserId!,
                basis,
              },
            });
            break;
          case "rebind":
            await recordAtomicHttpAudit(tx, request, ctx, {
              action: AuditAction.CandidateBindingRebind,
              targetType: "candidate",
              targetId: profileId,
              metadata: {
                candidateProfileId: profileId,
                previousUserId: transition.previousUserId!,
                userId: transition.nextUserId!,
                reviewerId: reviewerId!,
                basis,
              },
            });
            break;
        }
        return row;
      });
      if (!updated) {
        // The CAS lost: the profile's binding changed between the read and
        // the write. Fail closed with the generic conflict; the operator
        // re-reads and re-runs the command.
        throw new ConflictError(
          "candidate binding changed concurrently; re-read the profile and retry",
        );
      }
      return reply.code(200).send({
        candidateProfileId: profileId,
        userId: updated.userId,
        source: updated.source,
      });
    } catch (err: unknown) {
      if (hasPostgresErrorCode(err, "23505")) {
        // (organization_id, user_id) unique: the target account already owns
        // a profile in this org — D2 rejection, never an auto-unbind/merge.
        return reply
          .code(409)
          .send(buildErrorResponse(request.id, "CANDIDATE_IDENTITY_CONFLICT"));
      }
      if (hasPostgresErrorCode(err, "23503")) {
        // The pre-write lookup lost to a concurrent account delete/move: the
        // FK rejects the write, and the caller still gets the same 404.
        return reply
          .code(404)
          .send(buildErrorResponse(request.id, "RESOURCE_NOT_FOUND"));
      }
      throw err;
    }
  }

  fastify.post(
    "/candidates/:id/binding/bind",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireScopedCapability(
          Permission.CandidateBindingBind,
          "candidate",
          "id",
        ),
      ],
      schema: {
        params: candidateIdParamsSchema,
        body: CandidateBindingTargetSchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: CandidateBindingResponseSchema,
          400: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    /** Bind an UNBOUND profile to an account (staff-verified, first round). */
    async (request, reply) => {
      const parsed = CandidateBindingTargetSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply
          .code(400)
          .send(buildValidationErrorResponse(request.id, parsed.error));
      }
      return executeBindingCommand(
        request,
        reply,
        "bind",
        parsed.data.userId,
        parsed.data.basis,
        undefined,
        parsed.data.token,
      );
    },
  );

  fastify.post(
    "/candidates/:id/binding/claim",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireScopedCapability(
          Permission.CandidateBindingBind,
          "candidate",
          "id",
        ),
      ],
      schema: {
        params: candidateIdParamsSchema,
        body: CandidateBindingTargetSchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: CandidateBindingResponseSchema,
          400: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    /**
     * Claim a ROSTER-source unbound profile: the same UNBOUND → BOUND
     * transition as bind after ownership verification, audited under its
     * own ledger action (claim).
     */
    async (request, reply) => {
      const parsed = CandidateBindingTargetSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply
          .code(400)
          .send(buildValidationErrorResponse(request.id, parsed.error));
      }
      return executeBindingCommand(
        request,
        reply,
        "claim",
        parsed.data.userId,
        parsed.data.basis,
      );
    },
  );

  fastify.post(
    "/candidates/:id/binding/unbind",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireScopedCapability(
          Permission.CandidateBindingUnbind,
          "candidate",
          "id",
        ),
      ],
      schema: {
        params: candidateIdParamsSchema,
        body: CandidateBindingUnbindSchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: CandidateBindingResponseSchema,
          400: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    /**
     * Unbind (Q5.1 approved capability): BOUND → UNBOUND. After this the
     * original account loses its view access to this profile's history —
     * the own-scope chain reads the live user_id, so no separate revocation
     * mechanism exists or is needed.
     */
    async (request, reply) => {
      const parsed = CandidateBindingUnbindSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply
          .code(400)
          .send(buildValidationErrorResponse(request.id, parsed.error));
      }
      return executeBindingCommand(
        request,
        reply,
        "unbind",
        null,
        parsed.data.basis,
      );
    },
  );

  fastify.post(
    "/candidates/:id/binding/rebind",
    {
      preHandler: [
        fastify.authenticateAccount,
        fastify.requireScopedCapability(
          Permission.CandidateBindingRebind,
          "candidate",
          "id",
        ),
      ],
      schema: {
        params: candidateIdParamsSchema,
        body: CandidateBindingRebindSchema,
        security: cookieAuth,
        "x-role": ["Admin"],
        response: {
          200: CandidateBindingResponseSchema,
          400: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    /**
     * Privileged correction BOUND(A) → BOUND(B): requires a reviewer
     * DISTINCT from the operator. After the correction the new account
     * follows the EXISTING score-visibility rules (C1 ruling: no
     * per-access re-review gate).
     */
    async (request, reply) => {
      const parsed = CandidateBindingRebindSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply
          .code(400)
          .send(buildValidationErrorResponse(request.id, parsed.error));
      }
      return executeBindingCommand(
        request,
        reply,
        "rebind",
        parsed.data.userId,
        parsed.data.basis,
        parsed.data.reviewerId,
      );
    },
  );
};

export default candidateBindingRoutes;
