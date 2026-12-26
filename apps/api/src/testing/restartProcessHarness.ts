import { spawn, type ChildProcess } from "node:child_process";
import { openSync, closeSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { setTimeout as plainSetTimeout } from "node:timers";

/**
 * Process-boundary restart harness (#326, #724, #1119 T1).
 *
 * Spawns the REAL API server (`src/server.ts` through tsx) as an operating-
 * system child process against a caller-supplied PostgreSQL URL, so tests can
 * prove durability across genuine process death (SIGKILL) and identity change
 * — not `app.close()` against shared in-memory state.
 *
 * OWNED READINESS (#724): startup is proven by the spawned child itself —
 * its private stdout listen record (`Server listening at
 * http://127.0.0.1:{port}`) plus its answering `/api/health`. A healthy
 * foreign server on the port can never establish readiness for a child that
 * did not bind, and a child exit before readiness fails startup loudly.
 *
 * PORT OWNERSHIP (#1119 T1): there is no probe-then-release port candidate.
 *   - Ephemeral (default): the child itself asks the kernel for the bind
 *     (`TEST_API_BIND_PORT=0` → `listen(0)`) and reports the actual address
 *     in its own listen record. The kernel — the actual listener — allocates
 *     and holds the port; the harness only READS the reported address, so no
 *     release-before-bind window exists at any point.
 *   - Explicit (`port` option): the child binds EXACTLY the requested port
 *     (restart parity: instance B replaces instance A's listener); a lost
 *     bind fails startup loudly instead of migrating ports (#724).
 *
 * STOP CAUSALITY (TA-06): `kill()` returning is not process exit. Both stop
 * paths (`stopGracefully`, `killHard`) await the child's own exit event
 * before reporting success; an exit that cannot be confirmed inside the
 * stated budget THROWS — the caller then knows it must not release dependent
 * resources (e.g. drop the child's test schema).
 *
 * OWNERSHIP SPLIT (#1119): this harness owns the child process — its env,
 * bind, readiness and exit proof. The CALLER owns the isolated schema and
 * may drop it only after a stop path has confirmed the exit (or must surface
 * the stop failure). The harness never drops schema.
 *
 * Everything here is plain Node; no vitest imports, so the file cannot be
 * flagged as test-only production surface.
 */

/** Directory of this file — used to derive apps/api cwd for `src/server.ts`. */
const API_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

/**
 * Cwd-independent absolute launch vectors: `--import tsx` and the server
 * entry must resolve from @exam/api's module tree even when a scenario
 * overrides the child's cwd (the #688 hostile-.env fixture runs the child
 * in a throwaway temp dir on purpose — the cwd is scenario surface, not a
 * module-resolution input).
 */
const TSX_IMPORT_SPECIFIER = import.meta.resolve("tsx");
const SERVER_ENTRY_PATH = path.join(API_DIR, "src", "server.ts");

export interface SpawnedApiServer {
  /** OS pid of the node process running the API server. */
  pid: number;
  /**
   * Bound port — the ACTUAL port the child reported in its own listen
   * record: exactly the requested explicit port, or the kernel-assigned
   * port for ephemeral boots. Ownership is proven by the child itself (#724,
   * #1119).
   */
  port: number;
  baseUrl: string;
  /** Resolves with the exit code / signal info when the process dies. */
  exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** Path of the child's private launch log (its stdout+stderr only). */
  logFile: string;
  /**
   * The child's accumulated stdout+stderr (its private launch log). Only
   * THIS child ever writes there, so it doubles as the ownership channel and
   * the diagnostics source for caller-side assertions.
   */
  outputText: () => string;
}

export class HarnessError extends Error {}

/**
 * True iff the OS reports a live process with this pid. Note pid reuse is
 * theoretically possible but irrelevant here: we assert on the NEGATIVE
 * ("old server gone") immediately after observing that pid's own exit.
 */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

type HealthState = "ok" | "refused" | "error";

/**
 * Probes `/api/health` and classifies the result. `"refused"` machine-proves
 * that nothing is listening (ECONNREFUSED family), which is the DOWN-state
 * evidence required between a hard kill and the next boot.
 */
export async function healthState(baseUrl: string): Promise<HealthState> {
  return probeHealth(baseUrl);
}

async function probeHealth(baseUrl: string): Promise<HealthState> {
  try {
    const res = await fetch(`${baseUrl}/api/health`, {
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return "error";
    const body = (await res.json()) as { status?: string };
    return body.status === "ok" ? "ok" : "error";
  } catch (err) {
    const cause = (err as { cause?: { code?: string } }).cause;
    const code = cause?.code ?? (err as { code?: string }).code ?? "UNKNOWN";
    // ECONNREFUSED (and its undici wrappers) prove nothing is listening.
    if (code.includes("ECONNREFUSED") || code === "UND_ERR_SOCKET")
      return "refused";
    return "error";
  }
}

/**
 * Unref'd bounded delay for races/polls: a losing race timer must not keep
 * the event loop alive (TA-03/AC-04: no residual harness-owned timers).
 */
function unrefDelay(ms: number): Promise<null> {
  return new Promise((resolvePromise) => {
    const timer = plainSetTimeout(() => resolvePromise(null), ms);
    timer.unref();
  });
}

/**
 * Polls `probe()` until it returns a truthy value or the timeout elapses.
 * Condition-polling everywhere — no arbitrary sleeps-until-green.
 */
export async function waitUntil<T>(
  probe: () => Promise<T | null | undefined> | T | null | undefined,
  opts: { timeoutMs: number; intervalMs?: number; label: string },
): Promise<T> {
  const start = Date.now();
  for (;;) {
    const result = await probe();
    if (result !== null && result !== undefined && result !== false) {
      return result as T;
    }
    if (Date.now() - start >= opts.timeoutMs) {
      throw new HarnessError(
        `waitUntil('${opts.label}') timed out after ${opts.timeoutMs}ms`,
      );
    }
    await delay(opts.intervalMs ?? 250);
  }
}

export interface SpawnApiServerOptions {
  databaseUrl: string;
  /**
   * Requested explicit bind port (restart parity: instance B replaces
   * instance A's listener). The child binds exactly this port; if the bind
   * is lost the startup fails loud — the port is never silently swapped
   * (#724). When UNSET the child requests an ephemeral kernel-assigned bind
   * (`TEST_API_BIND_PORT=0`) and reports the actual address (#1119).
   */
  port?: number;
  /** Extra child env keys (closed whitelist additions, e.g. EMAIL_* terms). */
  env?: Record<string, string> | undefined;
  /** Overrides the child's cwd (hostile-.env scenario keeps its temp cwd). */
  cwd?: string | undefined;
  deadlineScanIntervalMs?: number;
  heartbeatScanIntervalMs?: number;
  heartbeatTimeoutMs?: number;
}

function buildChildEnv(
  opts: SpawnApiServerOptions,
  port: number | null,
): NodeJS.ProcessEnv {
  // CLOSED whitelist (#688/#741 shape): the harness owns the child's whole
  // profile — nothing ambient is inherited, so no developer `.env`, hostile
  // cwd file, or parent-run topology variable can co-own the boot. The DB
  // target is always the explicit TEST_DATABASE_URL; Redis stays off.
  const env: NodeJS.ProcessEnv = {
    APP_MODE: "test",
    NODE_ENV: "test",
    HOST: "127.0.0.1",
    TEST_DATABASE_URL: opts.databaseUrl,
    RATE_LIMIT_DISABLED: "1",
    EMAIL_ENABLED: "false",
    REDIS_MODE: "off",
    DEADLINE_SCAN_INTERVAL_MS: String(opts.deadlineScanIntervalMs ?? 1000),
    HEARTBEAT_SCAN_INTERVAL_MS: String(opts.heartbeatScanIntervalMs ?? 1000),
    HEARTBEAT_TIMEOUT_MS: String(opts.heartbeatTimeoutMs ?? 15000),
    ...opts.env,
  };
  if (port === null) {
    // Ephemeral: the kernel — the actual listener — allocates and holds the
    // port; the child reports the bound address in its listen record.
    env.TEST_API_BIND_PORT = "0";
  } else {
    env.APP_PORT = String(port);
  }
  // OWNERSHIP passthrough: the parent signs auth tokens with the SAME
  // resolved secret; the child verifies them. The child does not own this
  // value — it must match the caller's signer, so it is forwarded, not
  // re-derived. Caller intent wins: an explicitly provided opts.env secret
  // is never silently overridden by the parent's ambient value; the
  // passthrough only fills the gap when the caller did not specify one.
  const parentJwtSecret = process.env.JWT_SECRET;
  const callerJwtSecret = opts.env?.JWT_SECRET;
  if (callerJwtSecret !== undefined && callerJwtSecret !== "") {
    env.JWT_SECRET = callerJwtSecret;
  } else if (parentJwtSecret !== undefined && parentJwtSecret !== "") {
    env.JWT_SECRET = parentJwtSecret;
  }
  return env;
}

let logFileCounter = 0;

function openServerLogStream(role: string): { fd: number; file: string } {
  // Per-launch private file: only THIS child's stdout/stderr ever land here,
  // which is what makes it usable as a child-ownership channel (#724).
  const file = path.join(
    tmpdir(),
    `exam-restart-${role}-${process.pid}-${logFileCounter++}.log`,
  );
  return { fd: openSync(file, "w"), file };
}

interface ChildLaunch {
  child: ChildProcess;
  /** Explicit requested port, or null for an ephemeral kernel-assigned bind. */
  port: number | null;
  logFile: string;
  exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

function launchChild(
  opts: SpawnApiServerOptions,
  port: number | null,
): ChildLaunch {
  // `node --import tsx <server.ts>` runs the script in the DIRECT child
  // (Node >= 20.6). Both vectors are absolute, so a scenario cwd override
  // (hostile-.env fixture) cannot break module resolution. This runs the
  // REAL production entry — every plugin, including the deadline scanner
  // interval and the audit lifecycle, boots identically to `pnpm dev`.
  const { fd, file } = openServerLogStream(port === null ? "eph" : `p${port}`);
  const child = spawn(
    process.execPath,
    ["--import", TSX_IMPORT_SPECIFIER, SERVER_ENTRY_PATH],
    {
      cwd: opts.cwd ?? API_DIR,
      env: buildChildEnv(opts, port),
      stdio: ["ignore", fd, fd],
    },
  );
  closeSync(fd); // inherited by the child; parent copy may be released
  const exitPromise = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolvePromise) => {
    // A failed spawn (e.g. ENOENT) emits 'error' WITHOUT a later 'exit';
    // settle here too so readiness fails fast instead of spinning.
    let settled = false;
    const settle = (): void => {
      if (!settled) {
        settled = true;
        resolvePromise({ code: -1, signal: null });
      }
    };
    child.once("exit", (code, signal) => {
      settled = true;
      resolvePromise({ code, signal });
    });
    child.once("error", settle);
  });
  return { child, port, logFile: file, exitPromise };
}

type ChildExit = { code: number | null; signal: NodeJS.Signals | null };

/**
 * Settles with the child's exit info if it has already died, else with null.
 * Microtask (already-resolved promise) beats the timer tick, so an exit that
 * has happened is always observed before the next probe cycle.
 */
async function childExitIfAny(
  exitPromise: Promise<ChildExit>,
): Promise<ChildExit | null> {
  const raced = await Promise.race([
    exitPromise.then((exit) => ({ dead: exit })),
    unrefDelay(0).then(() => null),
  ]);
  return raced === null ? null : raced.dead;
}

/** The child's listen record names the address IT bound (its private log). */
const LISTEN_RECORD_RE = /Server listening at http:\/\/127\.0\.0\.1:(\d+)/;

/**
 * Extracts the actual bound port from the spawned child's OWN listen record.
 * Only this child writes to launch.logFile, so the record proves THIS
 * ChildProcess owns the port — no foreign server can inject it. This record
 * is the chosen child-identity protocol (#724); for ephemeral boots it is
 * also the actual-address report (#1119). Format drift fails loud
 * (readiness timeout carrying the log path), never as a false accept.
 */
function childReportedPort(logFile: string): number | null {
  try {
    const match = readFileSync(logFile, "utf8").match(LISTEN_RECORD_RE);
    return match ? Number(match[1]) : null;
  } catch {
    return null; // no output yet
  }
}

/** Surfaces the canonical bind-loss cause from the child's own output. */
function bindFailureHint(logFile: string): string {
  try {
    if (readFileSync(logFile, "utf8").includes("EADDRINUSE")) {
      return "; bind lost: EADDRINUSE (another listener owns the port)";
    }
  } catch {
    /* log unreadable — attribution stays at exit-info level */
  }
  return "";
}

function bindModeDescription(launch: ChildLaunch): string {
  return launch.port === null
    ? "ephemeral kernel allocation (TEST_API_BIND_PORT=0)"
    : `explicit bind :${launch.port}`;
}

function childDiedDuringStartupError(
  launch: ChildLaunch,
  exit: ChildExit,
  phase: string,
): HarnessError {
  return new HarnessError(
    `api server child (pid ${launch.child.pid}) requesting ${bindModeDescription(launch)} exited ${phase}: ${JSON.stringify(exit)}${bindFailureHint(launch.logFile)}; log: ${launch.logFile}`,
  );
}

/**
 * Startup readiness = OWNERSHIP, then RESPONSIVENESS (#724):
 *   1. the exact spawned child reports listening in its private stdout file
 *      (a foreign server can never produce this record), then
 *   2. that endpoint answers `/api/health`.
 * Child exit/error is checked BEFORE every readiness probe, so a child that
 * dies (e.g. bind loss) fails startup immediately with full attribution —
 * it can never be masked by another process's healthy answer on the port.
 *
 * Returns the ACTUAL bound port from the child's own record: the
 * kernel-assigned port for ephemeral boots, or — for explicit requests —
 * the requested port, after asserting the child really bound it (a masked
 * projection defect fails loud here, not as a wrong-port test).
 */
async function awaitChildReady(
  launch: ChildLaunch,
  timeoutMs: number,
): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  let reportedPort: number | null = null;
  for (;;) {
    const exit = await childExitIfAny(launch.exitPromise);
    if (exit !== null) {
      throw childDiedDuringStartupError(launch, exit, "before readiness");
    }
    reportedPort = childReportedPort(launch.logFile);
    if (reportedPort !== null) break;
    if (Date.now() >= deadline) {
      throw new HarnessError(
        `api server child (pid ${launch.child.pid}) never reported listening (${bindModeDescription(launch)}) within ${timeoutMs}ms; log: ${launch.logFile}`,
      );
    }
    await delay(100);
  }
  if (launch.port !== null && reportedPort !== launch.port) {
    throw new HarnessError(
      `api server child (pid ${launch.child.pid}) reported listening on :${reportedPort} instead of the test-owned :${launch.port} — a non-APP_PORT authority owns the bind (profile/port projection defect); log: ${launch.logFile}`,
    );
  }
  const baseUrl = `http://127.0.0.1:${reportedPort}`;
  for (;;) {
    const exit = await childExitIfAny(launch.exitPromise);
    if (exit !== null) {
      throw childDiedDuringStartupError(
        launch,
        exit,
        "after listening but before answering /api/health",
      );
    }
    if ((await probeHealth(baseUrl)) === "ok") return reportedPort;
    if (Date.now() >= deadline) {
      throw new HarnessError(
        `api server child (pid ${launch.child.pid}) owns :${reportedPort} but /api/health never answered within ${timeoutMs}ms; log: ${launch.logFile}`,
      );
    }
    await delay(150);
  }
}

/** Operational ceiling for one child to prove owned readiness (unchanged). */
const STARTUP_BUDGET_MS = 45_000;

/**
 * Spawns a real API server child process and waits for OWNED readiness
 * (#724, #1119): the spawned child itself must prove it bound the port (its
 * private stdout listen record) and answer `/api/health` — a healthy foreign
 * server on the port never satisfies startup.
 *
 * Port contract: with an explicit `port` the child binds exactly it; a lost
 * bind (EADDRINUSE) fails startup loudly with the child's exit attribution —
 * there is no silent port migration. Without `port`, the kernel assigns at
 * the child's own `listen(0)` and the reported address is the contract.
 *
 * Failure recovery: a launch whose readiness fails is killed and its exit is
 * AWAITED before the error rethrows, so a failed boot never leaks a live
 * child process.
 */
export async function spawnApiServer(
  opts: SpawnApiServerOptions,
): Promise<SpawnedApiServer> {
  const launch = launchChild(opts, opts.port ?? null);
  try {
    const actualPort = await awaitChildReady(launch, STARTUP_BUDGET_MS);
    return {
      pid: launch.child.pid!,
      port: actualPort,
      baseUrl: `http://127.0.0.1:${actualPort}`,
      exitPromise: launch.exitPromise,
      logFile: launch.logFile,
      outputText: () => {
        try {
          return readFileSync(launch.logFile, "utf8");
        } catch {
          return "";
        }
      },
    };
  } catch (err) {
    // Never leak a launch whose readiness failed; surface the precise
    // startup error (child exit / bind attribution), not cleanup noise.
    try {
      const { pid } = launch.child;
      if (pid !== undefined && isProcessAlive(pid))
        launch.child.kill("SIGKILL");
    } finally {
      await launch.exitPromise;
    }
    throw err;
  }
}

/** Result of a bounded graceful stop — the child's OWN exit facts. */
export interface GracefulStopResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** Wall time from the SIGTERM dispatch to the OBSERVED exit event. */
  exitAfterTermMs: number;
  /** True iff the SIGKILL escalation was needed to obtain the exit. */
  escalatedToKill: boolean;
}

export interface StopGracefullyOptions {
  /**
   * Scenario barrier: runs after readiness, BEFORE the SIGTERM is dispatched
   * (e.g. establish the #1055 blocked-backend precondition), so exit
   * measurement covers only the shutdown window.
   */
  beforeStop?: (() => Promise<void>) | undefined;
  /** Budget for the natural (SIGTERM) exit. Default 10s. */
  termBudgetMs?: number | undefined;
  /** Budget for confirming the exit after the SIGKILL escalation. Default 10s. */
  killBudgetMs?: number | undefined;
}

/**
 * Graceful stop with exit CAUSALITY (TA-06, #1119):
 *   1. optional scenario barrier (`beforeStop`),
 *   2. SIGTERM, then AWAIT the child's exit event within `termBudgetMs`,
 *   3. on term timeout (timeout ≠ exit) escalate to SIGKILL and AWAIT the
 *      exit within `killBudgetMs`,
 *   4. an exit that is still unconfirmed THROWS — the caller must surface
 *      the failure and must NOT release dependent resources (schema DROP).
 *
 * `kill()` returning is never treated as exit proof; the exit event is. The
 * harness never drops the caller-owned schema — the caller runs its cleanup
 * only after this settles (success or failure).
 */
export async function stopGracefully(
  server: SpawnedApiServer,
  opts: StopGracefullyOptions = {},
): Promise<GracefulStopResult> {
  const termBudgetMs = opts.termBudgetMs ?? 10_000;
  const killBudgetMs = opts.killBudgetMs ?? 10_000;
  await opts.beforeStop?.();
  const termAt = Date.now();
  try {
    process.kill(server.pid, "SIGTERM");
  } catch {
    // Already dead — the exit await below observes the recorded exit.
  }
  let exit: ChildExit | null = await Promise.race([
    server.exitPromise.then((e) => e),
    unrefDelay(termBudgetMs).then(() => null),
  ]);
  let escalated = false;
  if (exit === null) {
    // Term budget elapsed: timeout is NOT exit. Escalate and re-verify.
    escalated = true;
    try {
      process.kill(server.pid, "SIGKILL");
    } catch {
      /* exited in the gap — the await below settles on the recorded exit */
    }
    exit = await Promise.race([
      server.exitPromise.then((e) => e),
      unrefDelay(killBudgetMs).then(() => null),
    ]);
  }
  if (exit === null) {
    // ExitUnconfirmed: keep the failure loud and attributable; the caller
    // must NOT proceed to dependent-resource cleanup on this path.
    throw new HarnessError(
      `api server child (pid ${server.pid}) on :${server.port} did not confirm exit within ${termBudgetMs}ms SIGTERM + ${killBudgetMs}ms SIGKILL budgets — refusing to treat it as stopped; log: ${server.logFile}`,
    );
  }
  return {
    code: exit.code,
    signal: exit.signal,
    exitAfterTermMs: Date.now() - termAt,
    escalatedToKill: escalated,
  };
}

/**
 * Hard-kills the server process (SIGKILL — no graceful hooks, no drain, no
 * onClose flushes) and machine-proves death:
 *   1. the child's own exit event resolves,
 *   2. the OS reports the pid gone,
 *   3. the former health endpoint refuses connections.
 * The health-refused wait is the RESTART contract (the next boot must be
 * able to rebind the port); process exit alone does not imply the kernel has
 * released the listening socket for a new bind race.
 */
export async function killHard(server: SpawnedApiServer): Promise<void> {
  try {
    process.kill(server.pid, "SIGKILL");
  } catch {
    // already gone — fall through to the proof phase
  }
  const exited = await Promise.race([
    server.exitPromise.then((e) => e),
    unrefDelay(5000).then(() => null),
  ]);
  if (exited === null || isProcessAlive(server.pid)) {
    throw new HarnessError(
      `old api server pid ${server.pid} still alive after SIGKILL`,
    );
  }
  await waitUntil(
    async () => {
      const state = await probeHealth(server.baseUrl);
      return state === "refused" ? state : null;
    },
    {
      timeoutMs: 10_000,
      intervalMs: 150,
      label: `old server :${server.port} refuses connections`,
    },
  );
}
