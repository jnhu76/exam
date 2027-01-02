import type {
  FastifyInstance,
  FastifyPluginAsync,
  FastifyRequest,
} from "fastify";
import fp from "fastify-plugin";
import { AuditWriteRejectedError } from "../plugins/auditLifecycle.js";
import {
  FixtureAdmissionClosedError,
  type FixtureLifecycle,
  type FixtureWorkToken,
} from "./fixtureLifecycle.js";

declare module "fastify" {
  interface FastifyInstance {
    /** Fixture lifecycle authority bound to this test app instance. */
    fixtureLifecycle: FixtureLifecycle;
  }
}

export interface FixtureAppTracker {
  markClosed(app: FastifyInstance): void;
  isClosed(app: FastifyInstance): boolean;
}

export function createFixtureAppTracker(): {
  tracker: FixtureAppTracker;
  closedApps: WeakSet<FastifyInstance>;
} {
  const closedApps = new WeakSet<FastifyInstance>();
  const tracker: FixtureAppTracker = {
    markClosed(app) {
      closedApps.add(app);
    },
    isClosed(app) {
      return closedApps.has(app);
    },
  };
  return { tracker, closedApps };
}

/**
 * Test-only Fastify plugin that binds an app instance to the fixture
 * lifecycle:
 *
 * - every HTTP request opens an "http" work token at onRequest and releases
 *   it at onResponse/onRequestAbort; requests arriving after admission closed
 *   are rejected with 503 before entering any route handler;
 * - the handler runs inside the token's async context, so derived promises
 *   created by the handler inherit the generation;
 * - `fastify.auditWrites.schedule` registers each best-effort audit write as
 *   tracked work that settles only when the write promise settles;
 * - `fastify.fixtureLifecycle` is exposed to route plugins for explicit
 *   derived-work registration.
 */
export function createFixtureAppPlugin(
  lifecycle: FixtureLifecycle,
  tracker: FixtureAppTracker,
): FastifyPluginAsync {
  return fp(async (fastify) => {
    const requestTokens = new WeakMap<FastifyRequest, FixtureWorkToken>();
    fastify.decorate("fixtureLifecycle", lifecycle);

    fastify.addHook("onRequest", (request, reply, done) => {
      let token: FixtureWorkToken;
      try {
        token = lifecycle.openWork("http");
      } catch (err) {
        if (err instanceof FixtureAdmissionClosedError) {
          reply.code(503).send({
            error: "fixture_admission_closed",
            code: err.code,
            state: err.state,
          });
          return;
        }
        done(err as Error);
        return;
      }
      requestTokens.set(request, token);
      // Callback-style done inside the async context propagates the generation
      // to the route handler and its promise continuations.
      lifecycle.bindContext(token, () => done());
    });

    const releaseRequestToken = (request: FastifyRequest) => {
      const token = requestTokens.get(request);
      if (!token) return;
      requestTokens.delete(request);
      token.release();
    };
    fastify.addHook("onResponse", (request, _reply, done) => {
      releaseRequestToken(request);
      done();
    });
    fastify.addHook("onRequestAbort", (request, done) => {
      releaseRequestToken(request);
      done();
    });

    // Replace the best-effort audit schedule with a lifecycle-tracked version
    // on THIS app's audit lifecycle. The production behavior (reject when not
    // accepting, observer error isolation) is preserved.
    const patchAuditSchedule = () => {
      if (!fastify.hasDecorator("auditWrites")) return;
      const auditWrites = fastify.auditWrites;
      const originalSchedule = auditWrites.schedule.bind(auditWrites);
      auditWrites.schedule = (task, onRejected) => {
        let token: FixtureWorkToken;
        try {
          token = lifecycle.openWork("audit-write");
        } catch (err) {
          if (err instanceof FixtureAdmissionClosedError) {
            try {
              onRejected(new AuditWriteRejectedError());
            } catch {
              // Observer errors are isolated by the production contract too.
            }
            return;
          }
          try {
            onRejected(err);
          } catch {
            // Isolated observer error.
          }
          return;
        }
        originalSchedule(
          async () => {
            try {
              await task();
            } finally {
              token.release();
            }
          },
          (error) => {
            token.release();
            onRejected(error);
          },
        );
      };
    };
    if (fastify.hasDecorator("auditWrites")) {
      patchAuditSchedule();
    } else {
      fastify.addHook("onReady", async () => {
        patchAuditSchedule();
      });
    }

    fastify.addHook("onClose", (_instance, done) => {
      tracker.markClosed(fastify);
      done();
    });
  });
}
