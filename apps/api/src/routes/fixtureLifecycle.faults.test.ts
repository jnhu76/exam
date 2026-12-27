import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import { describe, expect, it } from "vitest";
import type { IsolatedTestDb } from "@exam/db/testIsolation";
import { resolveTestDbUrl } from "@exam/db/testDb";
import { createPostgresDatabase } from "@exam/db/postgres";
import type { ApiTestDatabaseHandle } from "./testDatabase.js";
import { isWorkerDatabaseMode } from "./testDatabase.js";
import type { ResourceReleaseRecord } from "../testing/fixtureLifecycle.js";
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

interface Gate {
  promise: Promise<void>;
  resolve: () => void;
}

function gate(): Gate {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

type FaultStage =
  | "none"
  | "isolate-create"
  | "setup-connection-create"
  | "runtime-pool-create"
  | "setup-connection-end"
  | "migrate"
  | "seed"
  | "plugin"
  | "ready"
  | "identity"
  | "worker-reset"
  | "adapter-close"
  | "app-close"
  | "pool-end"
  | "schema-drop";

interface FaultSpec {
  stage?: FaultStage;
  error?: Error;
  closeGate?: { entered: Gate; release: Gate };
}

interface FaultTrace {
  events: string[];
  isolated: IsolatedTestDb[];
  connections: Array<Awaited<ReturnType<typeof createPostgresDatabase>>>;
  adapters: ApiTestDatabaseHandle[];
  apps: FastifyInstance[];
  closeAppCalls: number;
  createDatabaseCalls: number;
}

function createTrace(): FaultTrace {
  return {
    events: [],
    isolated: [],
    connections: [],
    adapters: [],
    apps: [],
    closeAppCalls: 0,
    createDatabaseCalls: 0,
  };
}

function endThrowsProxy(
  sql: Awaited<ReturnType<typeof createPostgresDatabase>>["sql"],
  error: Error,
) {
  return new Proxy(sql, {
    get(target, prop) {
      if (prop === "end") {
        return async () => {
          throw error;
        };
      }
      const value = Reflect.get(target, prop, target);
      if (typeof value === "function") return value.bind(target);
      return value;
    },
  });
}

function createFaultRuntime(
  spec: FaultSpec,
  trace: FaultTrace,
): ApiFixtureRuntime {
  const faultError = spec.error ?? new Error(`fault:${spec.stage ?? "none"}`);
  const stage = spec.stage ?? "none";
  const runtime: ApiFixtureRuntime = {
    async setupIsolatedSchema(options) {
      trace.events.push("setupIsolatedSchema");
      if (stage === "isolate-create") throw faultError;
      const iso = await apiFixtureRuntime.setupIsolatedSchema(options);
      trace.isolated.push(iso);
      if (stage === "schema-drop") {
        return {
          ...iso,
          cleanupStrict: async () => {
            throw faultError;
          },
        };
      }
      return iso;
    },
    async setupWorkerAdapter(options) {
      trace.events.push("setupWorkerAdapter");
      const adapter = await apiFixtureRuntime.setupWorkerAdapter(options);
      trace.adapters.push(adapter);
      if (stage === "worker-reset") {
        return {
          ...adapter,
          resetPostgres: async () => {
            throw faultError;
          },
        };
      }
      if (stage === "adapter-close") {
        return {
          ...adapter,
          close: async () => {
            throw faultError;
          },
        };
      }
      return adapter;
    },
    async createDatabase(databaseUrl, searchPath, options) {
      const call = trace.createDatabaseCalls;
      trace.createDatabaseCalls += 1;
      trace.events.push(`createDatabase:${call}`);
      if (stage === "setup-connection-create" && call === 0) {
        throw faultError;
      }
      if (stage === "runtime-pool-create" && call === 1) {
        throw faultError;
      }
      const conn = await apiFixtureRuntime.createDatabase(
        databaseUrl,
        searchPath,
        options,
      );
      trace.connections.push(conn);
      if (stage === "setup-connection-end" && call === 0) {
        return { db: conn.db, sql: endThrowsProxy(conn.sql, faultError) };
      }
      if (stage === "pool-end" && call === 1) {
        return { db: conn.db, sql: endThrowsProxy(conn.sql, faultError) };
      }
      return conn;
    },
    async migratePostgres(db, options) {
      trace.events.push("migrate");
      if (stage === "migrate") throw faultError;
      return apiFixtureRuntime.migratePostgres(db, options);
    },
    async seed(db, hashFn) {
      trace.events.push("seed");
      if (stage === "seed") throw faultError;
      return apiFixtureRuntime.seed(db, hashFn);
    },
    async ready(app) {
      trace.events.push("ready");
      trace.apps.push(app);
      if (stage === "ready") throw faultError;
      return apiFixtureRuntime.ready(app);
    },
    async closeApp(app) {
      trace.closeAppCalls += 1;
      trace.events.push("closeApp");
      if (!trace.apps.includes(app)) trace.apps.push(app);
      if (spec.closeGate) {
        spec.closeGate.entered.resolve();
        await spec.closeGate.release.promise;
      }
      if (stage === "app-close") throw faultError;
      return apiFixtureRuntime.closeApp(app);
    },
    async prepareSeededIdentity(args) {
      trace.events.push("prepareSeededIdentity");
      if (stage === "identity") throw faultError;
      return apiFixtureRuntime.prepareSeededIdentity(args);
    },
  };
  return runtime;
}

/** Reclaim resources whose release was intentionally faulted/retained. */
async function cleanupTrace(trace: FaultTrace): Promise<string[]> {
  const errors: string[] = [];
  for (const app of trace.apps) {
    try {
      await apiFixtureRuntime.closeApp(app);
    } catch (err) {
      const message = String(err);
      if (!message.includes("FST_ERR_REOPENED_CLOSE_SERVER")) {
        errors.push(`app close: ${message}`);
      }
    }
  }
  for (const conn of trace.connections) {
    try {
      await conn.sql.end();
    } catch (err) {
      errors.push(`connection end: ${String(err)}`);
    }
  }
  for (const iso of trace.isolated) {
    try {
      await iso.cleanupStrict();
    } catch (err) {
      const message = String(err);
      if (!message.includes("does not exist")) {
        errors.push(`schema drop: ${message}`);
      }
    }
  }
  for (const adapter of trace.adapters) {
    try {
      await adapter.close();
    } catch (err) {
      errors.push(`adapter close: ${String(err)}`);
    }
  }
  return errors;
}

function errorChain(err: unknown): unknown[] {
  const chain: unknown[] = [];
  let current: unknown = err;
  for (let depth = 0; depth < 8 && current !== undefined; depth += 1) {
    chain.push(current);
    if (typeof current === "object" && current !== null && "cause" in current) {
      current = (current as { cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return chain;
}

function releaseRecordsOf(err: unknown): readonly ResourceReleaseRecord[] {
  if (err instanceof FixtureInitializationError) return err.releaseRecords;
  if (
    typeof err === "object" &&
    err !== null &&
    "records" in err &&
    Array.isArray((err as { records?: unknown }).records)
  ) {
    return (err as { records: ResourceReleaseRecord[] }).records;
  }
  return [];
}

function statusMap(
  records: readonly ResourceReleaseRecord[],
): Map<string, string> {
  return new Map(records.map((r) => [r.name, r.status]));
}

async function schemaExists(schemaName: string): Promise<boolean> {
  const admin = await createPostgresDatabase(resolveTestDbUrl());
  try {
    const rows = await admin.sql`
      SELECT schema_name FROM information_schema.schemata
      WHERE schema_name = ${schemaName}
    `;
    return rows.length === 1;
  } finally {
    await admin.sql.end();
  }
}

const noopPlugin: FastifyPluginAsync = async (fastify) => {
  fastify.get("/ping", async () => ({ ok: true }));
};

const workerIt = isWorkerDatabaseMode() ? it : it.skip;
const fileIt = isWorkerDatabaseMode() ? it.skip : it;

/**
 * Owning fixture schema exists only in file-schema topology; in
 * worker-database mode the shared per-worker database is never dropped by a
 * single fixture.
 */
function expectedOwnedSchemaDrop(): number {
  return isWorkerDatabaseMode() ? 0 : 1;
}

function ownedDependencyResource(): "schema" | "worker-adapter" {
  return isWorkerDatabaseMode() ? "worker-adapter" : "schema";
}

async function withTraceCleanup<T>(
  trace: FaultTrace,
  body: () => Promise<T>,
): Promise<T> {
  let primary: unknown;
  try {
    return await body();
  } catch (err) {
    primary = err;
    throw err;
  } finally {
    const cleanupErrors = await cleanupTrace(trace);
    if (primary === undefined && cleanupErrors.length > 0) {
      throw new Error(`trace cleanup failed: ${cleanupErrors.join(" | ")}`);
    }
  }
}

describe("RED-08 fixture initialization failure exception safety", () => {
  const cases: Array<{
    stage: FaultStage;
    label: string;
    expectDrop: boolean;
    expectAllReleased: boolean;
    fileOnly?: boolean;
  }> = [
    {
      stage: "setup-connection-create",
      label: "createDatabase (setup connection)",
      expectDrop: true,
      expectAllReleased: true,
    },
    {
      stage: "runtime-pool-create",
      label: "createDatabase (runtime pool)",
      expectDrop: true,
      expectAllReleased: true,
    },
    {
      stage: "migrate",
      label: "migratePostgres",
      expectDrop: true,
      expectAllReleased: true,
      // Worker databases are migrated once at slot bootstrap; fixtures do not
      // run migrations, so a migrate fault is only reachable in file-schema.
      fileOnly: true,
    },
    {
      stage: "seed",
      label: "seed",
      expectDrop: true,
      expectAllReleased: true,
    },
    {
      stage: "plugin",
      label: "plugin registration",
      expectDrop: true,
      expectAllReleased: true,
    },
    {
      stage: "ready",
      label: "app.ready",
      expectDrop: true,
      expectAllReleased: true,
    },
    {
      stage: "identity",
      label: "prepareSeededIdentity (final identity/token prep)",
      expectDrop: true,
      expectAllReleased: true,
    },
  ];

  for (const testCase of cases) {
    const testFn = testCase.fileOnly ? fileIt : it;
    testFn(
      `RED-08: ${testCase.label} failure preserves the primary cause and reclaims acquired resources`,
      async () => {
        resetFixturePreparationCounters();
        const trace = createTrace();
        const fault = new Error(`init fault: ${testCase.stage}`);
        const runtime = createFaultRuntime(
          { stage: testCase.stage, error: fault },
          trace,
        );
        const routePlugin: FastifyPluginAsync =
          testCase.stage === "plugin"
            ? async () => {
                throw fault;
              }
            : noopPlugin;
        await withTraceCleanup(trace, async () => {
          let caught: unknown;
          try {
            await buildTestAppWithRuntime(routePlugin, undefined, runtime);
          } catch (err) {
            caught = err;
          }
          expect(caught).toBeInstanceOf(FixtureInitializationError);
          const initError = caught as FixtureInitializationError;
          expect(initError.code).toBe("FIXTURE_INITIALIZATION");
          expect(errorChain(initError)).toContain(fault);
          expect(initError.cleanupOutcome.error).toBeNull();
          expect(initError.releaseRecords.length).toBeGreaterThan(0);
          for (const record of initError.releaseRecords) {
            expect(record.status, `resource ${record.name}`).toBe("released");
          }
          const statuses = statusMap(initError.releaseRecords);
          expect(statuses.get(ownedDependencyResource())).toBe("released");
          const counters = getFixturePreparationCounters();
          expect(counters.dropSchema).toBe(
            testCase.expectDrop ? expectedOwnedSchemaDrop() : 0,
          );
          expect(counters.migrate).toBeGreaterThanOrEqual(0);
          if (
            testCase.stage === "plugin" ||
            testCase.stage === "ready" ||
            testCase.stage === "identity"
          ) {
            expect(trace.closeAppCalls).toBeGreaterThanOrEqual(1);
          }
          if (testCase.stage === "isolate-create") {
            expect(initError.releaseRecords).toEqual([]);
          }
        });
      },
    );
  }

  fileIt(
    "RED-08: isolate-create failure records no acquired resources and no drop",
    async () => {
      resetFixturePreparationCounters();
      const trace = createTrace();
      const fault = new Error("isolate create fault");
      const runtime = createFaultRuntime(
        { stage: "isolate-create", error: fault },
        trace,
      );
      await withTraceCleanup(trace, async () => {
        let caught: unknown;
        try {
          await buildTestAppWithRuntime(noopPlugin, undefined, runtime);
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(FixtureInitializationError);
        const initError = caught as FixtureInitializationError;
        expect(errorChain(initError)).toContain(fault);
        expect(initError.releaseRecords).toEqual([]);
        expect(getFixturePreparationCounters().dropSchema).toBe(0);
      });
    },
  );

  it("RED-08: setup connection release failure is observable and retains the dependent schema (dependent not dropped unsafely)", async () => {
    resetFixturePreparationCounters();
    const trace = createTrace();
    const fault = new Error("setup connection end fault");
    const runtime = createFaultRuntime(
      { stage: "setup-connection-end", error: fault },
      trace,
    );
    await withTraceCleanup(trace, async () => {
      let caught: unknown;
      try {
        await buildTestAppWithRuntime(noopPlugin, undefined, runtime);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(FixtureInitializationError);
      const initError = caught as FixtureInitializationError;
      expect(errorChain(initError)).toContain(fault);
      const statuses = statusMap(initError.releaseRecords);
      expect(statuses.get("setup-connection")).toBe("failed");
      expect(initError.cleanupOutcome.error).not.toBeNull();
      expect(getFixturePreparationCounters().dropSchema).toBe(0);
      if (isWorkerDatabaseMode()) {
        // The worker adapter owns only its own reset connection; it is
        // independent of the dead setup connection and is still reclaimed.
        expect(statuses.get("worker-adapter")).toBe("released");
        expect(
          initError.cleanupOutcome.retained.map((r) => r.name),
        ).not.toContain("worker-adapter");
      } else {
        expect(statuses.get("schema")).toBe("skipped");
        expect(initError.cleanupOutcome.retained.map((r) => r.name)).toContain(
          "schema",
        );
        const iso = trace.isolated[0];
        expect(iso).toBeDefined();
        expect(await schemaExists(iso!.schemaName)).toBe(true);
      }
    });
  });
});

describe("RED-09 cleanup partial failure visibility and dependency retention", () => {
  it("RED-09: app.close failure is observable, preserves cause, retains dependents, and is not retried or reported as success", async () => {
    resetFixturePreparationCounters();
    const trace = createTrace();
    const fault = new Error("app close fault");
    const runtime = createFaultRuntime(
      { stage: "app-close", error: fault },
      trace,
    );
    await withTraceCleanup(trace, async () => {
      const ctx = await buildTestAppWithRuntime(noopPlugin, undefined, runtime);
      let caught: unknown;
      try {
        await ctx.cleanup();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      const cleanupError = caught as Error & {
        cause?: unknown;
        records?: ResourceReleaseRecord[];
      };
      expect(cleanupError.cause).toBe(fault);
      expect(cleanupError.message).toContain("release app:primary failed");
      const statuses = statusMap(cleanupError.records ?? []);
      expect(statuses.get("app:primary")).toBe("failed");
      expect(statuses.get("runtime-pool")).toBe("skipped");
      if (isWorkerDatabaseMode()) {
        expect(statuses.get("worker-adapter")).toBe("released");
      } else {
        expect(statuses.get("schema")).toBe("skipped");
      }
      expect(ctx.lifecycle.state).toBe("failed");
      expect(getFixturePreparationCounters().dropSchema).toBe(0);
      // The close attempt happened once; dependents were retained, and a
      // repeated cleanup rejects with the same terminal failure.
      expect(trace.closeAppCalls).toBe(1);
      await expect(ctx.cleanup()).rejects.toBe(caught);
      expect(trace.closeAppCalls).toBe(1);
    });
  });

  it("RED-09: conn.sql.end failure is observable, releases independent resources (app), and retains dependent schema", async () => {
    resetFixturePreparationCounters();
    const trace = createTrace();
    const fault = new Error("pool end fault");
    const runtime = createFaultRuntime(
      { stage: "pool-end", error: fault },
      trace,
    );
    await withTraceCleanup(trace, async () => {
      const ctx = await buildTestAppWithRuntime(noopPlugin, undefined, runtime);
      let caught: unknown;
      try {
        await ctx.cleanup();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      const cleanupError = caught as Error & {
        cause?: unknown;
        records?: ResourceReleaseRecord[];
      };
      expect(cleanupError.cause).toBe(fault);
      expect(cleanupError.message).toContain("release runtime-pool failed");
      const statuses = statusMap(cleanupError.records ?? []);
      expect(statuses.get("app:primary")).toBe("released");
      expect(statuses.get("runtime-pool")).toBe("failed");
      if (isWorkerDatabaseMode()) {
        expect(statuses.get("worker-adapter")).toBe("released");
      } else {
        expect(statuses.get("schema")).toBe("skipped");
        const iso = trace.isolated[0];
        expect(await schemaExists(iso!.schemaName)).toBe(true);
      }
      expect(ctx.lifecycle.state).toBe("failed");
      expect(getFixturePreparationCounters().dropSchema).toBe(0);
    });
  });

  fileIt(
    "RED-09: schema DROP failure is observable after independent app/pool release and leaves the schema recoverable",
    async () => {
      resetFixturePreparationCounters();
      const trace = createTrace();
      const fault = new Error("schema drop fault");
      const runtime = createFaultRuntime(
        { stage: "schema-drop", error: fault },
        trace,
      );
      await withTraceCleanup(trace, async () => {
        const ctx = await buildTestAppWithRuntime(
          noopPlugin,
          undefined,
          runtime,
        );
        let caught: unknown;
        try {
          await ctx.cleanup();
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(Error);
        const cleanupError = caught as Error & {
          cause?: unknown;
          records?: ResourceReleaseRecord[];
        };
        expect(cleanupError.cause).toBe(fault);
        expect(cleanupError.message).toContain("release schema failed");
        const statuses = statusMap(cleanupError.records ?? []);
        expect(statuses.get("app:primary")).toBe("released");
        expect(statuses.get("runtime-pool")).toBe("released");
        expect(statuses.get("schema")).toBe("failed");
        expect(ctx.lifecycle.state).toBe("failed");
        const iso = trace.isolated[0];
        expect(iso).toBeDefined();
        // The faulted DROP did not remove the schema; the failure is visible.
        expect(await schemaExists(iso!.schemaName)).toBe(true);
      });
    },
  );

  workerIt(
    "RED-09: adapter.close failure is observable while independent app/pool resources are released (worker-database topology)",
    async () => {
      resetFixturePreparationCounters();
      const trace = createTrace();
      const fault = new Error("adapter close fault");
      const runtime = createFaultRuntime(
        { stage: "adapter-close", error: fault },
        trace,
      );
      await withTraceCleanup(trace, async () => {
        const ctx = await buildTestAppWithRuntime(
          noopPlugin,
          undefined,
          runtime,
        );
        let caught: unknown;
        try {
          await ctx.cleanup();
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(Error);
        const cleanupError = caught as Error & {
          cause?: unknown;
          records?: ResourceReleaseRecord[];
        };
        expect(cleanupError.cause).toBe(fault);
        const statuses = statusMap(cleanupError.records ?? []);
        expect(statuses.get("app:primary")).toBe("released");
        expect(statuses.get("runtime-pool")).toBe("released");
        expect(statuses.get("worker-adapter")).toBe("failed");
        expect(ctx.lifecycle.state).toBe("failed");
      });
    },
  );

  it("RED-09: primary business failure plus cleanup failure keeps both errors observable without masking the original", async () => {
    resetFixturePreparationCounters();
    const trace = createTrace();
    const fault = new Error("cleanup app close fault");
    const runtime = createFaultRuntime(
      { stage: "app-close", error: fault },
      trace,
    );
    await withTraceCleanup(trace, async () => {
      const ctx = await buildTestAppWithRuntime(noopPlugin, undefined, runtime);
      const primaryError = new Error("primary business failure");
      let observedPrimary: unknown;
      let observedCleanup: unknown;
      try {
        try {
          throw primaryError;
        } finally {
          try {
            await ctx.cleanup();
          } catch (cleanupErr) {
            // Capture cleanup failure separately; the primary business
            // failure stays the propagating error.
            observedCleanup = cleanupErr;
          }
        }
      } catch (err) {
        observedPrimary = err;
      }
      expect(observedPrimary).toBe(primaryError);
      expect(observedCleanup).toBeInstanceOf(Error);
      expect((observedCleanup as Error & { cause?: unknown }).cause).toBe(
        fault,
      );
      const statuses = statusMap(releaseRecordsOf(observedCleanup));
      expect(statuses.get("app:primary")).toBe("failed");
    });
  });
});

describe("RED-10 repeated/concurrent cleanup and reset+dispose interaction", () => {
  it("RED-10: concurrent cleanup callers share one execution and outcome; no duplicate close/drop and no early success", async () => {
    resetFixturePreparationCounters();
    const trace = createTrace();
    const closeGate = { entered: gate(), release: gate() };
    const runtime = createFaultRuntime({ stage: "none", closeGate }, trace);
    let ctx: Awaited<ReturnType<typeof buildTestAppWithRuntime>> | undefined;
    let primary: unknown;
    try {
      ctx = await buildTestAppWithRuntime(noopPlugin, undefined, runtime);
      const first = ctx.cleanup();
      let firstSettled = false;
      void first.then(
        () => {
          firstSettled = true;
        },
        () => {
          firstSettled = true;
        },
      );
      await closeGate.entered.promise;
      expect(firstSettled).toBe(false);
      expect(ctx.lifecycle.state).toBe("disposing");
      const second = ctx.cleanup();
      const third = ctx.cleanup();
      expect(second).toBe(first);
      expect(third).toBe(first);
      expect(firstSettled).toBe(false);
      closeGate.release.resolve();
      await Promise.all([first, second, third]);
      expect(firstSettled).toBe(true);
      expect(trace.closeAppCalls).toBe(1);
      expect(getFixturePreparationCounters().dropSchema).toBe(
        expectedOwnedSchemaDrop(),
      );
      expect(ctx.lifecycle.disposeCount).toBe(1);
      expect(ctx.lifecycle.state).toBe("disposed");
      // After success, further callers resolve with no side effects.
      await ctx.cleanup();
      await ctx.cleanup();
      expect(trace.closeAppCalls).toBe(1);
      expect(getFixturePreparationCounters().dropSchema).toBe(
        expectedOwnedSchemaDrop(),
      );
    } catch (err) {
      primary = err;
      throw err;
    } finally {
      const cleanupErrors = await cleanupTrace(trace);
      if (primary === undefined && cleanupErrors.length > 0) {
        throw new Error(`trace cleanup failed: ${cleanupErrors.join(" | ")}`);
      }
    }
  });

  it("RED-10: concurrent and later cleanup after failure share the rejection and never convert failure to success or rerun release", async () => {
    resetFixturePreparationCounters();
    const trace = createTrace();
    const closeGate = { entered: gate(), release: gate() };
    const fault = new Error("gated app close fault");
    const runtime = createFaultRuntime(
      { stage: "app-close", error: fault, closeGate },
      trace,
    );
    await withTraceCleanup(trace, async () => {
      const ctx = await buildTestAppWithRuntime(noopPlugin, undefined, runtime);
      const first = ctx.cleanup();
      const second = ctx.cleanup();
      let firstSettled = false;
      void first.then(
        () => {
          firstSettled = true;
        },
        () => {
          firstSettled = true;
        },
      );
      await closeGate.entered.promise;
      expect(firstSettled).toBe(false);
      expect(second).toBe(first);
      closeGate.release.resolve();
      const firstOutcome = await first.then(
        () => ({ ok: true as const }),
        (err: unknown) => ({ ok: false as const, err }),
      );
      const secondOutcome = await second.then(
        () => ({ ok: true as const }),
        (err: unknown) => ({ ok: false as const, err }),
      );
      expect(firstOutcome.ok).toBe(false);
      expect(secondOutcome.ok).toBe(false);
      if (!firstOutcome.ok && !secondOutcome.ok) {
        expect(secondOutcome.err).toBe(firstOutcome.err);
      }
      const laterOutcome = await ctx.cleanup().then(
        () => ({ ok: true as const }),
        (err: unknown) => ({ ok: false as const, err }),
      );
      expect(laterOutcome.ok).toBe(false);
      if (!firstOutcome.ok && !laterOutcome.ok) {
        expect(laterOutcome.err).toBe(firstOutcome.err);
      }
      expect(trace.closeAppCalls).toBe(1);
      expect(getFixturePreparationCounters().dropSchema).toBe(0);
    });
  });

  it("RED-10: simultaneous reset + dispose serializes dispose after the in-flight reset and releases resources exactly once", async () => {
    resetFixturePreparationCounters();
    const trace = createTrace();
    const runtime = createFaultRuntime({ stage: "none" }, trace);
    let ctx: Awaited<ReturnType<typeof buildTestAppWithRuntime>> | undefined;
    try {
      ctx = await buildTestAppWithRuntime(noopPlugin, undefined, runtime);
      const resetEntered = gate();
      const resetRelease = gate();
      const events: string[] = [];
      const resetPromise = ctx.withQuiescentReset(
        "red10-reset",
        async ({ proof }) => {
          events.push(`reset-start:${proof.generation}`);
          resetEntered.resolve();
          await resetRelease.promise;
          events.push("reset-end");
        },
        { timeoutMs: 10_000 },
      );
      await resetEntered.promise;
      const originalCloseApp = runtime.closeApp;
      runtime.closeApp = async (app) => {
        events.push("closeApp");
        return originalCloseApp(app);
      };
      const cleanupFirst = ctx.cleanup();
      const cleanupSecond = ctx.cleanup();
      expect(cleanupSecond).toBe(cleanupFirst);
      expect(events).toEqual(["reset-start:1"]);
      resetRelease.resolve();
      await Promise.all([resetPromise, cleanupFirst, cleanupSecond]);
      expect(events).toEqual(["reset-start:1", "reset-end", "closeApp"]);
      expect(trace.closeAppCalls).toBe(1);
      expect(getFixturePreparationCounters().dropSchema).toBe(
        expectedOwnedSchemaDrop(),
      );
      expect(ctx.lifecycle.disposeCount).toBe(1);
      expect(ctx.lifecycle.resetCount).toBe(1);
      expect(ctx.lifecycle.state).toBe("disposed");
    } catch (err) {
      throw err;
    } finally {
      const cleanupErrors = await cleanupTrace(trace);
      if (cleanupErrors.length > 0 && trace.closeAppCalls === 0) {
        throw new Error(`trace cleanup failed: ${cleanupErrors.join(" | ")}`);
      }
    }
  });

  it("RED-10: a failed in-flight reset still lets simultaneous dispose reclaim resources without reporting reset success", async () => {
    resetFixturePreparationCounters();
    const trace = createTrace();
    const runtime = createFaultRuntime({ stage: "none" }, trace);
    await withTraceCleanup(trace, async () => {
      const ctx = await buildTestAppWithRuntime(noopPlugin, undefined, runtime);
      const resetEntered = gate();
      const resetRelease = gate();
      const resetFault = new Error("reset operation fault");
      const resetPromise = ctx.withQuiescentReset(
        "red10-reset-failure",
        async () => {
          resetEntered.resolve();
          await resetRelease.promise;
          throw resetFault;
        },
        { timeoutMs: 10_000 },
      );
      await resetEntered.promise;
      const cleanup = ctx.cleanup();
      resetRelease.resolve();
      await expect(resetPromise).rejects.toBe(resetFault);
      await cleanup;
      expect(trace.closeAppCalls).toBe(1);
      expect(getFixturePreparationCounters().dropSchema).toBe(
        expectedOwnedSchemaDrop(),
      );
      expect(ctx.lifecycle.state).toBe("disposed");
    });
  });
});
