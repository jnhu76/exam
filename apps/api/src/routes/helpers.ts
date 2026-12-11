import type { RequestContext } from "@exam/domain";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import type { ZodError } from "zod";
import { ImportJobLogStatusEnum } from "@exam/contracts";
import { buildValidationErrorResponse } from "../lib/errorResponse.js";
import type { RuntimeRequestContext } from "../types/requestContext.js";

/**
 * Extracts the typed runtime context from an authenticated Fastify request.
 * Throws if `ctx` is absent (i.e. the route was reached without authentication).
 * Use this instead of `request.ctx!` to get a runtime guard plus type narrowing.
 *
 * Returns {@link RuntimeRequestContext} — every authenticated request now
 * carries `roles` + `capabilities` (union-of-assignments authority); the base
 * domain `RequestContext` fields are still present (only its `role` /
 * `permissions` slots are legacy compatibility shape).
 */
export function getRequestContext(
  request: FastifyRequest,
): RuntimeRequestContext {
  const ctx = request.ctx;
  if (!ctx) {
    throw new Error(
      "Request context not available — authenticate preHandler missing?",
    );
  }
  return ctx;
}

/**
 * Extracts the frozen exam execution policy attached by `requireOwnAttempt`.
 * Throws if the preHandler did not run — a wiring bug, never a client state.
 * Candidate-runtime entries use this to construct the attempt execution gate
 * without a second exams read (ADR-030 D8).
 */
export function getAttemptExecutionPolicy(
  request: FastifyRequest,
): NonNullable<FastifyRequest["attemptExecutionPolicy"]> {
  const policy = request.attemptExecutionPolicy;
  if (!policy) {
    throw new Error(
      "Attempt execution policy missing — requireOwnAttempt preHandler missing?",
    );
  }
  return policy;
}

/**
 * Import job status values persisted to `import_job_logs`, derived from the
 * shared contracts enum so there is a single source of truth.
 * - `completed`: no error rows at all.
 * - `partial`:   some rows errored but at least one row succeeded.
 * - `failed`:    all rows errored (no row succeeded).
 */
export type ImportJobStatus = z.infer<typeof ImportJobLogStatusEnum>;

/**
 * Resolves the import job status from the per-run outcome. Centralizes the
 * three-state mapping so candidate and question import routes share one
 * definition and cannot diverge.
 *
 * @param errors       Count of rows that errored in this run.
 * @param affectedCount Count of rows that succeeded (created or updated).
 * @returns The resolved status.
 */
export function resolveImportStatus(input: {
  errors: number;
  affectedCount: number;
}): ImportJobStatus {
  if (input.errors === 0) return "completed";
  return input.affectedCount > 0 ? "partial" : "failed";
}

/**
 * Ensures that the request context has a `targetOrganizationId` set.
 * If `targetOrganizationId` is missing, it defaults to the context's own
 * `organizationId`. This is used to enforce single-tenant data boundaries
 * where all operations target the caller's own organization.
 *
 * Generic over the context shape so a {@link RuntimeRequestContext} (which
 * carries `roles` + `capabilities`) is not narrowed back to the base
 * {@link RequestContext} — the extension fields survive the spread.
 *
 * @param ctx - The incoming request context.
 * @returns A new context with `targetOrganizationId` guaranteed to be set.
 */
export function ensureTargetOrg<T extends RequestContext>(
  ctx: T,
): T & { targetOrganizationId: string } {
  if (!ctx.targetOrganizationId) {
    return { ...ctx, targetOrganizationId: ctx.organizationId };
  }
  return ctx as T & { targetOrganizationId: string };
}

/**
 * Converts a Zod validation error into the canonical VALIDATION_ERROR
 * response. Handler-level validation fallback sharing the same builder as
 * the global error handler, so both paths emit one identical envelope:
 * registry compatibility top-level message (D0.5 — no per-route override)
 * plus field-level details (field messages are the producer-local Zod text).
 *
 * @param requestId - The unique request identifier to include in the response.
 * @param error - The Zod validation error to convert.
 * @returns A structured error response object with field-level detail.
 */
export function formatZodError(requestId: string, error: ZodError) {
  return buildValidationErrorResponse(requestId, error);
}
