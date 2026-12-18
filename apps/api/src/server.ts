import Fastify from "fastify";
import fastifyCookie from "@fastify/cookie";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import cors from "./plugins/cors.js";
import setupSecurity from "./plugins/security.js";
import authPlugin from "./plugins/auth.js";
import authzScopedPlugin from "./plugins/authz.js";
import dbPlugin from "./plugins/db.js";
import redisPlugin from "./plugins/redis.js";
import nowPlugin from "./plugins/now.js";
import heartbeatPlugin from "./plugins/heartbeat.js";
import deadlineScannerPlugin from "./plugins/deadlineScanner.js";
import clientEventRetentionPlugin from "./plugins/clientEventRetention.js";
import emailPlugin from "./plugins/email.js";
import emailOutboxLoopPlugin from "./plugins/emailOutboxLoop.js";
import externalResultLoopPlugin from "./plugins/externalResultLoop.js";
import operabilityMonitorPlugin from "./plugins/operabilityMonitor.js";
import auditLifecyclePlugin from "./plugins/auditLifecycle.js";
import zodProviderPlugin from "./plugins/zodProvider.js";
import { setupErrorHandler } from "./plugins/errors.js";
import { setupRequestIdHeader } from "./plugins/requestIdHeader.js";
import { registerStaticFrontend } from "./plugins/staticFrontend.js";
import apiSurfacePlugin from "./routes/apiSurface.js";
import { getResolvedProductConfiguration } from "./product/compositionRoot.js";
import { auditDeploymentSwitch } from "./product/deploymentSwitchPreflight.js";
import { registerRootNotFoundBoundary } from "./plugins/rootNotFoundBoundary.js";
import { registerOpenApiDocs } from "./openapi/registerDocs.js";
import { loadRootEnv } from "./config/loadRootEnv.js";
import {
  getRuntimeConfig,
  resolveTrustProxyOption,
} from "./config/runtimeConfig.js";
import {
  REDACT_CONFIG,
  serializeErrorForLog,
  serializeReqForLog,
} from "./lib/logRedaction.js";

loadRootEnv();

const { port, host } = getRuntimeConfig();

/** #351 shutdown budget term: grace for natural exit after app.close(). */
const BOUNDED_EXIT_ASSIST_MS = 2_000;

function registerShutdownSignals(app: ReturnType<typeof Fastify>) {
  let shutdownStarted = false;
  const close = async () => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    try {
      app.auditWrites.stopAccepting();
      const closeResult = app.close().then(
        () => null,
        (error: unknown) => error,
      );
      const auditDrain = await app.drainAuditWrites();
      if (auditDrain.timedOut) {
        app.log.warn(
          {
            event: "audit.drain_timeout",
            pendingCount: auditDrain.pendingCount,
          },
          "Best-effort audit drain timed out; pending observations will be abandoned",
        );
      }
      const closeError = await closeResult;
      if (closeError) throw closeError;
    } catch (err: unknown) {
      app.log.error({ err }, "Graceful shutdown failed");
      process.exitCode = 1;
    }
    // Bounded exit assist (#351): after app.close() settles, work ABANDONED
    // by a bounded shutdown (e.g. an in-flight email send past the loop's
    // EMAIL_WORKER_SHUTDOWN_TIMEOUT_MS budget) can still hold ref'ed
    // timers/sockets, so natural exit would wait for it — past the
    // container stop grace, turning a clean bounded shutdown into SIGKILL
    // (137). Give the event loop a short grace to drain naturally (the
    // normal clean path — regression-tested by server.shutdown.test.ts),
    // then log the remaining owners and exit with the settled code. This
    // is NOT the old unconditional process.exit(): it fires only after
    // graceful close has settled, it is bounded, and it names what it cuts.
    // INVARIANT: BOUNDED_EXIT_ASSIST_MS is a term of the #351 shutdown
    // budget contract. Serial worst case after #1055: ALL background loop
    // hooks — the email outbox and the four scanners — share ONE 8s window
    // (lib/loopShutdown.ts; the email loop's bound is the smaller of
    // EMAIL_WORKER_SHUTDOWN_TIMEOUT_MS and the remaining window), plus audit
    // 10s + DB 10s + this 2s = 30s < compose stop_grace_period 45s
    // (docker-compose.yml). The loops MUST keep sharing that window —
    // independent per-loop 8s budgets plus the email 8s would total
    // 4×8 + 8 + 10 + 10 + 2 = 62s.
    const assist = setTimeout(() => {
      app.log.warn(
        { activeResources: process.getActiveResourcesInfo() },
        `event loop still busy ${BOUNDED_EXIT_ASSIST_MS}ms after graceful close — exiting with settled code (abandoned background work cut off)`,
      );
      process.exit(process.exitCode ?? 0);
    }, BOUNDED_EXIT_ASSIST_MS);
    assist.unref();
  };
  const onSignal = () => {
    void close();
  };
  // INVARIANT: the signal listeners stay installed for the process's whole
  // lifetime. The `shutdownStarted` guard already makes re-entry a no-op;
  // removing the listeners mid-shutdown (as an earlier version did in an
  // onClose hook) would re-open the DEFAULT SIGTERM disposition for any
  // second signal — an instant exit 143 mid-graceful-close (#351).
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
}

/**
 * Entry point for the API server. Creates a Fastify instance, registers
 * all plugins (auth, DB, rate-limiting, etc.), mounts route modules,
 * serves static assets from `public/`, and starts listening.
 */
async function main() {
  const app = Fastify({
    // #860: server-generated UUIDv4 is scoped to each HTTP request, not a
    // business/operation identity. It avoids per-process counter reuse across
    // restarts and future API replicas; no shared generator service is needed.
    genReqId: () => randomUUID(),
    // Never let untrusted request-id / x-request-id headers override it.
    requestIdHeader: false,
    logger: {
      level: "info",
      redact: REDACT_CONFIG,
      // #925: the req serializer replaces Fastify's default, which persists
      // the raw req.url (full query string) on every "incoming request"
      // line. The replacement emits the matched route template (or a fixed
      // placeholder pre-routing) — never raw client-controlled URL bytes.
      serializers: { req: serializeReqForLog, err: serializeErrorForLog },
    },
    // #546: the ONLY place client-IP trust is decided. Empty TRUSTED_PROXY_CIDRS
    // keeps request.ip = socket peer (DIRECT_LAN); a non-empty list enables the
    // bounded trusted-proxy walk. The limiter key and audit ipAddress both read
    // this single request.ip derivation.
    trustProxy: resolveTrustProxyOption(getRuntimeConfig()),
  });

  // #865: root-scope, before any registration, so every response path — /api
  // routes, the canonical unmatched-route boundary, docs, static — carries the
  // server-owned x-request-id. The value is the request.id already minted
  // above; client headers never influence it.
  setupRequestIdHeader(app);

  await app.register(fastifyCookie);
  await app.register(cors);
  setupSecurity(app);
  setupErrorHandler(app);
  await app.register(zodProviderPlugin);
  await app.register(dbPlugin);

  // ADR-022 Phase 3 startup preflight (#678): the static deployment ceiling
  // is resolved here — before any route or loop can start — through the ONE
  // composition root, so an unsupported PRODUCT_PRESET fails startup. The
  // outstanding-obligation audit is the §8 pre-switch check: with the
  // bootstrap-only static preset the switch moment IS a server start, so a
  // configuration that would cut an accepted obligation refuses to serve,
  // naming the objects and obligations. While every obligation class is
  // kernel-fulfilled (the rule table is empty), the audit skips the
  // database entirely — the verdict cannot change and an O(history)
  // enumeration must not run at every boot. Write guards, public-config
  // and this preflight all read the same resolved instance afterwards.
  const deploymentProduct = getResolvedProductConfiguration();
  const switchAudit = await auditDeploymentSwitch(app.db, deploymentProduct);
  app.log.info(
    {
      deploymentPreset: getRuntimeConfig().product.preset,
      enabledCapabilities: deploymentProduct.enabled.length,
      obligationScan: switchAudit.scanned ? "enumerated" : "skipped",
      gatedObligationKinds: switchAudit.gatedKinds,
      outstandingObligations: switchAudit.obligations.length,
      obligationKinds: [...new Set(switchAudit.obligations.map((o) => o.kind))],
    },
    "deployment product preflight",
  );
  if (!switchAudit.allowed) {
    throw new Error(
      "deployment switch preflight rejected: the deployment ceiling would cut accepted obligations: " +
        switchAudit.violations
          .map(
            (violation) =>
              `${violation.kind} × ${violation.capability} → ${JSON.stringify(violation.objects)}`,
          )
          .join("; "),
    );
  }

  await app.register(auditLifecyclePlugin);
  await app.register(redisPlugin);
  await app.register(nowPlugin);
  await app.register(authPlugin);
  await app.register(authzScopedPlugin);
  await app.register(heartbeatPlugin);
  await app.register(deadlineScannerPlugin);
  await app.register(clientEventRetentionPlugin);
  await app.register(emailPlugin);
  await app.register(emailOutboxLoopPlugin);
  // ADR-031 D8.4 (#645 PR-5): the external result delivery loop joins the
  // in-process loop family right after the email outbox loop — same
  // supervised, bounded-shutdown shape, before operability monitoring.
  await app.register(externalResultLoopPlugin);
  // #547: after the loops it monitors — readiness alert transitions and
  // critical background-loop stall classification (bounded operability.* log
  // events; no durable state, no auto-restart).
  await app.register(operabilityMonitorPlugin);

  await registerOpenApiDocs(app);

  // The whole /api namespace lives in one encapsulated scope: registered
  // routes, the liveness probe, the rate limiter, and the canonical
  // unmatched-request JSON boundary (#429). Fastify owns all routing
  // semantics for it; docs/static never enter the limiter.
  await app.register(apiSurfacePlugin, { prefix: "/api" });

  const publicDir = resolve(
    fileURLToPath(new URL("../public", import.meta.url)),
  );
  app.log.info({ publicDir, exists: existsSync(publicDir) }, "static dir");
  if (existsSync(publicDir)) {
    // The static surface owns the root unmatched policy (SPA shell fallback
    // for GET/HEAD, plain 404 otherwise — it logs no URL, so #925 holds).
    // Fastify allows ONE root notFound handler; registering the API-only
    // boundary here too would throw "Not found handler already set".
    await registerStaticFrontend(app, publicDir);
  } else {
    // #925 API-only deployments: replace the default basic404, which logs
    // `Route <raw url> not found` (raw query/path bytes), with the same
    // JSON envelope the /api scope serves (#429).
    registerRootNotFoundBoundary(app);
  }

  registerShutdownSignals(app);
  await app.listen({ port, host });
}

main().catch((err: unknown) => {
  process.stderr.write(`${String(err)}\n`);
  process.exit(1);
});
