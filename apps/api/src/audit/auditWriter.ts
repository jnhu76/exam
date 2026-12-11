import { Buffer } from "node:buffer";
import { z } from "zod";
import type {
  FastifyInstance,
  FastifyRequest,
  FastifyBaseLogger,
} from "fastify";
import type { RequestContext } from "@exam/domain";
import type {
  Database,
  TenantContext,
  TransactionDatabase,
} from "@exam/db/types";
import { createAuditLogWriter } from "@exam/db/repository/auditLogRepo";
import { assertAuditAction, type AuditActionKey } from "@exam/authz";
import {
  AUDIT_IP_ADDRESS_MAX_LENGTH,
  AUDIT_METADATA_MAX_BYTES,
  AUDIT_OPERATION_ID_MAX_LENGTH,
  AUDIT_REQUEST_ID_MAX_LENGTH,
  AUDIT_TARGET_ID_MAX_LENGTH,
  AUDIT_TARGET_TYPE_MAX_LENGTH,
  AUDIT_USER_AGENT_MAX_LENGTH,
  assertActiveAuditAction,
  assertAuditDurability,
  validateAuditPayload,
  type ActiveAuditActionForDurability,
} from "./auditPolicy.js";

export interface AuditTarget<Action extends AuditActionKey = AuditActionKey> {
  action: Action;
  targetType: string;
  targetId: string;
  metadata?: Record<string, unknown>;
}

export interface SystemAuditContext {
  tenant: TenantContext | RequestContext;
  /**
   * INVARIANT/PROTOCOL: the system operation's own identity (e.g. the
   * episode-derived incident operationId). It is persisted under
   * metadata.operationId; metadata.requestId is the HTTP writer's key and is
   * never fabricated for system rows (adjudication EXAM-860/874 §C2/PR-A).
   */
  operationId?: string;
}

const boundedTargetType = z.string().min(1).max(AUDIT_TARGET_TYPE_MAX_LENGTH);
const boundedTargetId = z.string().min(1).max(AUDIT_TARGET_ID_MAX_LENGTH);

function truncate(value: string, maximum: number): string {
  return value.length <= maximum ? value : value.slice(0, maximum);
}

function validateMetadataSize(metadata: Record<string, unknown>): void {
  const serialized = JSON.stringify(metadata);
  if (Buffer.byteLength(serialized, "utf8") > AUDIT_METADATA_MAX_BYTES) {
    throw new Error(
      `Audit metadata exceeds ${AUDIT_METADATA_MAX_BYTES} serialized bytes`,
    );
  }
}

function validatedTarget<Action extends AuditActionKey>(
  target: AuditTarget<Action>,
): AuditTarget<Action> & { metadata: Record<string, unknown> } {
  assertAuditAction(target.action);
  assertActiveAuditAction(target.action);
  const metadata = validateAuditPayload(target.action, target.metadata ?? {});
  boundedTargetType.parse(target.targetType);
  boundedTargetId.parse(target.targetId);
  return { ...target, metadata };
}

/**
 * Single audit-actor projection (ADR-030 D4/D9.3).
 *
 * Every audit row and audit-related log line must derive its actor id here,
 * never by reading a raw principal field directly:
 *   - `TenantContext` (including the API-layer `CandidateActor`) carries the
 *     ALREADY-PROJECTED `auditActorId` — `users.id` for accounts/system
 *     actions, `candidate:<candidateId>` for roster credential actions;
 *   - `AccountRequestContext` carries the non-empty `actorId`.
 *
 * There is no `candidate_session` discriminant to branch on: the projection
 * happens once at the authentication boundary.
 */
export function resolveAuditActor(ctx: RequestContext | TenantContext): string {
  const projected =
    ("auditActorId" in ctx ? ctx.auditActorId : undefined) ??
    ("actorId" in ctx ? ctx.actorId : undefined);
  if (!projected) {
    throw new Error(
      "Tenant context carries neither auditActorId nor actorId — refusing to write an empty audit actor",
    );
  }
  return projected;
}

function requestEvent<Action extends AuditActionKey>(
  request: FastifyRequest,
  ctx: RequestContext | TenantContext,
  target: AuditTarget<Action>,
) {
  const checked = validatedTarget(target);
  const metadata: Record<string, unknown> = {
    ...checked.metadata,
    requestId: truncate(String(request.id), AUDIT_REQUEST_ID_MAX_LENGTH),
  };
  if (
    ctx.targetOrganizationId &&
    ctx.targetOrganizationId !== ctx.organizationId
  ) {
    metadata.actorOrganizationId = truncate(
      ctx.organizationId,
      AUDIT_TARGET_ID_MAX_LENGTH,
    );
  }
  validateMetadataSize(metadata);
  const rawUserAgent = request.headers["user-agent"];
  return {
    actorId: truncate(resolveAuditActor(ctx), AUDIT_TARGET_ID_MAX_LENGTH),
    action: checked.action,
    targetType: checked.targetType,
    targetId: checked.targetId,
    metadata,
    ...(request.ip
      ? { ipAddress: truncate(request.ip, AUDIT_IP_ADDRESS_MAX_LENGTH) }
      : {}),
    ...(rawUserAgent
      ? { userAgent: truncate(rawUserAgent, AUDIT_USER_AGENT_MAX_LENGTH) }
      : {}),
  };
}

function systemEvent<Action extends AuditActionKey>(
  context: SystemAuditContext,
  target: AuditTarget<Action>,
) {
  const checked = validatedTarget(target);
  const metadata = { ...checked.metadata };
  if (context.operationId) {
    // A payload may legitimately carry its own operationId (e.g. an attempt
    // receipt); a DIFFERENT context operationId is malformed audit input —
    // refuse it loudly rather than silently overriding one identity with
    // another.
    if (
      metadata.operationId !== undefined &&
      metadata.operationId !== context.operationId
    ) {
      throw new Error(
        "System audit payload operationId conflicts with the context operationId",
      );
    }
    metadata.operationId = truncate(
      context.operationId,
      AUDIT_OPERATION_ID_MAX_LENGTH,
    );
  }
  validateMetadataSize(metadata);
  return {
    actorId: truncate(
      resolveAuditActor(context.tenant),
      AUDIT_TARGET_ID_MAX_LENGTH,
    ),
    action: checked.action,
    targetType: checked.targetType,
    targetId: checked.targetId,
    metadata,
  };
}

export async function recordAtomicHttpAudit(
  tx: TransactionDatabase,
  request: FastifyRequest,
  ctx: RequestContext | TenantContext,
  target: AuditTarget<ActiveAuditActionForDurability<"atomic">>,
): Promise<void> {
  assertAuditDurability(target.action, "atomic");
  await createAuditLogWriter<AuditActionKey>(tx).insert(
    ctx,
    requestEvent(request, ctx, target),
  );
}

export async function recordAtomicSystemAudit(
  tx: TransactionDatabase,
  context: SystemAuditContext,
  target: AuditTarget<ActiveAuditActionForDurability<"atomic">>,
): Promise<void> {
  assertAuditDurability(target.action, "atomic");
  await createAuditLogWriter<AuditActionKey>(tx).insert(
    context.tenant,
    systemEvent(context, target),
  );
}

export async function recordSensitiveReadAudit(
  db: Database,
  request: FastifyRequest,
  ctx: RequestContext | TenantContext,
  target: AuditTarget<
    ActiveAuditActionForDurability<"synchronous_sensitive_read">
  >,
): Promise<void> {
  assertAuditDurability(target.action, "synchronous_sensitive_read");
  await createAuditLogWriter<AuditActionKey>(db).insert(
    ctx,
    requestEvent(request, ctx, target),
  );
}

function logBestEffortFailure(
  logger: FastifyBaseLogger,
  ctx: RequestContext | TenantContext,
  target: AuditTarget<ActiveAuditActionForDurability<"best_effort">>,
  error: unknown,
): void {
  logger.error(
    {
      err: error,
      actorId: resolveAuditActor(ctx),
      action: target.action,
      targetType: target.targetType,
      targetId: truncate(target.targetId, AUDIT_TARGET_ID_MAX_LENGTH),
    },
    "Failed to record best-effort audit observation",
  );
}

export function recordBestEffortAudit(
  fastify: FastifyInstance,
  request: FastifyRequest,
  ctx: RequestContext | TenantContext,
  target: AuditTarget<ActiveAuditActionForDurability<"best_effort">>,
): void {
  const snapshot = {
    ...target,
    metadata: { ...(target.metadata ?? {}) },
  };
  let event: ReturnType<typeof requestEvent>;
  try {
    event = requestEvent(request, ctx, snapshot);
  } catch (error) {
    logBestEffortFailure(fastify.log, ctx, snapshot, error);
    return;
  }
  fastify.auditWrites.schedule(
    async () => {
      assertAuditDurability(snapshot.action, "best_effort");
      await createAuditLogWriter<AuditActionKey>(fastify.db).insert(ctx, event);
    },
    (error) => logBestEffortFailure(fastify.log, ctx, snapshot, error),
  );
}
