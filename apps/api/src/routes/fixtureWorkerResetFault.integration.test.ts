import type { FastifyPluginAsync } from "fastify";
import { describe, expect, it } from "vitest";
import type { ApiTestDatabaseHandle } from "./testDatabase.js";
import {
  FixtureInitializationError,
  apiFixtureRuntime,
  buildTestAppWithRuntime,
  type ApiFixtureRuntime,
} from "./testHelpers.js";
import {
  getFixturePreparationCounters,
  resetFixturePreparationCounters,
} from "../testing/fixtureInstrumentation.js";

/**
 * RED-08 worker-database topology: adapter.resetPostgres() fails on the
 * fresh-file first build. Kept in its own file because the fixture's
 * business-data reset runs at most once per file; this test must observe that
 * first reset attempt.
 *
 * Runs only under TEST_DB_ISOLATION=worker-database (file-schema never calls
 * resetPostgres).
 */
const workerIt =
  process.env.TEST_DB_ISOLATION?.trim() === "worker-database" ? it : it.skip;

const noopPlugin: FastifyPluginAsync = async (fastify) => {
  fastify.get("/ping", async () => ({ ok: true }));
};

describe("RED-08 fixture initialization failure: worker reset", () => {
  workerIt(
    "RED-08: worker adapter resetPostgres failure closes the adapter and preserves the cause",
    async () => {
      resetFixturePreparationCounters();
      const fault = new Error("worker reset fault");
      let resetAttempts = 0;
      let closeAttempts = 0;
      const adapters: ApiTestDatabaseHandle[] = [];
      const runtime: ApiFixtureRuntime = {
        ...apiFixtureRuntime,
        async setupWorkerAdapter(options) {
          const adapter = await apiFixtureRuntime.setupWorkerAdapter(options);
          adapters.push(adapter);
          return {
            ...adapter,
            async resetPostgres() {
              resetAttempts += 1;
              throw fault;
            },
            async close() {
              closeAttempts += 1;
              await adapter.close();
            },
          };
        },
      };

      let caught: unknown;
      try {
        await buildTestAppWithRuntime(noopPlugin, undefined, runtime);
      } catch (err) {
        caught = err;
      } finally {
        for (const adapter of adapters) {
          await adapter.close();
        }
      }

      expect(caught).toBeInstanceOf(FixtureInitializationError);
      const initError = caught as FixtureInitializationError;
      expect(initError.code).toBe("FIXTURE_INITIALIZATION");
      expect(errorChainContains(initError, fault)).toBe(true);
      expect(initError.cleanupOutcome.error).toBeNull();
      expect(initError.releaseRecords.map((r) => r.name)).toEqual([
        "worker-adapter",
      ]);
      expect(initError.releaseRecords[0]?.status).toBe("released");
      expect(resetAttempts).toBe(1);
      expect(getFixturePreparationCounters().resetPostgres).toBe(1);
      expect(getFixturePreparationCounters().dropSchema).toBe(0);
      expect(closeAttempts).toBe(1);
    },
  );
});

function errorChainContains(err: unknown, target: Error): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 8 && current !== undefined; depth += 1) {
    if (current === target) return true;
    if (typeof current === "object" && current !== null && "cause" in current) {
      current = (current as { cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return false;
}
