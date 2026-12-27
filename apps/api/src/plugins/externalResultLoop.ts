import type { FastifyPluginAsync } from "fastify";
import fp from "fastify-plugin";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { sql } from "drizzle-orm";
import type { ExternalResultProjection } from "@exam/contracts";
import { createExternalResultOutboxRepo } from "@exam/db/repository/externalResultOutboxRepo";
import type { ExternalResultOutboxRow } from "@exam/db/repository/externalResultOutboxRepo";
import { createExternalResultQueryRepo } from "@exam/db/repository/externalResultQueryRepo";
import { createOrganizationRepo } from "@exam/db/repository/organizationRepo";
import {
  createWorkerHeartbeatRepo,
  type WorkerHeartbeatRepo,
} from "@exam/db/repository/workerHeartbeatRepo";
import { executeInTransaction } from "@exam/db/types";
import type { Database, TenantContext } from "@exam/db/types";
import {
  AuditAction,
  SYSTEM_ACTOR_IDS,
  createSystemRequestContext,
} from "@exam/authz";
import { ExternalResultSignatureError } from "@exam/auth/externalResultSignature";
import { recordAtomicSystemAudit } from "../audit/auditWriter.js";
import { getRuntimeConfig } from "../config/runtimeConfig.js";
import { getResolvedProductConfiguration } from "../product/compositionRoot.js";
import {
  markLoopWorkAbandoned,
  markLoopWorkSettled,
  remainingLoopShutdownBudgetMs,
} from "../lib/loopShutdown.js";
import { runExternalResultConvergenceScan } from "../lib/externalResult/convergenceScan.js";
import { deliverExternalResultWebhook } from "../lib/externalResult/externalResultWebhookClient.js";
import type { ExternalResultWebhookOutcome } from "../lib/externalResult/externalResultWebhookClient.js";
import { signExternalResult } from "../lib/externalResult/webhookJws.js";
import {
  interruptibleSleep,
  type LogFn,
} from "../workers/emailDeliveryWorker.js";
import type { NowProvider } from "./now.js";

export const EXTERNAL_RESULT_DELIVERY_WORKER_NAME = "external-result-delivery";

/**
 * In-process external result delivery loop (ADR-031 D8.4, #645 PR-5).
 *
 * Runs the ADR-named paradigm of the email outbox loop
 * (`emailOutboxLoop.ts:24-39`) for the `external_result_outbox` queue: one
 * supervised poll body inside the API process — per organization
 * `recoverAbandoned` lock-timeout recovery, the convergence scan enqueue
 * (C5.5), the pre-claim `classifyAndDispose` sweep, an atomic
 * FOR UPDATE SKIP LOCKED `claimDue`, and a per-row send under a fenced
 * precheck — with a `worker_heartbeats` row under this worker name.
 *
 * Failure containment is the point of the loop (D8.4 失败隔离): every
 * failure degrades result delivery only — one safe classification feeds BOTH
 * the structured log line and the error heartbeat, one row's failure never
 * blocks the rest of its batch, the supervised loop retries after the scan
 * interval instead of exiting, and shutdown is bounded by the shared
 * loop-shutdown window so SIGTERM latency never scales with batch size ×
 * upstream latency. Rows left `processing` past the bound redeliver via
 * lock-timeout recovery (documented at-least-once).
 */

/**
 * The fixed classification every lifecycle failure is reduced to before it
 * reaches a log line or the heartbeat (D12 log red line): raw error text can
 * carry SQL fragments, key material or upstream bytes — none of it may
 * escape. The log line's message + worker fields carry the location.
 */
const LOOP_FAILURE_CLASSIFICATION = "external_result_loop_error";

/** Bounded exponential backoff (D8.4 :1641-1642): base × multiplier^(n−1), capped. */
function computeNextRetryAt(
  failedAt: Date,
  attemptCount: number,
  config: {
    retryBaseSeconds: number;
    retryMultiplier: number;
    retryCapSeconds: number;
  },
): Date {
  const exponent = Math.max(0, attemptCount - 1);
  const seconds = Math.min(
    config.retryCapSeconds,
    config.retryBaseSeconds * config.retryMultiplier ** exponent,
  );
  return new Date(failedAt.getTime() + seconds * 1000);
}

/** D8.4 :1656: last_error records the status code and category only. */
function lastErrorFor(outcome: ExternalResultWebhookOutcome): string | null {
  if (outcome.errorCategory === null) return null;
  return outcome.statusCode === null
    ? outcome.errorCategory
    : `${outcome.errorCategory} (status ${outcome.statusCode})`;
}

/**
 * The deployment signing configuration narrowed for the funnel call.
 * Unreachable in a healthy deployment: `resolveExternalResultConfig`
 * fail-closes at startup under the appended capability (D3.1), and rows are
 * only claimed while the ceiling admits the capability — the explicit narrow
 * keeps the typed call honest and fails closed as the mechanism's own
 * category instead of widening the config type.
 */
function resolveSigningConfig(): {
  alg: "RS256" | "ES256";
  privateKey: string;
  kid: string;
  iss: string;
} {
  const config = getRuntimeConfig();
  const signing = config.externalResult;
  if (
    signing.signingAlgorithm === "" ||
    signing.signingPrivateKey === "" ||
    signing.signingKid === ""
  ) {
    throw new ExternalResultSignatureError("key");
  }
  return {
    alg: signing.signingAlgorithm,
    privateKey: signing.signingPrivateKey,
    kid: signing.signingKid,
    iss: config.federation.audience,
  };
}

const externalResultLoopPlugin: FastifyPluginAsync = async (fastify) => {
  const config = getRuntimeConfig().externalResult;
  const db = fastify.db as Database;
  const workerInstanceId = `${hostname()}-${process.pid}-${randomUUID()}`;

  const log: LogFn = (level, msg, meta) => {
    const payload = {
      worker: EXTERNAL_RESULT_DELIVERY_WORKER_NAME,
      workerInstanceId,
      ...meta,
    };
    if (level === "error") fastify.log.error(payload, msg);
    else if (level === "warn") fastify.log.warn(payload, msg);
    else fastify.log.info(payload, msg);
  };

  let stopping = false;
  const heartbeatRepo: Pick<WorkerHeartbeatRepo, "upsert"> =
    createWorkerHeartbeatRepo(db);

  const writeHeartbeat = async (lastError: string | null) => {
    try {
      const stampedAt = fastify.now();
      await heartbeatRepo.upsert({
        workerName: EXTERNAL_RESULT_DELIVERY_WORKER_NAME,
        workerInstanceId,
        lastPollAt: stampedAt,
        lastSuccessAt: lastError === null ? stampedAt : null,
        lastErrorAt: lastError === null ? null : stampedAt,
        lastError,
      });
    } catch (err) {
      // Lifecycle failures carry the safe classification only (D12 red line);
      // a heartbeat write failure degrades to warn — never fatal.
      log("warn", "heartbeat write failed (non-fatal)", {
        error: LOOP_FAILURE_CLASSIFICATION,
      });
      void err;
    }
  };

  /**
   * The send-precheck read (D8.4 :1633-1638): ONE statement re-reads the
   * held row's fence and re-queries the revocable authorization basis. The
   * result visibility is deliberately NOT re-checked — publishing and
   * grading completion are irreversible (EXSEM-018) — while every other
   * condition is re-checked inside the fence, compressing the claim→send
   * revocation window to one read.
   */
  async function readSendPrecheck(
    ctx: TenantContext,
    row: ExternalResultOutboxRow,
  ): Promise<{
    fenceHeld: boolean;
    examBindingActive: boolean;
    identityBindingActive: boolean;
  } | null> {
    const rows = (await db.execute(sql`
      SELECT
        (delivery.status = 'processing' AND delivery.locked_by = ${workerInstanceId}) AS fence_held,
        EXISTS (
          SELECT 1 FROM external_exam_bindings exam_binding
          WHERE exam_binding.organization_id = delivery.organization_id
            AND exam_binding.issuer_id = delivery.issuer_id
            AND exam_binding.external_exam_key = delivery.external_exam_key
            AND exam_binding.status = 'active'
        ) AS exam_binding_active,
        EXISTS (
          SELECT 1 FROM external_identity_bindings identity_binding
          WHERE identity_binding.organization_id = delivery.organization_id
            AND identity_binding.issuer_id = delivery.issuer_id
            AND identity_binding.external_subject = delivery.external_subject
            AND identity_binding.status = 'active'
        ) AS identity_binding_active
      FROM external_result_outbox delivery
      WHERE delivery.organization_id = ${ctx.organizationId}
        AND delivery.id = ${row.id}
    `)) as unknown as Array<{
      fence_held: boolean;
      exam_binding_active: boolean;
      identity_binding_active: boolean;
    }>;
    const fence = rows[0];
    if (fence === undefined) return null;
    return {
      fenceHeld: fence.fence_held === true,
      examBindingActive: fence.exam_binding_active === true,
      identityBindingActive: fence.identity_binding_active === true,
    };
  }

  /** Cancels a held row whose binding basis is gone, with its audit row. */
  async function cancelFenced(
    ctx: TenantContext,
    row: ExternalResultOutboxRow,
    outboxRepo: ReturnType<typeof createExternalResultOutboxRepo>,
    cancelReason: "exam_binding_revoked" | "identity_binding_unbound",
  ): Promise<void> {
    const cancelled = await executeInTransaction(db, async (tx) => {
      const updated = await outboxRepo.markCancelledFenced(
        tx,
        ctx,
        row.id,
        { cancelReason },
        workerInstanceId,
      );
      if (updated !== null) {
        // D12 :1951-1953: the disposition and its audit row commit and roll
        // back atomically, under the system synthetic actor (no human
        // executor for a loop-driven cancel).
        await recordAtomicSystemAudit(
          tx,
          { tenant: ctx },
          {
            action: AuditAction.IntegrationResultDeliveryCancel,
            targetType: "external_result_outbox",
            targetId: row.id,
            metadata: {
              deliveryId: row.id,
              issuerId: row.issuerId,
              cancelReason,
            },
          },
        );
      }
      return updated;
    });
    if (cancelled === null) {
      log(
        "warn",
        "delivery fence lost during cancel; no side effects applied",
        {
          deliveryId: row.id,
          cancelReason,
        },
      );
      return;
    }
    log("info", "delivery cancelled; authorization basis is gone", {
      deliveryId: row.id,
      cancelReason,
    });
  }

  /** Finalizes one outcome through the fenced transitions (+ dead audit). */
  async function finalizeOutcome(
    ctx: TenantContext,
    row: ExternalResultOutboxRow,
    outboxRepo: ReturnType<typeof createExternalResultOutboxRepo>,
    outcome: ExternalResultWebhookOutcome,
  ): Promise<void> {
    const sentAt = fastify.now();
    const lastError = lastErrorFor(outcome);
    if (outcome.classification === "sent") {
      const updated = await outboxRepo.markSent(
        ctx,
        row.id,
        { sentAt, lastStatusCode: outcome.statusCode },
        workerInstanceId,
      );
      if (updated === null) {
        log("warn", "delivery fence lost; no side effects applied", {
          deliveryId: row.id,
        });
      }
      return;
    }
    if (
      outcome.classification === "dead" ||
      row.attemptCount >= row.maxAttempts
    ) {
      const dead = await executeInTransaction(db, async (tx) => {
        const updated = await outboxRepo.markDead(
          tx,
          ctx,
          row.id,
          {
            lastError: lastError ?? "network_error",
            lastStatusCode: outcome.statusCode,
          },
          workerInstanceId,
        );
        if (updated !== null) {
          await recordAtomicSystemAudit(
            tx,
            { tenant: ctx },
            {
              action: AuditAction.IntegrationResultDeliveryDead,
              targetType: "external_result_outbox",
              targetId: row.id,
              metadata: {
                deliveryId: row.id,
                issuerId: row.issuerId,
                attemptCount: updated.attemptCount,
                errorCategory: outcome.errorCategory ?? "network_error",
              },
            },
          );
        }
        return updated;
      });
      if (dead === null) {
        log("warn", "delivery fence lost; no side effects applied", {
          deliveryId: row.id,
        });
        return;
      }
      log("error", "external result delivery failed permanently", {
        deliveryId: row.id,
        error: lastError ?? "network_error",
        attemptCount: dead.attemptCount,
      });
      return;
    }
    const updated = await outboxRepo.markRetryWait(
      ctx,
      row.id,
      {
        lastError: lastError ?? "network_error",
        nextAttemptAt: computeNextRetryAt(sentAt, row.attemptCount, config),
        lastStatusCode: outcome.statusCode,
      },
      workerInstanceId,
    );
    if (updated === null) {
      log("warn", "delivery fence lost; no side effects applied", {
        deliveryId: row.id,
      });
    }
  }

  /** Delivers one claimed row, or parks it back when its basis is gone. */
  async function deliverClaimedRow(
    ctx: TenantContext,
    row: ExternalResultOutboxRow,
    outboxRepo: ReturnType<typeof createExternalResultOutboxRepo>,
    queryRepo: ReturnType<typeof createExternalResultQueryRepo>,
  ): Promise<void> {
    try {
      const fence = await readSendPrecheck(ctx, row);
      if (fence === null || !fence.fenceHeld) {
        // Ownership lost between claim and send: produce no side effects —
        // the fenced transitions would reject them anyway (D8.4 围栏).
        log("warn", "delivery fence lost before send; row skipped", {
          deliveryId: row.id,
        });
        return;
      }

      // Pause dispositions first: a disabled issuer, a cleared webhook or a
      // withdrawn ceiling only suspend the row — conditions may return (D8.4
      // :1622-1632), and Pull remains the authoritative backstop channel.
      const target = await queryRepo.getDeliveryTarget(ctx, row.issuerId);
      if (!target?.enabled || !target.webhookEndpointUrl) {
        await outboxRepo.releaseFenced(ctx, row.id, workerInstanceId);
        log("warn", "delivery paused; issuer endpoint is not configurable", {
          deliveryId: row.id,
        });
        return;
      }
      if (
        !getResolvedProductConfiguration().allows("integration.external_result")
      ) {
        await outboxRepo.releaseFenced(ctx, row.id, workerInstanceId);
        log("warn", "delivery paused; deployment ceiling withdrawn", {
          deliveryId: row.id,
        });
        return;
      }

      // Cancel dispositions: a revoked binding is terminal for this delivery
      // identity (Acceptance 17) — cancelled rows are re-armed by the
      // convergence scan if the binding returns.
      if (!fence.examBindingActive) {
        await cancelFenced(ctx, row, outboxRepo, "exam_binding_revoked");
        return;
      }
      if (!fence.identityBindingActive) {
        await cancelFenced(ctx, row, outboxRepo, "identity_binding_unbound");
        return;
      }

      // The row's payload is the frozen canonical projection the scan wrote
      // through buildExternalResultProjection (contracts schema); the
      // repository stores it as loose jsonb, so the loop reads it as the
      // contract type. `aud` is the frozen issuer_key (D8.5 :1681-1682).
      const projection = row.payload as ExternalResultProjection;
      const jws = signExternalResult({
        row: { id: row.id, createdAt: row.createdAt, payload: projection },
        issuerKey: projection.issuer,
        signing: resolveSigningConfig(),
      });
      const outcome = await deliverExternalResultWebhook({
        webhookEndpointUrl: target.webhookEndpointUrl,
        body: jws,
        deliveryId: row.id,
        allowedCidrs: config.webhookAllowedCidrs,
        timeoutMs: config.sendTimeoutMs,
      });
      await finalizeOutcome(ctx, row, outboxRepo, outcome);
    } catch (err) {
      // One row's failure never blocks the rest of the batch (D8.4 失败隔离):
      // it takes the same bounded retry/dead transition a failed send takes.
      // A mechanism-level signing rejection is its own closed category; every
      // other failure is treated as transport-level and its raw text never
      // reaches logs or the row (D12 red line).
      const errorCategory =
        err instanceof ExternalResultSignatureError
          ? "signing_rejected"
          : "network_error";
      log("warn", "delivery attempt failed; row moves to its bounded retry", {
        deliveryId: row.id,
        errorCategory,
      });
      await finalizeOutcome(ctx, row, outboxRepo, {
        classification:
          row.attemptCount >= row.maxAttempts ? "dead" : "retry_wait",
        statusCode: null,
        errorCategory,
      });
    }
  }

  /** One organization's poll body: recover → scan → dispose → claim → send. */
  async function processOrganization(orgId: string): Promise<void> {
    const ctx = createSystemRequestContext(
      orgId,
      SYSTEM_ACTOR_IDS.ExternalResultDelivery,
    );
    const outboxRepo = createExternalResultOutboxRepo(db);
    const queryRepo = createExternalResultQueryRepo(db);
    try {
      const externalResultsEnabled = getResolvedProductConfiguration().allows(
        "integration.external_result",
      );

      const recovered = await outboxRepo.recoverAbandoned(
        ctx,
        fastify.now(),
        config.lockTimeoutMs,
      );
      if (recovered > 0) {
        log("warn", "recovered abandoned processing rows", {
          count: recovered,
          organizationId: orgId,
        });
      }

      const scan = await runExternalResultConvergenceScan(ctx, {
        db,
        externalResultsEnabled,
        maxAttempts: config.maxAttempts,
      });
      if (scan.enqueued > 0) {
        log("info", "convergence scan enqueued deliveries", {
          enqueued: scan.enqueued,
          scannedIssuers: scan.scannedIssuers,
          organizationId: orgId,
        });
      }

      const cancelledCount = await executeInTransaction(db, async (tx) => {
        const dispositions = await outboxRepo.classifyAndDispose(tx, ctx, {
          externalResultsEnabled,
        });
        for (const disposition of dispositions) {
          await recordAtomicSystemAudit(
            tx,
            { tenant: ctx },
            {
              action: AuditAction.IntegrationResultDeliveryCancel,
              targetType: "external_result_outbox",
              targetId: disposition.deliveryId,
              metadata: {
                deliveryId: disposition.deliveryId,
                issuerId: disposition.issuerId,
                cancelReason: disposition.cancelReason,
              },
            },
          );
        }
        return dispositions.length;
      });
      if (cancelledCount > 0) {
        log("warn", "cancelled deliveries whose authorization basis is gone", {
          count: cancelledCount,
          organizationId: orgId,
        });
      }

      const claimed = await outboxRepo.claimDue(ctx, {
        now: fastify.now(),
        workerInstanceId,
        batchSize: config.batchSize,
        externalResultsEnabled,
        maxProcessingPerIssuer: config.maxProcessingPerIssuer,
      });
      for (const row of claimed) {
        if (stopping) break;
        await deliverClaimedRow(ctx, row, outboxRepo, queryRepo);
      }

      await writeHeartbeat(null);
    } catch (err) {
      // One safe representation feeds BOTH exits (Pino line and the
      // persisted heartbeat) so they cannot disagree (#1012 discipline).
      log("error", "external result poll cycle failed", {
        error: LOOP_FAILURE_CLASSIFICATION,
        organizationId: orgId,
      });
      await writeHeartbeat(LOOP_FAILURE_CLASSIFICATION);
    }
  }

  const runLoop = async (): Promise<void> => {
    const orgRepo = createOrganizationRepo(db);
    log("info", "in-process external result delivery loop started", {
      scanIntervalMs: config.scanIntervalMs,
      batchSize: config.batchSize,
      lockTimeoutMs: config.lockTimeoutMs,
      maxProcessingPerIssuer: config.maxProcessingPerIssuer,
    });

    while (!stopping) {
      // Org discovery (the deadlineScanner precedent: organizationRepo.list
      // with the shared system factory) sits OUTSIDE the per-organization
      // catch: a discovery failure reaches the supervisor, which degrades
      // and retries after the scan interval.
      const organizations = await orgRepo.list(
        createSystemRequestContext(
          "system",
          SYSTEM_ACTOR_IDS.ExternalResultDelivery,
        ),
      );
      for (const organization of organizations) {
        if (stopping) return;
        await processOrganization(organization.id);
      }
      if (!stopping) {
        await interruptibleSleep(config.scanIntervalMs, () => stopping);
      }
    }
  };

  const supervised = (async () => {
    while (!stopping) {
      try {
        await runLoop();
        return;
      } catch (err) {
        log(
          "error",
          "external result delivery loop crashed; retrying after scan interval",
          {
            error: LOOP_FAILURE_CLASSIFICATION,
          },
        );
        await writeHeartbeat(LOOP_FAILURE_CLASSIFICATION);
        await interruptibleSleep(config.scanIntervalMs, () => stopping);
      }
    }
  })();

  fastify.addHook("onClose", async () => {
    stopping = true;
    // This loop is one term of the ONE shared loop-shutdown window
    // (lib/loopShutdown.ts). Its effective bound is the SMALLER of the
    // configured shutdown timeout and the window left after any loop hooks
    // that already closed — a deployment-configured bound larger than the
    // window still stops within the window; rows then redeliver via
    // lock-timeout recovery.
    const budgetMs = Math.min(
      config.shutdownTimeoutMs,
      remainingLoopShutdownBudgetMs(fastify),
    );
    // OWNERSHIP: this hook owns the shutdown-timeout timer. The timer is
    // unref'd, so by itself it can never keep the event loop open; the
    // `finally clearTimeout` releases the handle and guarantees a stale
    // callback cannot outlive this hook.
    let timedOut = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<void>((resolve) => {
      timeout = setTimeout(() => {
        timedOut = true;
        resolve();
      }, budgetMs);
      timeout.unref();
    });
    let drained: boolean;
    try {
      drained = await Promise.race([
        supervised.then(
          () => true,
          (err) => {
            log(
              "error",
              "external result delivery loop failed during shutdown",
              {
                error: LOOP_FAILURE_CLASSIFICATION,
              },
            );
            void err;
            return true;
          },
        ),
        timeoutPromise.then(() => false),
      ]);
    } finally {
      clearTimeout(timeout);
    }
    const abandonedKey = "externalResultLoop";
    if (!drained || timedOut) {
      markLoopWorkAbandoned(fastify, abandonedKey);
      void supervised.then(
        () => markLoopWorkSettled(fastify, abandonedKey),
        () => markLoopWorkSettled(fastify, abandonedKey),
      );
    }
    if (drained && !timedOut) {
      log("info", "external result delivery loop stopped cleanly");
    } else {
      log(
        "warn",
        "external result delivery loop shutdown timeout; in-flight rows stay processing and are redelivered via lock-timeout recovery",
        {
          shutdownTimeoutMs: budgetMs,
          configuredShutdownTimeoutMs: config.shutdownTimeoutMs,
        },
      );
    }
  });
};

export default fp(externalResultLoopPlugin);
