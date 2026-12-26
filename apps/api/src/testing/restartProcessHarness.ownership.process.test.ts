import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer as createHttpServer } from "node:http";
import { AddressInfo } from "node:net";
import {
  isWorkerDatabaseMode,
  setupApiTestDatabaseFromEnv,
} from "../routes/testDatabase.js";
import {
  HarnessError,
  healthState,
  isProcessAlive,
  killHard,
  spawnApiServer,
  stopGracefully,
  type SpawnedApiServer,
} from "./restartProcessHarness.js";

/**
 * Spawned-server OWNERSHIP + lifecycle contract of the process harness
 * (#724, #1119 T1).
 *
 * Contract: `spawnApiServer` may only report success when the EXACT spawned
 * child has proven it bound the port (its private stdout listen record) and
 * answers `/api/health`. Port health alone is responsiveness evidence, never
 * identity evidence. `stopGracefully` may only report a stop when the
 * child's OWN exit event has been observed inside the stated budgets.
 *
 * Fault model (deterministic — hold-then-collide, no probe-release windows):
 * a foreign process OWNING the requested port (T1), a forced collision on a
 * live winner's port (T4), or a child that dies pre-listen (T2). Ephemeral
 * boots ask the kernel at the real listener and prove the reported address
 * (T3, T3b, T5). Stop causality: the clean exit path (T6), the SIGKILL
 * escalation path (T7), and the exit-unconfirmed refusal (T8).
 *
 * Owner: this file. These are harness-contract regressions; the suites that
 * CONSUME the harness for durability evidence remain
 * `runtime/processRestartDeadline.process.test.ts`,
 * `routes/admissions.durability.process.test.ts`, `server.shutdown.test.ts`
 * and `server.requestId.test.ts`.
 *
 * LANE CONTRACT (docs/standards/testing.md §5.2): real children of the
 * production entry resolve their database from TEST_DATABASE_URL alone, so
 * like the durability suites this file runs only under worker-database
 * isolation. WHAT THIS PROVES: the harness cannot be fooled by a foreign
 * healthy server. WHY WORKER-DATABASE: spawned children must boot against a
 * real database URL to reach the bind attempt. IN THE FILE-SCHEMA LANE the
 * suite is skipped at collection time, before any setup; the canonical lane
 * that RUNS it is worker-database (pnpm verify / CI api-tests).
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

workerDbDescribe(
  "process harness owned-readiness contract (#724, #1119 T1)",
  () => {
    let workerUrl = "";
    let cleanupHandle: Awaited<
      ReturnType<typeof setupApiTestDatabaseFromEnv>
    > | null = null;
    /** Safety net only — each test stops the servers it booted. */
    const liveServers: SpawnedApiServer[] = [];

    beforeAll(async () => {
      // Children serve liveness only (no business data), but must boot against
      // a real database URL to reach the bind attempt, so they get the
      // canonical worker database exactly like the durability suites.
      cleanupHandle = await setupApiTestDatabaseFromEnv({
        namespace: "harness-ownership",
      });
      workerUrl = cleanupHandle.databaseUrl;
    }, 30_000);

    afterAll(async () => {
      for (const server of liveServers) {
        try {
          if (isProcessAlive(server.pid)) await killHard(server);
        } catch {
          /* already gone */
        }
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
        const startedAt = Date.now();
        try {
          await spawnApiServer({ port, databaseUrl: workerUrl });
        } catch (err) {
          rejection = err;
        }
        const elapsed = Date.now() - startedAt;

        // A foreign health answer never substitutes for the expected child.
        expect(rejection).toBeInstanceOf(HarnessError);
        const message = (rejection as Error).message;
        // Attribution points at the EXPECTED child's own lifecycle: its pid,
        // the port, the exit-before-readiness phase, and the bind loss.
        expect(message).toMatch(/child \(pid \d+\)/);
        expect(message).toContain(`:${port}`);
        expect(message).toContain("exited before readiness");
        expect(message).toContain("EADDRINUSE");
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
      const startedAt = Date.now();
      try {
        // Deterministic pre-listen death: the driver rejects this URL at
        // config/plugin time, so the child exits before it can bind anything.
        // Ephemeral boot: no port is chosen at all before the failure.
        await spawnApiServer({ databaseUrl: "not-a-url-at-all" });
      } catch (err) {
        rejection = err;
      }
      const elapsed = Date.now() - startedAt;

      expect(rejection).toBeInstanceOf(HarnessError);
      const message = (rejection as Error).message;
      expect(message).toMatch(/child \(pid \d+\)/);
      expect(message).toContain("ephemeral kernel allocation");
      expect(message).toContain("exited before readiness");
      expect(message).toMatch(/log: \S+\.log$/);
      expect(elapsed).toBeLessThan(30_000);
    }, 60_000);

    it("T3: an ephemeral boot reports the kernel-assigned address the child itself owns", async () => {
      const server = await spawnApiServer({ databaseUrl: workerUrl });
      liveServers.push(server);
      // The port is a real, kernel-assigned TCP port — allocated and HELD by
      // the child's own listener, never probed-and-released by the harness.
      expect(Number.isInteger(server.port)).toBe(true);
      expect(server.port).toBeGreaterThan(0);
      expect(server.baseUrl).toBe(`http://127.0.0.1:${server.port}`);
      // The child's own listen record names exactly the reported port — the
      // actual-address report IS the ownership channel.
      expect(server.outputText()).toContain(
        `Server listening at http://127.0.0.1:${server.port}`,
      );
      expect(isProcessAlive(server.pid)).toBe(true);
      expect(await healthState(server.baseUrl)).toBe("ok");
      await killHard(server);
    }, 90_000);

    it("T3b: an explicit request binds EXACTLY the requested port (restart-parity contract)", async () => {
      // Hold-then-reuse: boot A ephemeral, prove it dead (killHard's
      // health-refused barrier), then request A's port explicitly for B.
      const first = await spawnApiServer({ databaseUrl: workerUrl });
      await killHard(first);
      const second = await spawnApiServer({
        port: first.port,
        databaseUrl: workerUrl,
      });
      liveServers.push(second);
      // The explicit bind contract: the reported port is exactly the request.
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
      // The winner is the ONLY owner; its readiness was never borrowed by the
      // loser's launch — no dual-ready attribution.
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
      // AC-08 precondition at the harness level: kernel allocation is exclusive
      // by construction — the assertion keeps that property pinned.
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

    it("T6: stopGracefully confirms the natural SIGTERM exit with the child's own exit facts", async () => {
      const server = await spawnApiServer({ databaseUrl: workerUrl });
      liveServers.push(server);
      const result = await stopGracefully(server, {
        termBudgetMs: 30_000,
        killBudgetMs: 10_000,
      });
      // The clean path: natural exit, code 0, no escalation.
      expect(result.escalatedToKill).toBe(false);
      expect(result.code).toBe(0);
      expect(result.signal).toBeNull();
      expect(result.exitAfterTermMs).toBeLessThan(30_000);
      // Exit CONFIRMED: the OS reports the pid gone.
      expect(isProcessAlive(server.pid)).toBe(false);
    }, 90_000);

    it("T7: stopGracefully escalates to SIGKILL when the term budget elapses, and still confirms the exit", async () => {
      const server = await spawnApiServer({ databaseUrl: workerUrl });
      liveServers.push(server);
      // A 1ms term budget cannot be met by a real graceful close (audit drain
      // + DB close take hundreds of ms), so the escalation branch is the
      // deterministic outcome — timeout is judged as NOT-exit, never skipped.
      const result = await stopGracefully(server, {
        termBudgetMs: 1,
        killBudgetMs: 30_000,
      });
      expect(result.escalatedToKill).toBe(true);
      expect(result.signal).toBe("SIGKILL");
      // Even the escalation path returns only a CONFIRMED exit.
      expect(isProcessAlive(server.pid)).toBe(false);
    }, 90_000);

    it("T8: an unconfirmable exit REFUSES to report the server stopped — no silent stop, no dependent cleanup", async () => {
      const server = await spawnApiServer({ databaseUrl: workerUrl });
      liveServers.push(server);
      // A 0ms kill budget: the SIGKILL was sent but its exit cannot be
      // confirmed in-budget → stopGracefully must THROW (TA-06: sending a kill
      // is not release). The caller would then keep dependent resources.
      let rejection: unknown;
      try {
        await stopGracefully(server, { termBudgetMs: 1, killBudgetMs: 0 });
      } catch (err) {
        rejection = err;
      }
      expect(rejection).toBeInstanceOf(HarnessError);
      const message = (rejection as Error).message;
      expect(message).toContain("did not confirm exit");
      expect(message).toContain(`pid ${server.pid}`);
      // Witness hygiene: the SIGKILL still lands (SIGKILL cannot be ignored);
      // await the real exit so this file leaves nothing behind.
      await server.exitPromise;
      expect(isProcessAlive(server.pid)).toBe(false);
    }, 90_000);
  },
);
