import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { AddressInfo } from "node:net";
import {
  isWorkerDatabaseMode,
  setupApiTestDatabaseFromEnv,
} from "../routes/testDatabase.js";
import {
  awaitChildReady,
  HarnessError,
  healthState,
  isProcessAlive,
  isReleaseAuthorized,
  killHard,
  makeLaunchFixture,
  releaseProofFor,
  runStopSequence,
  spawnApiServer,
  stopGracefully,
  wireChildFacts,
  type ChildLaunch,
  type GracefulStopResult,
  type SpawnedApiServer,
  type StopSequenceOutcome,
} from "./restartProcessHarness.js";

/**
 * Process-lifecycle contract of the spawn harness (#724, #1119 T1, round-2
 * R1/R2/R5 lifecycle unification). TWO test layers, one implementation:
 *
 * 1. DETERMINISTIC layer (plain describe, runs in every lane): the
 *    readiness commit gates and the stop state machine are driven with
 *    caller-controlled deferred exits, deferred health probes, injected
 *    monotonic clocks and controllable signal dispatch — the same exported
 *    implementation the real path runs (INV-08). Event ORDER decides every
 *    verdict; machine load cannot flip an outcome (TA-08).
 *
 * 2. REAL-CHILD layer (worker-database lane only): genuine OS children of
 *    the production entry prove real signal delivery, real exit events,
 *    real port release and real failure recovery. The escalation test uses
 *    a child that installs a SIGTERM handler BEFORE announcing readiness
 *    (stdout barrier) — the signal disposition itself makes the TERM budget
 *    expiry structural, not a load race.
 *
 * Owner: this file. The suites consuming the harness for durability
 * evidence remain `runtime/processRestartDeadline.process.test.ts`,
 * `routes/admissions.durability.process.test.ts`, `server.shutdown.test.ts`
 * and `server.requestId.test.ts`.
 *
 * LANE CONTRACT (docs/standards/testing.md §5.2): the real-child layer
 * resolves the database from TEST_DATABASE_URL alone → worker-database
 * isolation (skip at collection time in the file-schema lane). The
 * deterministic layer needs no database at all.
 */

const workerDbDescribe = isWorkerDatabaseMode() ? describe : describe.skip;

/** Foreign server answering exactly what the harness health probe accepts. */
function startForeignHealthServer(): Promise<{
  port: number;
  close: () => Promise<void>;
}> {
  const server = createHttpServer((req, res) => {
    if (req.url === "/api/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        port,
        close: () =>
          new Promise<void>((resolvePromise) =>
            server.close(() => resolvePromise()),
          ),
      });
    });
  });
}

// ════════════════════════════════════════════════════════════════════
// Layer 1 — DETERMINISTIC lifecycle contracts (no real process needed)
// ════════════════════════════════════════════════════════════════════

type DeferredExit = {
  promise: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  resolve: (exit: {
    code: number | null;
    signal: NodeJS.Signals | null;
  }) => void;
};

function deferredExit(): DeferredExit {
  let resolve!: DeferredExit["resolve"];
  const promise = new Promise<
    DeferredExit["promise"] extends Promise<infer E> ? E : never
  >((r) => {
    resolve = r as DeferredExit["resolve"];
  });
  return { promise, resolve };
}

/** An awaitChildReady launch with the child's OWN listen record pre-written. */
function listeningLaunchFixture(exit: DeferredExit): ChildLaunch {
  return makeLaunchFixture({
    pid: 32123,
    port: null,
    logText: "Server listening at http://127.0.0.1:45678\n",
    exitEventPromise: exit.promise,
  });
}

describe("readiness commit gates (INV-01, R1 — deterministic)", () => {
  it("A: probe pending → child exits → probe answers ok ⇒ Ready is REFUSED", async () => {
    const exit = deferredExit();
    const launch = listeningLaunchFixture(exit);
    let resolveProbe!: (state: "ok") => void;
    const probePromise = new Promise<"ok">((r) => {
      resolveProbe = r;
    });
    // Barrier: the readiness attempt must be INSIDE the health probe (probe
    // in flight) when the child exits — the exact interleaving INV-01
    // refuses, not an exit that simply beat the probe to the start.
    let probeEntered!: () => void;
    const probeInFlight = new Promise<void>((r) => {
      probeEntered = r;
    });
    const readiness = awaitChildReady(launch, 45_000, {
      probe: async () => {
        probeEntered();
        return probePromise;
      },
      sleep: async () => {},
    });
    await probeInFlight;
    // The child dies while the health probe is in flight.
    exit.resolve({ code: 1, signal: null });
    await expect(readiness).rejects.toThrow(HarnessError);
    await expect(readiness).rejects.toThrow(
      /exited after listening.*answering \/api\/health/,
    );
    // The late, healthy answer must never commit — release it and prove the
    // verdict is already fixed (the rejected promise does not change).
    resolveProbe("ok");
    const verdict = await readiness.catch((e: unknown) => e);
    expect(verdict).toBeInstanceOf(HarnessError);
  });

  it("B: probe pending → startup budget elapses → probe answers ok ⇒ REFUSED (timeout is a verdict)", async () => {
    const exit = deferredExit(); // child never exits
    const launch = listeningLaunchFixture(exit);
    let monotonic = 1_000;
    let resolveProbe!: (state: "ok") => void;
    const probePromise = new Promise<"ok">((r) => {
      resolveProbe = r;
    });
    let probeEntered!: () => void;
    const probeInFlight = new Promise<void>((r) => {
      probeEntered = r;
    });
    const readiness = awaitChildReady(launch, 5_000, {
      probe: async () => {
        probeEntered();
        return probePromise;
      },
      monotonicMs: () => monotonic,
      sleep: async () => {},
    });
    await probeInFlight;
    // The budget elapses while the probe is still pending…
    monotonic = 1_000 + 5_001;
    // …and the healthy answer arrives only AFTER the budget elapsed.
    resolveProbe("ok");
    await expect(readiness).rejects.toThrow(
      /answered only after the startup budget elapsed/,
    );
  });

  it("C: listening record → probe answers ok within budget ⇒ Ready commits (normal path)", async () => {
    const exit = deferredExit();
    const launch = listeningLaunchFixture(exit);
    const port = await awaitChildReady(launch, 45_000, {
      probe: async () => "ok",
      sleep: async () => {},
    });
    expect(port).toBe(45678);
  });

  it("D: no child-owned listen record ⇒ Ready can never commit (foreign health is unreachable)", async () => {
    const exit = deferredExit();
    // No listen record: a foreign server could answer /api/health all day —
    // the first gate never opens because the OWNERSHIP record is missing.
    const launch = makeLaunchFixture({
      pid: 32123,
      port: null,
      logText: "",
      exitEventPromise: exit.promise,
    });
    let monotonic = 0;
    const readiness = awaitChildReady(launch, 1_000, {
      // A foreign-health-shaped probe: irrelevant — phase 1 never passes.
      probe: async () => "ok",
      monotonicMs: () => monotonic,
      sleep: async () => {
        monotonic += 2_000;
      },
    });
    await expect(readiness).rejects.toThrow(/never reported listening/);
  });

  it("E (F2): a never-settling health probe is actively aborted and rejected when the startup budget elapses", async () => {
    const exit = deferredExit();
    const launch = listeningLaunchFixture(exit);
    let probeSignal: AbortSignal | undefined;
    const startedAt = performance.now();
    const readiness = awaitChildReady(launch, 80, {
      probe: async (_baseUrl, signal) => {
        probeSignal = signal;
        // Never settles on its own — only the deadline can end this probe.
        return new Promise<"ok">(() => {});
      },
      sleep: async () => {},
    });
    await expect(readiness).rejects.toThrow(/\/api\/health never answered/);
    // The budget ended the wait AND cancelled the in-flight probe; it did
    // not merely reject a late result.
    expect(performance.now() - startedAt).toBeLessThan(2_000);
    expect(probeSignal?.aborted).toBe(true);
  });
});

describe("stop state machine (INV-02/03/05, R2/R5 — deterministic)", () => {
  const EXIT_OK = { code: 0, signal: null };

  function makeDeps(opts: {
    exits: Array<{ code: number | null; signal: NodeJS.Signals | null } | null>;
    failSignals?: NodeJS.Signals[];
    now?: number[];
  }) {
    const signals: NodeJS.Signals[] = [];
    let exitIndex = 0;
    let nowIndex = 0;
    let now = 10_000;
    return {
      signals,
      deps: {
        sendSignal: (signal: NodeJS.Signals) => {
          signals.push(signal);
          if (opts.failSignals?.includes(signal)) {
            throw new Error(`dispatch refused: ${signal}`);
          }
        },
        waitForExit: async () => opts.exits[exitIndex++] ?? null,
        monotonicMs: () => {
          const stamp = opts.now?.[nowIndex++];
          if (stamp !== undefined) now = stamp;
          return now;
        },
      },
    };
  }

  it("confirms a natural exit without escalation", async () => {
    const { deps, signals } = makeDeps({ exits: [EXIT_OK] });
    const outcome: StopSequenceOutcome = await runStopSequence(deps, {
      termBudgetMs: 10_000,
      killBudgetMs: 10_000,
    });
    expect(outcome.verdict).toBe("confirmed");
    if (outcome.verdict === "confirmed") {
      expect(outcome.escalatedToKill).toBe(false);
      expect(outcome.exit).toEqual(EXIT_OK);
    }
    expect(signals).toEqual(["SIGTERM"]);
  });

  it("does NOT escalate before the TERM budget elapses, then escalates exactly once", async () => {
    const { deps, signals } = makeDeps({ exits: [null, EXIT_OK] });
    const outcome = await runStopSequence(deps, {
      termBudgetMs: 10_000,
      killBudgetMs: 10_000,
    });
    expect(outcome.verdict).toBe("confirmed");
    if (outcome.verdict === "confirmed") {
      expect(outcome.escalatedToKill).toBe(true);
    }
    // The escalation order is structural: TERM first, KILL only after the
    // budget expired — never two signals before one budget check.
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("an unconfirmable exit yields the unconfirmed verdict — and the late exit is still observable afterwards", async () => {
    const late = deferredExit();
    const { deps, signals } = makeDeps({ exits: [null, null] });
    const outcome = await runStopSequence(deps, {
      termBudgetMs: 10,
      killBudgetMs: 10,
    });
    expect(outcome.verdict).toBe("unconfirmed");
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
    // INV-03: the budget expiry was not a termination — the process may
    // still die later, and the exit fact remains observable for whoever
    // holds the exit promise.
    late.resolve({ code: null, signal: "SIGKILL" });
    await expect(late.promise).resolves.toEqual({
      code: null,
      signal: "SIGKILL",
    });
  });

  it("a failed TERM dispatch is recorded as an operation error, not an exit (INV-02)", async () => {
    const { deps, signals } = makeDeps({
      exits: [EXIT_OK],
      failSignals: ["SIGTERM"],
    });
    const outcome = await runStopSequence(deps, {
      termBudgetMs: 10_000,
      killBudgetMs: 10_000,
    });
    expect(outcome.verdict).toBe("confirmed");
    expect(signals).toEqual(["SIGTERM"]);
    expect(outcome.operationErrors.join(" ")).toMatch(
      /SIGTERM dispatch failed/,
    );
  });

  it("a failed KILL dispatch after budget expiry is recorded; the sequence still waits for the exit fact", async () => {
    const { deps, signals } = makeDeps({
      exits: [null, null],
      failSignals: ["SIGKILL"],
    });
    const outcome = await runStopSequence(deps, {
      termBudgetMs: 10,
      killBudgetMs: 10,
    });
    expect(outcome.verdict).toBe("unconfirmed");
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(outcome.operationErrors.join(" ")).toMatch(
      /SIGKILL dispatch failed/,
    );
  });

  it("repeated sequences against an already-settled exit confirm idempotently", async () => {
    const { deps, signals } = makeDeps({
      exits: [EXIT_OK, EXIT_OK],
      failSignals: ["SIGTERM"],
    });
    const first = await runStopSequence(deps, {
      termBudgetMs: 10_000,
      killBudgetMs: 10_000,
    });
    const second = await runStopSequence(deps, {
      termBudgetMs: 10_000,
      killBudgetMs: 10_000,
    });
    expect(first.verdict).toBe("confirmed");
    expect(second.verdict).toBe("confirmed");
    // The repeat dispatch fails (process gone) but the exit fact is the
    // same settled fact — same events, same outcome (INV-08).
    expect(signals).toEqual(["SIGTERM", "SIGTERM"]);
    if (second.verdict === "confirmed") {
      expect(second.exit).toEqual(EXIT_OK);
    }
  });
});

describe("child fact wiring (INV-02/05, R2 — deterministic)", () => {
  async function settlesWithinTick<T>(promise: Promise<T>): Promise<boolean> {
    const raced = await Promise.race([
      promise.then(() => true),
      Promise.resolve(null).then(() => false),
    ]);
    return raced === true;
  }

  it("a runtime operation error on a LIVE spawned child is recorded, never an exit fact", async () => {
    const emitter = new EventEmitter();
    const facts = wireChildFacts(emitter);
    emitter.emit("spawn");
    emitter.emit("error", new Error("kill EPERM"));
    // Not an exit: the exit promise stays pending and the error is diagnostic.
    expect(await settlesWithinTick(facts.exitEventPromise)).toBe(false);
    expect(await settlesWithinTick(facts.spawnFailurePromise)).toBe(false);
    expect(facts.getLastOperationError()?.message).toContain("kill EPERM");
    // Later, the real exit event settles the exit fact.
    emitter.emit("exit", 0, null);
    await expect(facts.exitEventPromise).resolves.toEqual({
      code: 0,
      signal: null,
    });
  });

  it("an error before the spawn event is a spawn failure; no exit fact is ever fabricated", async () => {
    const emitter = new EventEmitter();
    const facts = wireChildFacts(emitter);
    emitter.emit("error", new Error("spawn ENOENT"));
    expect(await settlesWithinTick(facts.spawnFailurePromise)).toBe(true);
    expect(await settlesWithinTick(facts.exitEventPromise)).toBe(false);
    await expect(facts.spawnFailurePromise).resolves.toMatchObject({
      message: expect.stringContaining("ENOENT"),
    });
    // The never-created fact authorizes release; the exit stays unobserved.
    expect(facts.getLastOperationError()).toBeNull();
  });

  it("isReleaseAuthorized: only a POSITIVE release proof authorizes release — default deny (F3, INV-05)", () => {
    const confirmed = new HarnessError("exited");
    confirmed.releaseProof = {
      kind: "exit-confirmed",
      exit: { code: 0, signal: null },
    };
    expect(isReleaseAuthorized(confirmed)).toBe(true);
    expect(releaseProofFor(confirmed)).toEqual(confirmed.releaseProof);

    const neverCreated = new HarnessError("never created");
    neverCreated.releaseProof = { kind: "never-created" };
    expect(isReleaseAuthorized(neverCreated)).toBe(true);
    expect(releaseProofFor(neverCreated)).toEqual({ kind: "never-created" });

    // Default deny: absence of proof is NOT authorization.
    expect(isReleaseAuthorized(new HarnessError("no proof"))).toBe(false);
    expect(releaseProofFor(new HarnessError("no proof"))).toBeNull();
    expect(isReleaseAuthorized(new Error("unknown failure"))).toBe(false);
    expect(isReleaseAuthorized("some string")).toBe(false);
    expect(isReleaseAuthorized(undefined)).toBe(false);
  });
});

describe("stop idempotency & process identity (F4 — deterministic)", () => {
  it("stopGracefully on an already-exited server returns the exit fact WITHOUT sending any signal", async () => {
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      const stub: SpawnedApiServer = {
        pid: 424242,
        port: 0,
        baseUrl: "http://127.0.0.1:0",
        exitPromise: Promise.resolve({ code: 0, signal: null }),
        logFile: "(stub)",
        outputText: () => "",
      };
      const first = await stopGracefully(stub);
      expect(first.code).toBe(0);
      expect(first.escalatedToKill).toBe(false);
      // Already exited → ownership lost → NO signal (and repeats share it).
      const second = await stopGracefully(stub);
      expect(second.code).toBe(0);
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
    }
  });

  it("an unconfirmed stop keeps no release proof; repeated calls share the rejection without new signals", async () => {
    const neverExit = new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>(() => {});
    const signals: NodeJS.Signals[] = [];
    const killSpy = vi.spyOn(process, "kill").mockImplementation(((
      _pid: number,
      sig?: NodeJS.Signals | number,
    ) => {
      if (sig === "SIGTERM" || sig === "SIGKILL") signals.push(sig);
      return true;
    }) as typeof process.kill);
    try {
      const stub: SpawnedApiServer = {
        pid: 424243,
        port: 0,
        baseUrl: "http://127.0.0.1:0",
        exitPromise: neverExit,
        logFile: "(stub)",
        outputText: () => "",
      };
      const first = stopGracefully(stub, {
        termBudgetMs: 10,
        killBudgetMs: 10,
      });
      const second = stopGracefully(stub, {
        termBudgetMs: 10,
        killBudgetMs: 10,
      });
      await expect(first).rejects.toThrow(/did not confirm exit/);
      await expect(second).rejects.toThrow(/did not confirm exit/);
      // Unconfirmed: NO positive proof → release stays denied.
      const err = await first.catch((e: unknown) => e);
      expect(releaseProofFor(err)).toBeNull();
      // Shared attempt: TERM once, KILL once — never duplicated per call.
      expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
    } finally {
      killSpy.mockRestore();
    }
  });
});

// ════════════════════════════════════════════════════════════════════
// Layer 2 — REAL-CHILD integration contracts (worker-database lane)
// ════════════════════════════════════════════════════════════════════

workerDbDescribe(
  "process harness owned-readiness contract (#724, #1119 T1 round 2)",
  () => {
    let workerUrl = "";
    let cleanupHandle: Awaited<
      ReturnType<typeof setupApiTestDatabaseFromEnv>
    > | null = null;
    /** Safety net only — each test stops the servers it booted. */
    const liveServers: SpawnedApiServer[] = [];

    beforeAll(async () => {
      cleanupHandle = await setupApiTestDatabaseFromEnv({
        namespace: "harness-ownership",
      });
      workerUrl = cleanupHandle.databaseUrl;
    }, 30_000);

    afterAll(async () => {
      const failures: unknown[] = [];
      for (const server of liveServers) {
        try {
          if (isProcessAlive(server.pid)) await killHard(server);
        } catch (err) {
          // R8: a safety-net stop that cannot confirm the exit must not be
          // silent — collect and fail the hook loudly.
          failures.push(err);
        }
      }
      if (failures.length > 0) {
        throw new Error(
          `afterAll safety-net stops could not confirm exit: ${failures.map(String).join("; ")}`,
        );
      }
      await cleanupHandle?.close();
    }, 30_000);

    it("T1: a foreign healthy server on the requested port can never satisfy the expected child", async () => {
      // Hold-then-collide: the foreign server OWNS its kernel-assigned port
      // before the launch — no candidate window, deterministic loss.
      const foreign = await startForeignHealthServer();
      const port = foreign.port;
      try {
        let rejection: unknown;
        const startedAt = performance.now();
        try {
          await spawnApiServer({ port, databaseUrl: workerUrl });
        } catch (err) {
          rejection = err;
        }
        const elapsed = performance.now() - startedAt;

        expect(rejection).toBeInstanceOf(HarnessError);
        const message = (rejection as Error).message;
        // Attribution points at the EXPECTED child's own lifecycle: its pid,
        // the port, the exit-before-readiness phase, and the bind loss.
        expect(message).toMatch(/child \(pid \d+\)/);
        expect(message).toContain(`:${port}`);
        expect(message).toContain("exited before readiness");
        expect(message).toContain("EADDRINUSE");
        // The bind loss observed the child's exit — positive proof exists.
        expect(releaseProofFor(rejection)?.kind).toBe("exit-confirmed");
        // The rejection came from the child's real fate (one boot cycle), not
        // from burning the 45s startup budget.
        expect(elapsed).toBeLessThan(30_000);
        // The foreign server was never attributed, never killed, still owns.
        expect(await healthState(`http://127.0.0.1:${port}`)).toBe("ok");
        await foreign.close();
        // The failed launch left no orphan listener behind.
        expect(await healthState(`http://127.0.0.1:${port}`)).toBe("refused");
      } finally {
        await foreign.close();
      }
    }, 60_000);

    it("T2: a child that dies before readiness rejects startup from its lifecycle, not a timeout", async () => {
      let rejection: unknown;
      const startedAt = performance.now();
      try {
        // Deterministic pre-listen death: the driver rejects this URL at
        // config/plugin time, so the child exits before it can bind anything.
        // Ephemeral boot: no port is chosen at all before the failure.
        await spawnApiServer({ databaseUrl: "not-a-url-at-all" });
      } catch (err) {
        rejection = err;
      }
      const elapsed = performance.now() - startedAt;

      expect(rejection).toBeInstanceOf(HarnessError);
      const message = (rejection as Error).message;
      expect(message).toMatch(/child \(pid \d+\)/);
      expect(message).toContain("ephemeral kernel allocation");
      expect(message).toContain("exited before readiness");
      expect(message).toMatch(/log: \S+\.log$/);
      expect(releaseProofFor(rejection)?.kind).toBe("exit-confirmed");
      expect(elapsed).toBeLessThan(30_000);
    }, 60_000);

    it("T2b: a spawn failure (process never created) fails fast without waiting for an exit that will never arrive", async () => {
      // Real ENOENT: a nonexistent cwd makes spawn() emit 'error' with NO
      // 'exit' event and no pid — the process was never created. The
      // readiness sequence must classify that fact fast (no exit will ever
      // arrive) and the recovery must authorize release without faking an
      // exit fact.
      let rejection: unknown;
      const startedAt = performance.now();
      try {
        await spawnApiServer({
          databaseUrl: workerUrl,
          cwd: "/nonexistent-t1-spawn-cwd-fixture",
        });
      } catch (err) {
        rejection = err;
      }
      const elapsed = performance.now() - startedAt;
      expect(rejection).toBeInstanceOf(HarnessError);
      const message = (rejection as Error).message;
      // The recovery fact: nothing was ever created — positive proof.
      expect(releaseProofFor(rejection)?.kind).toBe("never-created");
      expect(message).toContain("never created");
      expect(message).toMatch(/spawn failed: .*ENOENT/);
      // Fail fast: no 45s startup budget burned waiting for a phantom exit.
      expect(elapsed).toBeLessThan(10_000);
    }, 60_000);

    it("T3: an ephemeral boot reports the kernel-assigned address the child itself owns", async () => {
      const server = await spawnApiServer({ databaseUrl: workerUrl });
      liveServers.push(server);
      expect(Number.isInteger(server.port)).toBe(true);
      expect(server.port).toBeGreaterThan(0);
      expect(server.baseUrl).toBe(`http://127.0.0.1:${server.port}`);
      expect(server.outputText()).toContain(
        `Server listening at http://127.0.0.1:${server.port}`,
      );
      expect(isProcessAlive(server.pid)).toBe(true);
      expect(await healthState(server.baseUrl)).toBe("ok");
      await killHard(server);
    }, 90_000);

    it("T3b: an explicit request binds EXACTLY the requested port (restart-parity contract)", async () => {
      const first = await spawnApiServer({ databaseUrl: workerUrl });
      await killHard(first);
      const second = await spawnApiServer({
        port: first.port,
        databaseUrl: workerUrl,
      });
      liveServers.push(second);
      expect(second.port).toBe(first.port);
      expect(await healthState(second.baseUrl)).toBe("ok");
      await killHard(second);
    }, 120_000);

    it("T4: two launches forced onto one port — exactly one owns it, the loser is rejected", async () => {
      const winner = await spawnApiServer({ databaseUrl: workerUrl });
      liveServers.push(winner);
      let rejection: unknown;
      try {
        await spawnApiServer({ port: winner.port, databaseUrl: workerUrl });
      } catch (err) {
        rejection = err;
      }

      expect(rejection).toBeInstanceOf(HarnessError);
      const message = (rejection as Error).message;
      expect(message).toContain("exited before readiness");
      expect(message).toContain("EADDRINUSE");
      expect(message).toContain(`:${winner.port}`);
      expect(isProcessAlive(winner.pid)).toBe(true);
      expect(await healthState(winner.baseUrl)).toBe("ok");
      await killHard(winner);
    }, 120_000);

    it("T5: concurrent ephemeral boots are mutually exclusive — the kernel never hands one port to two children", async () => {
      const COUNT = 4;
      const servers = await Promise.all(
        Array.from({ length: COUNT }, () =>
          spawnApiServer({ databaseUrl: workerUrl }),
        ),
      );
      liveServers.push(...servers);
      const ports = servers.map((s) => s.port);
      expect(new Set(ports).size).toBe(COUNT);
      for (const server of servers) {
        expect(await healthState(server.baseUrl)).toBe("ok");
        expect(server.outputText()).toContain(
          `Server listening at http://127.0.0.1:${server.port}`,
        );
      }
      for (const server of servers) {
        await killHard(server);
      }
    }, 180_000);

    it("T6: stopGracefully confirms the natural SIGTERM exit and releases the port", async () => {
      const server = await spawnApiServer({ databaseUrl: workerUrl });
      liveServers.push(server);
      const result = await stopGracefully(server);
      expect(result.escalatedToKill).toBe(false);
      expect(result.code).toBe(0);
      expect(result.signal).toBeNull();
      expect(result.exitAfterTermMs).toBeLessThan(10_000);
      // Exit CONFIRMED: the OS reports the pid gone…
      expect(isProcessAlive(server.pid)).toBe(false);
      // …and the listening port is released (restart contract): the former
      // endpoint refuses connections.
      expect(await healthState(server.baseUrl)).toBe("refused");
    }, 90_000);

    it("T7: a SIGTERM-ignoring child escalates to SIGKILL deterministically (disposition barrier, not a timing guess)", async () => {
      // The child installs its TERM handler BEFORE announcing readiness; the
      // stdout barrier guarantees the disposition is already in place when
      // the stop dispatches SIGTERM. TERM therefore CANNOT terminate this
      // child — the 300ms term budget expiry is structural, and the
      // SIGKILL escalation is the only possible confirmed exit.
      const child = spawn(process.execPath, [
        "-e",
        [
          'process.on("SIGTERM", () => { /* disposition: ignore */ });',
          'process.stdout.write("TERM-HANDLER-INSTALLED\\n");',
          "setInterval(() => {}, 1000);",
        ].join("\n"),
      ]);
      let stdout = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (d: string) => {
        stdout += d;
      });
      const exitPromise = new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
      }>((resolveExit) => {
        child.once("exit", (code, signal) => resolveExit({ code, signal }));
      });
      try {
        // Barrier: no signal before the handler provably exists (poll the
        // accumulated stdout — a condition wait, not a fixed sleep).
        for (let i = 0; !stdout.includes("TERM-HANDLER-INSTALLED"); i++) {
          if (i >= 500) throw new Error("stub child never installed handler");
          await new Promise((r) => setTimeout(r, 10));
        }
        const stub: SpawnedApiServer = {
          pid: child.pid!,
          port: 0,
          baseUrl: "http://127.0.0.1:0",
          exitPromise,
          logFile: "(stub child)",
          outputText: () => stdout,
        };
        const result: GracefulStopResult = await stopGracefully(stub, {
          termBudgetMs: 300,
          killBudgetMs: 10_000,
        });
        // The escalation is the only possible outcome: TERM cannot work.
        expect(result.escalatedToKill).toBe(true);
        expect(result.signal).toBe("SIGKILL");
        expect(result.code).toBeNull();
        // SIGKILL delivered → the child's own exit event fired (confirmed).
        expect(isProcessAlive(child.pid!)).toBe(false);
        await expect(exitPromise).resolves.toEqual({
          code: null,
          signal: "SIGKILL",
        });
      } finally {
        // Belt-and-braces: never leak the stub.
        if (isProcessAlive(child.pid!)) child.kill("SIGKILL");
        await exitPromise;
      }
    }, 60_000);

    it("T9: stopping an already-stopped server is idempotent — same confirmed exit and NO new signal (F4)", async () => {
      const server = await spawnApiServer({ databaseUrl: workerUrl });
      liveServers.push(server);
      const killSpy = vi.spyOn(process, "kill");
      const termCalls = (): number =>
        killSpy.mock.calls.filter(
          ([pid, sig]) => pid === server.pid && sig === "SIGTERM",
        ).length;
      try {
        const first = await stopGracefully(server);
        expect(first.code).toBe(0);
        expect(first.escalatedToKill).toBe(false);
        expect(termCalls()).toBe(1);
        const second = await stopGracefully(server);
        // Shared outcome: same confirmed exit, and the second call sends NO
        // signal (the observed exit means ownership of the pid is gone).
        expect(second.code).toBe(first.code);
        expect(second.signal).toBeNull();
        expect(second.escalatedToKill).toBe(false);
        expect(termCalls()).toBe(1);
      } finally {
        killSpy.mockRestore();
      }
    }, 90_000);
  },
);
