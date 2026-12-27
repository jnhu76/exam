import { spawn, type ChildProcess } from "node:child_process";
import { openSync, closeSync, readFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import {
  setTimeout as plainSetTimeout,
  clearTimeout as plainClearTimeout,
} from "node:timers";

/**
 * Process-boundary restart harness (#326, #724, #1119 T1, R1–R8 lifecycle
 * unification).
 *
 * Spawns the REAL API server (`src/server.ts` through tsx) as an operating-
 * system child process against a caller-supplied PostgreSQL URL, so tests can
 * prove durability across genuine process death (SIGKILL) and identity change
 * — not `app.close()` against shared in-memory state.
 *
 * PROCESS FACTS (TA-06, INV-02): the harness distinguishes exactly
 *   - `spawnFailure` — the process was NEVER created ('error' with no prior
 *     'spawn' event, e.g. ENOENT). No exit event will ever follow; nothing
 *     needs to be killed and dependent resources may be released.
 *   - `operationError` — a runtime error on a LIVE process (e.g. a signal
 *     could not be delivered). Recorded for diagnostics; NEVER settles the
 *     exit fact. OperationError != ExitConfirmed.
 *   - `exitEvent` — the child's own 'exit' event. The ONLY exit proof.
 * A plain ChildProcess 'error' event is never treated as an exit.
 *
 * OWNED READINESS (#724) with a COMMIT GATE (TA-05, INV-01): startup is
 * proven by the spawned child itself — its private stdout listen record
 * naming the bound port, then `/api/health` answering on THAT port. Every
 * readiness result passes a commit gate before it may become "Ready":
 * the gate re-reads the exit fact (an observed exit permanently invalidates
 * startup eligibility) and re-checks the monotonic startup budget (a health
 * answer that arrives after the budget elapsed is stale and refused). A
 * healthy foreign server can never establish readiness for a child that did
 * not bind.
 *
 * PORT OWNERSHIP (#1119 T1): no probe-then-release port candidate exists.
 *   - Ephemeral (default): the child itself asks the kernel for the bind
 *     (`TEST_API_BIND_PORT=0` → `listen(0)`) and reports the actual address
 *     in its own listen record. The kernel — the actual listener — allocates
 *     and holds the port; the harness only READS the reported address.
 *   - Explicit (`port` option): the child binds EXACTLY the requested port
 *     (restart parity); a lost bind fails startup loudly, never migrated.
 *
 * STOP CAUSALITY (TA-06, INV-03): timeout ≠ cancellation ≠ termination.
 * `stopGracefully`/`killHard` await the child's own exit event; a budget
 * expiry escalates (graceful) or refuses (hard) but never substitutes for
 * the exit fact. `kill()` returning is not exit proof.
 *
 * RELEASE GATE (TA-07, INV-05, F3): release is authorized ONLY by a
 * positive `ReleaseProof` (`exit-confirmed` or `never-created`) attached to
 * the error/result — absence of proof means default deny: callers MUST keep
 * dependent resources (the child's test schema) and surface the failure.
 *
 * OWNERSHIP SPLIT (#1119): the harness owns the child process (env, bind,
 * readiness, exit proof); the CALLER owns the isolated schema. The harness
 * never drops schema.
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
  /**
   * Settles with the child's OWN exit facts when (and only when) the OS
   * 'exit' event fires. Operation errors never settle it.
   */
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

/**
 * Positive release proof for dependent resources (INV-05, F3). Release is
 * authorized ONLY by an explicit proof about THIS child — a proven exit
 * fact or a proven never-created spawn. Absence of an error flag, an
 * unknown Error, or a plain HarnessError is NOT proof: default deny.
 */
export type ReleaseProof =
  | { kind: "never-created" }
  | { kind: "exit-confirmed"; exit: ChildExit };

export function releaseProofFor(error: unknown): ReleaseProof | null {
  if (error instanceof HarnessError) return error.releaseProof ?? null;
  return null;
}

export function isReleaseAuthorized(error: unknown): boolean {
  return releaseProofFor(error) !== null;
}

export class HarnessError extends Error {
  /**
   * Positive proof about the child's fate (F3/INV-05). Absent => the caller
   * MUST keep dependent resources and surface the failure. Never infer
   * release from the absence of a known failure flag.
   */
  releaseProof?: ReleaseProof;
}

/**
 * True iff the OS reports a live process with this pid. EPERM proves the
 * process EXISTS (permission denied to probe it) → alive; ESRCH proves it
 * does not exist → gone; any OTHER probe failure cannot prove death, so it
 * is reported alive (conservative: never let an inconclusive probe look
 * like death). Pid reuse is theoretically possible but irrelevant here: we
 * assert on the NEGATIVE ("old server gone") only after the child's own
 * exit fact was observed.
 */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    // Inconclusive probe: cannot prove the process is dead.
    return true;
  }
}

type HealthState = "ok" | "refused" | "error";

/**
 * Probes `/api/health` and classifies the result. `"refused"` machine-proves
 * that nothing is listening (ECONNREFUSED family), which is the DOWN-state
 * evidence required between a hard kill and the next boot. An external
 * `signal` lets a readiness commit gate abort an in-flight probe when the
 * child's exit invalidates the startup attempt.
 */
export async function healthState(baseUrl: string): Promise<HealthState> {
  return probeHealth(baseUrl);
}

async function probeHealth(
  baseUrl: string,
  signal?: AbortSignal,
): Promise<HealthState> {
  // F2: an external caller signal MUST NOT disable the per-request bound.
  // Own an internal controller; abort it on the caller's abort OR the local
  // 2000ms request timeout, and always release the timer/listener.
  const controller = new AbortController();
  const onCallerAbort = (): void => controller.abort();
  if (signal !== undefined) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", onCallerAbort, { once: true });
  }
  const timer = plainSetTimeout(() => controller.abort(), 2000);
  timer.unref();
  try {
    const res = await fetch(`${baseUrl}/api/health`, {
      signal: controller.signal,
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
  } finally {
    plainClearTimeout(timer);
    signal?.removeEventListener("abort", onCallerAbort);
  }
}

/**
 * A bounded delay whose timer is owned by the caller: `cancel()` clears the
 * timer AND settles the promise, so a race won by the other side leaves no
 * scheduled timer and no perpetually-pending promise behind (INV-07; unref
 * alone does not clear the handle).
 */
interface CancellableDelay {
  promise: Promise<null>;
  cancel(): void;
}

function cancellableDelay(ms: number): CancellableDelay {
  let timer: NodeJS.Timeout | undefined;
  const promise = new Promise<null>((resolvePromise) => {
    timer = plainSetTimeout(() => resolvePromise(null), ms);
    timer.unref();
  });
  return {
    promise,
    cancel() {
      if (timer !== undefined) {
        plainClearTimeout(timer);
        timer = undefined;
      }
      // The promise may already have settled (natural expiry); resolving a
      // settled promise is a no-op — either way nothing is left scheduled.
    },
  };
}

/**
 * Races a promise against a bounded delay, ALWAYS cancelling the delay
 * timer when the race settles (F5/INV-07: no scheduled timer survives a
 * settled race, even on the losing side). Returns the settled value or
 * null on timeout.
 */
async function raceUntilSettledOrTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<{ settled: T } | null> {
  const timer = cancellableDelay(timeoutMs);
  try {
    return await Promise.race([
      promise.then((value) => ({ settled: value })),
      timer.promise.then(() => null),
    ]);
  } finally {
    timer.cancel();
  }
}

/**
 * Polls `probe()` until it returns a truthy value or the monotonic timeout
 * elapses. Condition-polling everywhere — no arbitrary sleeps-until-green.
 * The loop stops scheduling polls as soon as it returns or throws, so no
 * polling continues after settlement (TA-03).
 */
export async function waitUntil<T>(
  probe: () => Promise<T | null | undefined> | T | null | undefined,
  opts: { timeoutMs: number; intervalMs?: number; label: string },
): Promise<T> {
  const start = performance.now();
  for (;;) {
    const result = await probe();
    if (result !== null && result !== undefined && result !== false) {
      return result as T;
    }
    if (performance.now() - start >= opts.timeoutMs) {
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

/**
 * The process facts of one launch (INV-02): the exit fact is owned
 * exclusively by the OS 'exit' event; a spawn failure is owned by the
 * first 'error' event that arrives before the 'spawn' event; any runtime
 * operation error on a live process is diagnostic only.
 */
export interface ChildLaunch {
  child: ChildProcess;
  /** Explicit requested port, or null for an ephemeral kernel-assigned bind. */
  port: number | null;
  logFile: string;
  /** The ONLY exit proof: settles on the child's own 'exit' event. */
  exitEventPromise: Promise<ChildExit>;
  /**
   * Settles when the process was NEVER created ('error' without a prior
   * 'spawn'). No exit event will follow a spawn failure.
   */
  spawnFailurePromise: Promise<Error>;
  /** Most recent runtime operation error on a (live) spawned process. */
  getLastOperationError: () => Error | null;
}

type ChildExit = { code: number | null; signal: NodeJS.Signals | null };

/**
 * Contract-test fixture: a {@link ChildLaunch} whose process facts are
 * caller-controlled deferreds instead of a real OS child. Lets the
 * deterministic lifecycle tests drive event order (exit before/after
 * probes, late exits, spawn failures) without timing guesses (R5/INV-08).
 */
export function makeLaunchFixture(opts: {
  pid?: number | undefined;
  port: number | null;
  /** Text of the child's private launch log (its stdout+stderr). */
  logText?: string | undefined;
  exitEventPromise: Promise<ChildExit>;
  spawnFailurePromise?: Promise<Error> | undefined;
  lastOperationError?: Error | null;
}): ChildLaunch {
  const { fd, file } = openServerLogStream("fixture");
  if (opts.logText !== undefined) {
    writeSync(fd, opts.logText);
  }
  closeSync(fd);
  const child = { pid: opts.pid ?? 424242 } as ChildProcess;
  return {
    child,
    port: opts.port,
    logFile: file,
    exitEventPromise: opts.exitEventPromise,
    spawnFailurePromise: opts.spawnFailurePromise ?? new Promise(() => {}),
    getLastOperationError: () => opts.lastOperationError ?? null,
  };
}

export interface ChildFactSource {
  once(event: "spawn", listener: () => void): unknown;
  once(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
}

/**
 * Wires the child-process facts (INV-02): the ONLY exit proof is the OS
 * 'exit' event; an 'error' before the 'spawn' event is a spawn failure (no
 * process exists, no exit will follow); an 'error' on a live process is a
 * runtime operation error — diagnostic only, NEVER an exit fact. Exported
 * for deterministic wiring tests (the exact listeners production uses).
 */
export function wireChildFacts(source: ChildFactSource): {
  exitEventPromise: Promise<ChildExit>;
  spawnFailurePromise: Promise<Error>;
  getLastOperationError: () => Error | null;
} {
  let spawned = false;
  let lastOperationError: Error | null = null;
  // 'spawn' fires only when the OS process was actually created — the
  // boundary that separates spawn failures from runtime operation errors.
  source.once("spawn", () => {
    spawned = true;
  });

  let resolveSpawnFailure!: (err: Error) => void;
  const spawnFailurePromise = new Promise<Error>((resolvePromise) => {
    resolveSpawnFailure = resolvePromise;
  });
  source.on("error", (err) => {
    if (!spawned) {
      // Spawn failure: no OS process exists, no 'exit' event will follow.
      resolveSpawnFailure(err);
      return;
    }
    // Runtime operation error on a LIVE process (e.g. a signal could not be
    // delivered). Recorded for diagnostics; it is NOT an exit fact (INV-02).
    lastOperationError = err;
  });

  const exitEventPromise = new Promise<ChildExit>((resolveExit) => {
    source.once("exit", (code, signal) => {
      resolveExit({ code, signal });
    });
  });

  return {
    exitEventPromise,
    spawnFailurePromise,
    getLastOperationError: () => lastOperationError,
  };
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

  const facts = wireChildFacts(child);
  return {
    child,
    port,
    logFile: file,
    exitEventPromise: facts.exitEventPromise,
    spawnFailurePromise: facts.spawnFailurePromise,
    getLastOperationError: facts.getLastOperationError,
  };
}

/**
 * Settles with the child's exit facts if the 'exit' event has already fired,
 * else with null (the child may still be alive). A settled promise answers
 * in a microtask, so an exit that has happened is always observed before the
 * next poll cycle.
 */
async function childExitIfAny(
  exitEventPromise: Promise<ChildExit>,
): Promise<ChildExit | null> {
  const raced = await raceUntilSettledOrTimeout(exitEventPromise, 0);
  return raced === null ? null : raced.settled;
}

/**
 * Startup-eligibility observer (INV-01): the first observed exit fact
 * permanently invalidates the startup attempt — every readiness result must
 * pass the commit gate that re-reads this fact before "Ready" may be
 * granted.
 */
interface StartupEligibility {
  /** The observed exit fact, once observed; null while the child lives. */
  observe(): Promise<ChildExit | null>;
  /** Settles with the exit fact when the child's 'exit' event fires. */
  whenExited(): Promise<ChildExit>;
  observed: ChildExit | null;
}

function observeStartupEligibility(launch: ChildLaunch): StartupEligibility {
  const eligibility: StartupEligibility = {
    observed: null,
    observe: async () => {
      if (eligibility.observed !== null) return eligibility.observed;
      const exit = await childExitIfAny(launch.exitEventPromise);
      if (exit !== null) eligibility.observed = exit;
      return exit;
    },
    whenExited: () => launch.exitEventPromise,
  };
  return eligibility;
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
  // The exit fact is OBSERVED — releasing dependent resources is authorized
  // even though startup failed.
  const err = new HarnessError(
    `api server child (pid ${launch.child.pid}) requesting ${bindModeDescription(launch)} exited ${phase}: ${JSON.stringify(exit)}${bindFailureHint(launch.logFile)}; log: ${launch.logFile}`,
  );
  err.releaseProof = { kind: "exit-confirmed", exit };
  return err;
}

function startupTimeoutError(
  launch: ChildLaunch,
  timeoutMs: number,
  what: string,
): HarnessError {
  const opError = launch.getLastOperationError();
  const opNote =
    opError === null ? "" : `; last operation error: ${String(opError)}`;
  return new HarnessError(
    `api server child (pid ${launch.child.pid}) ${what} within ${timeoutMs}ms (${bindModeDescription(launch)})${opNote}; log: ${launch.logFile}`,
  );
}

/** Injectable dependencies for the readiness sequence (contract tests). */
export interface AwaitChildReadyDeps {
  /** Health probe override; defaults to the real `/api/health` probe. */
  probe?:
    | ((baseUrl: string, signal: AbortSignal) => Promise<HealthState>)
    | undefined;
  /** Monotonic clock override (ms since an arbitrary origin). */
  monotonicMs?: (() => number) | undefined;
  /** Poll sleep override; defaults to a real bounded sleep. */
  sleep?: ((ms: number) => Promise<void>) | undefined;
}

const realSleep = (ms: number): Promise<void> => delay(ms);

/**
 * Startup readiness = OWNERSHIP, then RESPONSIVENESS (#724), gated:
 *   1. the exact spawned child reports listening in its private stdout file
 *      (a foreign server can never produce this record) — the discovery loop
 *      checks the exit fact every iteration and once more at the gate;
 *   2. `/api/health` answers on THAT port — the probe races the exit fact
 *      (an exit aborts the probe and fails startup immediately), and every
 *      "ok" passes a COMMIT GATE before it may become Ready:
 *      - the exit fact is re-read: an exit observed before the commit
 *        permanently invalidates this startup attempt (INV-01 — a healthy
 *        answer that arrives after the child died can never commit);
 *      - the monotonic startup budget is re-checked: a health answer that
 *        arrives after the budget elapsed is stale and refused (timeout is
 *        a verdict, not a formality).
 *
 * Returns the ACTUAL bound port from the child's own record: the
 * kernel-assigned port for ephemeral boots, or — for explicit requests —
 * the requested port, after asserting the child really bound it (a masked
 * projection defect fails loud here, not as a wrong-port test).
 */
export async function awaitChildReady(
  launch: ChildLaunch,
  timeoutMs: number,
  deps: AwaitChildReadyDeps = {},
): Promise<number> {
  const probe = deps.probe ?? probeHealth;
  const monotonicMs = deps.monotonicMs ?? (() => performance.now());
  const sleep = deps.sleep ?? realSleep;
  const eligibility = observeStartupEligibility(launch);
  const start = monotonicMs();
  const deadline = start + timeoutMs;

  const died = (exit: ChildExit, phase: string): HarnessError =>
    childDiedDuringStartupError(launch, exit, phase);

  // Phase 1: the child's OWN listen record names the bound port.
  let reportedPort: number | null = null;
  for (;;) {
    const spawnFailure = await raceUntilSettledOrTimeout(
      launch.spawnFailurePromise,
      0,
    );
    if (spawnFailure !== null) {
      // The process was never created: no exit event will ever arrive and no
      // record can ever be written — fail fast, never spin out the budget.
      const err = new HarnessError(
        `api server child requesting ${bindModeDescription(launch)} was never created (spawn failed: ${String(spawnFailure.settled)})`,
      );
      err.releaseProof = { kind: "never-created" };
      throw err;
    }
    const exit = await eligibility.observe();
    if (exit !== null) {
      throw died(exit, "before readiness");
    }
    reportedPort = childReportedPort(launch.logFile);
    if (reportedPort !== null) {
      // Commit gate for the listen record: re-read the exit fact once more —
      // an exit that fired while the record was being discovered still
      // invalidates the startup (the record may predate the death).
      const exitAtGate = await eligibility.observe();
      if (exitAtGate !== null) {
        throw died(exitAtGate, "before readiness");
      }
      break;
    }
    if (monotonicMs() >= deadline) {
      throw startupTimeoutError(launch, timeoutMs, "never reported listening");
    }
    await sleep(100);
  }
  if (launch.port !== null && reportedPort !== launch.port) {
    const err = new HarnessError(
      `api server child (pid ${launch.child.pid}) reported listening on :${reportedPort} instead of the test-owned :${launch.port} — a non-APP_PORT authority owns the bind (profile/port projection defect); log: ${launch.logFile}`,
    );
    // No exit observed yet — recovery will settle the fact.
    throw err;
  }

  // Phase 2: the endpoint the child bound answers /api/health. Each probe
  // races the exit fact; the loser probe is aborted and drained (no
  // unhandled rejection, no scheduled timer left behind).
  const baseUrl = `http://127.0.0.1:${reportedPort}`;
  for (;;) {
    const exit = await eligibility.observe();
    if (exit !== null) {
      throw died(exit, "after listening but before answering /api/health");
    }
    const remainingMs = deadline - monotonicMs();
    if (remainingMs <= 0) {
      throw startupTimeoutError(
        launch,
        timeoutMs,
        `owns :${reportedPort} but /api/health never answered`,
      );
    }
    const controller = new AbortController();
    const probePromise = probe(baseUrl, controller.signal);
    // Drain a losing probe's rejection: an aborted fetch rejects after the
    // race is over and must never surface as an unhandled rejection.
    probePromise.catch(() => {});
    const deadlineTimer = cancellableDelay(remainingMs);
    let raced:
      | { kind: "exit"; exit: ChildExit }
      | { kind: "probe"; state: HealthState }
      | { kind: "deadline" };
    try {
      raced = await Promise.race([
        eligibility
          .whenExited()
          .then((exit) => ({ kind: "exit" as const, exit })),
        probePromise.then((state) => ({ kind: "probe" as const, state })),
        deadlineTimer.promise.then(() => ({ kind: "deadline" as const })),
      ]);
    } finally {
      deadlineTimer.cancel();
    }
    if (raced.kind === "exit") {
      controller.abort();
      eligibility.observed = raced.exit;
      throw died(
        raced.exit,
        "after listening but before answering /api/health",
      );
    }
    if (raced.kind === "deadline") {
      // F2: the startup budget actively ends a hanging probe — it does not
      // merely refuse a late result.
      controller.abort();
      throw startupTimeoutError(
        launch,
        timeoutMs,
        `owns :${reportedPort} but /api/health never answered`,
      );
    }
    if (raced.state === "ok") {
      // COMMIT GATE (INV-01): the probe answered AFTER the child may have
      // died while it was in flight. Re-read the exit fact — an observed
      // exit permanently invalidates this startup attempt, no matter how
      // healthy the (stale) answer looks.
      const exitAtGate = await eligibility.observe();
      if (exitAtGate !== null) {
        throw died(
          exitAtGate,
          "after listening but before answering /api/health (health answered after the child's exit)",
        );
      }
      // COMMIT GATE (TA-02/TA-06): the monotonic startup budget re-check —
      // a health answer that arrives after the deadline elapsed is a stale
      // result, and timeout is a verdict: refuse it.
      if (monotonicMs() >= deadline) {
        throw startupTimeoutError(
          launch,
          timeoutMs,
          `owns :${reportedPort} but /api/health answered only after the startup budget elapsed`,
        );
      }
      return reportedPort;
    }
    if (monotonicMs() >= deadline) {
      throw startupTimeoutError(
        launch,
        timeoutMs,
        `owns :${reportedPort} but /api/health never answered`,
      );
    }
    await sleep(150);
  }
}

/** Operational ceiling for one child to prove owned readiness (unchanged). */
const STARTUP_BUDGET_MS = 45_000;

/**
 * Failure recovery: prove no live child remains before the startup error
 * rethrows. Verdicts:
 *   - "never-spawned": the process was never created — nothing to kill, no
 *     exit will ever arrive; release is authorized.
 *   - "confirmed": the child's own exit event was observed within the
 *     bounded budget; release is authorized.
 *   - "unconfirmed": neither fact could be proven inside the budget — the
 *     caller MUST keep dependent resources and surface the failure
 *     (INV-05). The recovery budget is bounded; this path can never hang.
 */
type RecoveryVerdict =
  | { kind: "never-spawned"; spawnError: Error }
  | { kind: "confirmed"; exit: ChildExit; operationError: Error | null }
  | { kind: "unconfirmed" };

const RECOVERY_BUDGET_MS = 10_000;

async function recoverLaunch(launch: ChildLaunch): Promise<RecoveryVerdict> {
  const pid = launch.child.pid;
  if (pid === undefined) {
    // No pid: the process was never created. The spawn-failure fact settles
    // quickly; the bound race only guards against a lost event entirely.
    const raced = await raceUntilSettledOrTimeout(
      launch.spawnFailurePromise,
      RECOVERY_BUDGET_MS,
    );
    if (raced !== null) {
      return { kind: "never-spawned", spawnError: raced.settled };
    }
    return { kind: "unconfirmed" };
  }
  if (!isProcessAlive(pid)) {
    // The OS already reaped the pid; its exit event may still be one
    // event-loop turn away. Await the child's OWN exit fact (bounded).
    const raced = await raceUntilSettledOrTimeout(
      launch.exitEventPromise,
      RECOVERY_BUDGET_MS,
    );
    if (raced !== null) {
      return {
        kind: "confirmed",
        exit: raced.settled,
        operationError: launch.getLastOperationError(),
      };
    }
    return { kind: "unconfirmed" };
  }
  // Live child: kill, then await ITS OWN exit event — a kill() return is
  // not exit proof (TA-06).
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Died in the gap, or delivery refused — the exit await below decides.
  }
  const raced = await raceUntilSettledOrTimeout(
    launch.exitEventPromise,
    RECOVERY_BUDGET_MS,
  );
  if (raced !== null) {
    return {
      kind: "confirmed",
      exit: raced.settled,
      operationError: launch.getLastOperationError(),
    };
  }
  return { kind: "unconfirmed" };
}

/**
 * Spawns a real API server child process and waits for OWNED, GATED
 * readiness (#724, #1119): the spawned child itself must prove it bound the
 * port (its private stdout listen record) and answer `/api/health` on that
 * port — a healthy foreign server never satisfies startup, and an exit
 * observed before the readiness commit permanently invalidates the attempt.
 *
 * Port contract: with an explicit `port` the child binds exactly it; a lost
 * bind (EADDRINUSE) fails startup loudly with the child's exit attribution —
 * there is no silent port migration. Without `port`, the kernel assigns at
 * the child's own `listen(0)` and the reported address is the contract.
 *
 * Failure recovery: a launch whose readiness fails is killed and its OWN
 * exit event awaited within a bounded budget before the error rethrows.
 * The rethrown `HarnessError.releaseProof` (positive proof) tells the
 * caller whether dependent resources may be released (`exit-confirmed` /
 * `never-created`) or must be kept (no proof — INV-05, default deny).
 */
export async function spawnApiServer(
  opts: SpawnApiServerOptions,
): Promise<SpawnedApiServer> {
  const launch = launchChild(opts, opts.port ?? null);
  try {
    const actualPort = await awaitChildReady(launch, STARTUP_BUDGET_MS);
    const server: SpawnedApiServer = {
      pid: launch.child.pid!,
      port: actualPort,
      baseUrl: `http://127.0.0.1:${actualPort}`,
      exitPromise: launch.exitEventPromise,
      logFile: launch.logFile,
      outputText: () => {
        try {
          return readFileSync(launch.logFile, "utf8");
        } catch {
          return "";
        }
      },
    };
    void launch.exitEventPromise.then((exit) => {
      observedExits.set(server, exit);
    });
    return server;
  } catch (err) {
    // Never leak a launch whose readiness failed; surface the precise
    // startup error (child exit / bind attribution), not cleanup noise —
    // and never report recovery success without the exit fact (INV-02/05).
    const recovery = await recoverLaunch(launch);
    const message = String(err);
    const opError = launch.getLastOperationError();
    const opNote =
      opError === null ? "" : `; last operation error: ${String(opError)}`;
    if (recovery.kind === "never-spawned") {
      const wrapped = new HarnessError(
        `${message}; recovery: process was never created (spawn failed: ${String(recovery.spawnError)})`,
      );
      wrapped.releaseProof = { kind: "never-created" };
      throw wrapped;
    }
    if (recovery.kind === "confirmed") {
      const exitNote = `; recovery confirmed exit ${JSON.stringify(recovery.exit)}${bindFailureHint(launch.logFile)}`;
      const wrapped =
        err instanceof HarnessError
          ? err
          : new HarnessError(`${message}${exitNote}`);
      wrapped.releaseProof = { kind: "exit-confirmed", exit: recovery.exit };
      throw wrapped;
    }
    const wrapped = new HarnessError(
      `${message}${opNote}; RECOVERY UNCONFIRMED: the child's exit could not be proven within ${RECOVERY_BUDGET_MS}ms — keep dependent resources (INV-05); log: ${launch.logFile}`,
    );
    // No proof: release stays denied (default deny).
    throw wrapped;
  }
}

/** Result of a bounded graceful stop — the child's OWN exit facts. */
export interface GracefulStopResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** Monotonic time from the SIGTERM dispatch to the OBSERVED exit event. */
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
 * Injected dependencies of the stop state machine — the seams that make the
 * TERM→budget→KILL→budget sequence deterministic under test (R5): contract
 * tests drive event order with deferred exits and controllable signal
 * dispatch; production wires the real process and the real exit event.
 */
export interface StopSequenceDeps {
  /** Dispatch a signal. Throws when delivery fails (delivery ≠ exit). */
  sendSignal(signal: NodeJS.Signals): void;
  /**
   * Resolves with the child's OWN exit facts if the exit is confirmed within
   * the budget, else null — timeout is never a substitute for the exit fact.
   */
  waitForExit(budgetMs: number): Promise<ChildExit | null>;
  /** Monotonic clock for local elapsed measurement (TA-02). */
  monotonicMs(): number;
}

interface StopSequenceInput {
  termBudgetMs: number;
  killBudgetMs: number;
}

export type StopSequenceOutcome =
  | {
      verdict: "confirmed";
      exit: ChildExit;
      escalatedToKill: boolean;
      exitAfterTermMs: number;
      operationErrors: string[];
    }
  | {
      verdict: "unconfirmed";
      escalatedToKill: boolean;
      exitAfterTermMs: number;
      operationErrors: string[];
    };

/**
 * The stop state machine (TA-06, INV-03): SIGTERM → await the exit fact
 * within `termBudgetMs`; budget expiry is a TIMEOUT, not an exit — escalate
 * to SIGKILL and await the exit fact within `killBudgetMs`; a still
 * unconfirmed exit is the "unconfirmed" verdict, which the caller must
 * translate into "keep dependent resources, fail loudly" (INV-05). Signal
 * dispatch failures are recorded as operation errors — a failed delivery is
 * neither an exit nor a reason to skip the remaining budgets. Exported so
 * the deterministic lifecycle tests can drive the SAME implementation the
 * real stop path runs (INV-08).
 */
export async function runStopSequence(
  deps: StopSequenceDeps,
  input: StopSequenceInput,
): Promise<StopSequenceOutcome> {
  const operationErrors: string[] = [];
  const termAt = deps.monotonicMs();
  try {
    deps.sendSignal("SIGTERM");
  } catch (err) {
    operationErrors.push(`SIGTERM dispatch failed: ${String(err)}`);
  }
  let exit = await deps.waitForExit(input.termBudgetMs);
  let escalatedToKill = false;
  if (exit === null) {
    // Term budget elapsed: timeout is NOT exit. Escalate and re-verify.
    escalatedToKill = true;
    try {
      deps.sendSignal("SIGKILL");
    } catch (err) {
      operationErrors.push(`SIGKILL dispatch failed: ${String(err)}`);
    }
    exit = await deps.waitForExit(input.killBudgetMs);
  }
  const exitAfterTermMs = deps.monotonicMs() - termAt;
  if (exit === null) {
    return {
      verdict: "unconfirmed",
      escalatedToKill,
      exitAfterTermMs,
      operationErrors,
    };
  }
  return {
    verdict: "confirmed",
    exit,
    escalatedToKill,
    exitAfterTermMs,
    operationErrors,
  };
}

/**
 * Settled-exit probe without waiting: returns the exit fact only if the
 * child's exit event has ALREADY fired, else null. Both reactions queue in
 * the same microtask turn with the exit reaction attached first, so a
 * settled exit always wins; a pending exit yields null immediately.
 */
const observedExits = new WeakMap<SpawnedApiServer, ChildExit>();

async function settledExitOf(
  server: SpawnedApiServer,
): Promise<ChildExit | null> {
  const known = observedExits.get(server);
  if (known !== undefined) return known;
  let settled: ChildExit | null = null;
  void server.exitPromise.then((exit) => {
    settled = exit;
    observedExits.set(server, exit);
  });
  // Drain the microtask queue so an ALREADY-SETTLED exit's reaction runs
  // before we decide (a pending promise leaves `settled` null).
  await Promise.resolve();
  await Promise.resolve();
  return settled;
}

/** One shared stop attempt per SpawnedApiServer (F4 idempotency). */
const stopAttempts = new WeakMap<
  SpawnedApiServer,
  Promise<GracefulStopResult>
>();

/**
 * Graceful stop with exit CAUSALITY (TA-06, #1119) and IDEMPOTENCY (F4):
 * wires the real process into {@link runStopSequence}. `kill()` returning is
 * never treated as exit proof; the child's own exit event is. An
 * unconfirmed exit throws a `HarnessError` WITHOUT a release proof — the
 * caller must keep dependent resources (schema DROP forbidden) and surface
 * the failure.
 *
 * Idempotency / process identity (F4):
 *   - a concurrent second call SHARES the in-flight stop attempt (no second
 *     signal is dispatched);
 *   - a call after a confirmed exit returns the existing outcome WITHOUT
 *     sending any signal (a settled exit fact must never be followed by a
 *     signal to a possibly-recycled pid);
 *   - an attempt whose exit could not be confirmed keeps its rejected
 *     outcome: repeats share the rejection and send no further signals.
 */
export function stopGracefully(
  server: SpawnedApiServer,
  opts: StopGracefullyOptions = {},
): Promise<GracefulStopResult> {
  const existing = stopAttempts.get(server);
  if (existing !== undefined) return existing;
  const attempt = performStopGracefully(server, opts);
  stopAttempts.set(server, attempt);
  return attempt;
}

async function performStopGracefully(
  server: SpawnedApiServer,
  opts: StopGracefullyOptions,
): Promise<GracefulStopResult> {
  const alreadyExited = await settledExitOf(server);
  if (alreadyExited !== null) {
    // Ownership fact: the exit is already proven — never signal a pid whose
    // exit was observed (it may have been recycled).
    return {
      code: alreadyExited.code,
      signal: alreadyExited.signal,
      exitAfterTermMs: 0,
      escalatedToKill: false,
    };
  }
  await opts.beforeStop?.();
  // F4 boundary: the child may have exited while beforeStop ran — re-read
  // the exit fact before dispatching any signal to a possibly-recycled pid.
  const exitedDuringBarrier = await settledExitOf(server);
  if (exitedDuringBarrier !== null) {
    return {
      code: exitedDuringBarrier.code,
      signal: exitedDuringBarrier.signal,
      exitAfterTermMs: 0,
      escalatedToKill: false,
    };
  }
  const outcome = await runStopSequence(
    {
      sendSignal: (signal) => {
        process.kill(server.pid, signal);
      },
      waitForExit: async (budgetMs) => {
        const raced = await raceUntilSettledOrTimeout(
          server.exitPromise,
          budgetMs,
        );
        return raced === null ? null : raced.settled;
      },
      monotonicMs: () => performance.now(),
    },
    {
      termBudgetMs: opts.termBudgetMs ?? 10_000,
      killBudgetMs: opts.killBudgetMs ?? 10_000,
    },
  );
  if (outcome.verdict === "unconfirmed") {
    const opNote =
      outcome.operationErrors.length > 0
        ? ` (${outcome.operationErrors.join("; ")})`
        : "";
    const err = new HarnessError(
      `api server child (pid ${server.pid}) on :${server.port} did not confirm exit within ${opts.termBudgetMs ?? 10_000}ms SIGTERM + ${opts.killBudgetMs ?? 10_000}ms SIGKILL budgets — refusing to treat it as stopped${opNote}; log: ${server.logFile}`,
    );
    // No release proof: default deny.
    throw err;
  }
  if (outcome.operationErrors.length > 0 && !outcome.escalatedToKill) {
    // A dispatch failure on an ALREADY-CONFIRMED exit (e.g. the repeat stop
    // of a stopped server hitting ESRCH) is expected noise; anything else
    // is worth surfacing without changing the confirmed verdict.
    const expectedRepeat =
      outcome.exit.signal === null && !isProcessAlive(server.pid);
    if (!expectedRepeat) {
      console.warn(
        `[restartProcessHarness] stop operation errors on a confirmed exit: ${outcome.operationErrors.join("; ")}`,
      );
    }
  }
  return {
    code: outcome.exit.code,
    signal: outcome.exit.signal,
    exitAfterTermMs: outcome.exitAfterTermMs,
    escalatedToKill: outcome.escalatedToKill,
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
 * released the listening socket for a new bind race. An exit that cannot
 * be confirmed throws a HarnessError WITHOUT release proof (INV-05).
 */
export async function killHard(server: SpawnedApiServer): Promise<ChildExit> {
  let exited = await settledExitOf(server);
  if (exited === null) {
    try {
      process.kill(server.pid, "SIGKILL");
    } catch {
      // already gone — fall through to the proof phase
    }
    const raced = await raceUntilSettledOrTimeout(server.exitPromise, 5000);
    exited = raced === null ? null : raced.settled;
  }
  if (exited === null || isProcessAlive(server.pid)) {
    // No proof: release stays denied (default deny).
    throw new HarnessError(
      `old api server pid ${server.pid} still alive after SIGKILL — exit unconfirmed`,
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
  return exited;
}
