import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Test-fixture lifecycle authority.
 *
 * OWNERSHIP: one instance is owned by one {@link TestContext}; it owns the
 * admission gate, every tracked unit of admitted work, generation epochs,
 * quiescence proofs and the single-execution reset/dispose state machine.
 * Fastify apps, the database wrapper and the audit-write wrapper register
 * work with THIS instance; nothing else mutates its state.
 *
 * INVARIANT: destructive fixture operations (organization reset, pool end,
 * schema DROP) require an explicit quiescence proof issued by this authority
 * for the current generation. A timeout never grants that proof: it produces a
 * retryable `blocked` state while admission stays closed.
 */

export type FixtureLifecycleState =
  | "initializing"
  | "active"
  | "quiescing"
  | "quiescent"
  | "resetting"
  | "disposing"
  | "disposed"
  | "blocked"
  | "failed";

export type FixtureWorkKind = string;

export class FixtureAdmissionClosedError extends Error {
  readonly code = "FIXTURE_ADMISSION_CLOSED";
  constructor(
    readonly state: FixtureLifecycleState,
    readonly generation: number,
    readonly kind: FixtureWorkKind,
  ) {
    super(
      `Fixture admission is closed (state=${state}, generation=${generation}) while admitting ${kind}`,
    );
    this.name = "FixtureAdmissionClosedError";
  }
}

export class FixtureLifecycleStateError extends Error {
  readonly code = "FIXTURE_LIFECYCLE_STATE";
  constructor(message: string) {
    super(message);
    this.name = "FixtureLifecycleStateError";
  }
}

export interface PendingWorkDescriptor {
  readonly id: number;
  readonly kind: FixtureWorkKind;
  readonly generation: number;
  readonly parentId: number | null;
  readonly startedAt: number;
}

export interface PendingSourceDescriptor {
  readonly label: string;
  readonly pending: number;
}

export interface QuiescenceBlockedDetails {
  readonly generation: number;
  readonly timeoutMs: number;
  readonly pendingWork: readonly PendingWorkDescriptor[];
  readonly pendingSources: readonly PendingSourceDescriptor[];
}

export class FixtureQuiescenceBlockedError extends Error {
  readonly code = "FIXTURE_QUIESCENCE_BLOCKED";
  readonly retryable = true;
  constructor(readonly details: QuiescenceBlockedDetails) {
    const work = details.pendingWork
      .map((w) => `${w.kind}#${w.id}@gen${w.generation}`)
      .join(", ");
    const sources = details.pendingSources
      .map((s) => `${s.label}=${s.pending}`)
      .join(", ");
    super(
      `Fixture quiescence not proven within ${details.timeoutMs}ms (generation=${details.generation})` +
        `${work ? `; pending work: ${work}` : ""}` +
        `${sources ? `; pending sources: ${sources}` : ""}`,
    );
    this.name = "FixtureQuiescenceBlockedError";
  }
}

export class FixtureLifecycleError extends Error {
  readonly code = "FIXTURE_LIFECYCLE";
  constructor(
    message: string,
    readonly causeError?: unknown,
  ) {
    super(message);
    this.name = "FixtureLifecycleError";
    if (causeError !== undefined) {
      this.cause = causeError;
    }
  }
}

const QUIESCENCE_PROOF_BRAND = Symbol("exam.fixture.quiescenceProof");

/**
 * Proof that the issuing lifecycle observed zero admitted work and zero
 * external pending sources for its generation after admission was closed.
 * Only {@link FixtureLifecycle} can mint it (module-private brand).
 */
export interface QuiescenceProof {
  readonly [QUIESCENCE_PROOF_BRAND]: true;
  readonly generation: number;
  readonly issuedAt: number;
  readonly activeWork: 0;
}

interface WorkRecord {
  readonly id: number;
  readonly kind: FixtureWorkKind;
  readonly generation: number;
  readonly parentId: number | null;
  readonly startedAt: number;
  released: boolean;
}

export interface FixtureWorkToken {
  readonly id: number;
  readonly kind: FixtureWorkKind;
  readonly generation: number;
  release(): void;
  readonly released: boolean;
}

interface WorkContext {
  readonly token: WorkRecord;
  readonly generation: number;
}

export interface FixturePendingSource {
  readonly label: string;
  pending(): number;
  subscribe?(listener: () => void): () => void;
}

export interface FixtureLifecycleOptions {
  /** Monotonic clock used for every duration and deadline (never Date.now). */
  clock?: () => number;
  /** Default bound for quiescence waits. */
  defaultWaitTimeoutMs?: number;
}

/**
 * Lifecycle authority for one test fixture.
 *
 * State transitions:
 *   initializing -> active            (activate)
 *   initializing -> failed            (markInitializationFailed)
 *   active/quiescing/blocked -> quiescing -> quiescent  (quiesce)
 *   quiescent -> resetting -> active  (successful reset; generation++)
 *   quiescent -> resetting -> failed  (failed reset; failure is sticky)
 *   any non-disposed with quiescence -> disposing -> disposed | failed
 *   waiting past the bound -> blocked (retryable; admission stays closed)
 *
 * Work admission:
 *   - root work is admitted only in `active`;
 *   - derived work (registered inside an admitted async context) with the
 *     CURRENT generation is admitted while `active`, `quiescing` or `blocked`
 *     so a legal follow-up spawned by accepted work is never lost;
 *   - derived work from a stale generation, or any admission while
 *     `quiescent`/`resetting`/`disposing`/`disposed`/`failed`, is rejected.
 */
export class FixtureLifecycle {
  readonly #clock: () => number;
  readonly #defaultWaitTimeoutMs: number;
  readonly #als = new AsyncLocalStorage<WorkContext>();
  readonly #work = new Map<number, WorkRecord>();
  readonly #sources = new Set<FixturePendingSource>();
  readonly #waiters = new Set<() => void>();
  #nextWorkId = 1;
  #state: FixtureLifecycleState = "initializing";
  #generation = 1;
  #quiescenceProof: QuiescenceProof | null = null;
  #resetInFlight: Promise<unknown> | null = null;
  #resetFailure: unknown;
  #hasResetFailure = false;
  #disposePromise: Promise<void> | null = null;
  #disposeRequested = false;
  #failure: unknown;
  #hasFailure = false;
  #lastBlocked: FixtureQuiescenceBlockedError | null = null;
  #waitTimeoutMs: number | null = null;
  #resetCount = 0;
  #disposeCount = 0;

  constructor(options: FixtureLifecycleOptions = {}) {
    this.#clock = options.clock ?? (() => performance.now());
    this.#defaultWaitTimeoutMs = options.defaultWaitTimeoutMs ?? 10_000;
  }

  get state(): FixtureLifecycleState {
    return this.#state;
  }

  get generation(): number {
    return this.#generation;
  }

  get activeWorkCount(): number {
    return this.#work.size;
  }

  get resetCount(): number {
    return this.#resetCount;
  }

  get disposeCount(): number {
    return this.#disposeCount;
  }

  get lastBlockedError(): FixtureQuiescenceBlockedError | null {
    return this.#lastBlocked;
  }

  now(): number {
    return this.#clock();
  }

  /** Move an initialized fixture into the admitting state. */
  activate(): void {
    if (this.#state !== "initializing") {
      throw new FixtureLifecycleStateError(
        `activate() requires initializing; current state is ${this.#state}`,
      );
    }
    this.#state = "active";
  }

  markInitializationFailed(error: unknown): void {
    if (this.#state !== "initializing") {
      throw new FixtureLifecycleStateError(
        `markInitializationFailed() requires initializing; current state is ${this.#state}`,
      );
    }
    this.#state = "failed";
    this.#failure = error;
    this.#hasFailure = true;
  }

  /**
   * Open a new tracked unit of work.
   *
   * Inside an admitted async context this registers derived work (inheriting
   * the context generation). Outside any context it is a root admission and
   * requires the lifecycle to be `active`.
   */
  openWork(kind: FixtureWorkKind): FixtureWorkToken {
    const context = this.#als.getStore();
    if (context) {
      if (context.generation !== this.#generation) {
        throw new FixtureAdmissionClosedError(
          this.#state,
          this.#generation,
          kind,
        );
      }
      if (
        this.#state !== "active" &&
        this.#state !== "quiescing" &&
        this.#state !== "blocked"
      ) {
        throw new FixtureAdmissionClosedError(
          this.#state,
          this.#generation,
          kind,
        );
      }
      return this.#createToken(kind, context.generation, context.token.id);
    }
    // Initialization work (migrate/seed/startup queries) is tracked under the
    // initial generation so it can never be silently outstanding at activation.
    if (this.#state !== "active" && this.#state !== "initializing") {
      throw new FixtureAdmissionClosedError(
        this.#state,
        this.#generation,
        kind,
      );
    }
    return this.#createToken(kind, this.#generation, null);
  }

  /**
   * Run `fn` as tracked work. The token stays open until the returned promise
   * settles (success or failure), and `fn` runs inside the async context so
   * derivatives it spawns inherit the generation.
   */
  async run<T>(kind: FixtureWorkKind, fn: () => Promise<T> | T): Promise<T> {
    const token = this.openWork(kind);
    return this.#runWithToken(token, fn);
  }

  /** Run `fn` with an already-opened token. */
  async runWithToken<T>(
    token: FixtureWorkToken,
    fn: () => Promise<T> | T,
  ): Promise<T> {
    return this.#runWithToken(token as WorkTokenHandle, fn);
  }

  /**
   * Run `fn` inside the async context of an already-open token WITHOUT
   * releasing the token when `fn` returns. Callers that own an open lifetime
   * (e.g. an HTTP request whose token is released on response) use this to
   * propagate the generation context to handlers. The token itself is released
   * by its owner.
   */
  bindContext<T>(token: FixtureWorkToken, fn: () => T): T {
    const handle = token as WorkTokenHandle;
    const record: WorkRecord = this.#work.get(handle.id) ?? {
      id: handle.id,
      kind: handle.kind,
      generation: handle.generation,
      parentId: null,
      startedAt: this.#clock(),
      released: true,
    };
    return this.#als.run({ token: record, generation: handle.generation }, fn);
  }

  /**
   * Register a promise as derived/tracked work. The token is registered at
   * call time (so a task cannot start before quiescence observes it) and
   * released when the promise settles. The original promise is returned.
   */
  track<T>(kind: FixtureWorkKind, promise: Promise<T> | T): Promise<T> | T {
    const token = this.openWork(kind);
    const handle = token as WorkTokenHandle;
    if (isPromiseLike(promise)) {
      const p = Promise.resolve(promise);
      p.then(
        () => handle.release(),
        () => handle.release(),
      );
      return promise;
    }
    handle.release();
    return promise;
  }

  /** Register an external pending-work source (e.g. abandoned loop ticks). */
  addPendingSource(source: FixturePendingSource): () => void {
    this.#sources.add(source);
    const unsubscribe = source.subscribe?.(() => this.#onExternalChange());
    return () => {
      this.#sources.delete(source);
      unsubscribe?.();
    };
  }

  pendingWorkDescriptors(): PendingWorkDescriptor[] {
    return [...this.#work.values()].map((w) => ({
      id: w.id,
      kind: w.kind,
      generation: w.generation,
      parentId: w.parentId,
      startedAt: w.startedAt,
    }));
  }

  pendingSourceDescriptors(): PendingSourceDescriptor[] {
    const out: PendingSourceDescriptor[] = [];
    for (const source of this.#sources) {
      const pending = source.pending();
      if (pending > 0) out.push({ label: source.label, pending });
    }
    return out;
  }

  isQuiescenceProofValid(proof: QuiescenceProof): boolean {
    return this.#quiescenceProof === proof;
  }

  /**
   * Close admission and wait for quiescence. Returns a branded proof for the
   * current generation or throws {@link FixtureQuiescenceBlockedError} while
   * leaving admission closed (`blocked`).
   */
  async quiesce(options?: { timeoutMs?: number }): Promise<QuiescenceProof> {
    const timeoutMs = options?.timeoutMs ?? this.#defaultWaitTimeoutMs;
    if (this.#state === "initializing") {
      throw new FixtureLifecycleStateError(
        "cannot quiesce a fixture that has not finished initializing",
      );
    }
    if (this.#state === "quiescent" || this.#state === "resetting") {
      if (this.#quiescenceProof) return this.#quiescenceProof;
    }
    if (this.#state === "disposing" || this.#state === "disposed") {
      if (this.#quiescenceProof) return this.#quiescenceProof;
    }
    if (this.#state === "failed") {
      if (this.#quiescenceProof && this.#isQuiescentNow()) {
        return this.#quiescenceProof;
      }
    }
    if (this.#state === "active" || this.#state === "blocked") {
      this.#state = "quiescing";
    }
    if (this.#state !== "quiescing") {
      throw new FixtureLifecycleStateError(
        `cannot quiesce from state ${this.#state}`,
      );
    }
    return this.#waitForQuiescence(timeoutMs);
  }

  /**
   * Run a destructive reset operation only after proving quiescence.
   * Concurrent callers share one execution; success advances the generation
   * and reopens admission (unless disposal was requested concurrently); a
   * failure is terminal and sticky for future reset calls.
   */
  reset<T>(
    operation: (proof: QuiescenceProof) => Promise<T> | T,
    options?: { timeoutMs?: number; label?: string },
  ): Promise<T> {
    if (this.#disposeRequested || this.#state === "disposed") {
      return Promise.reject(
        new FixtureLifecycleError(
          `reset${options?.label ? ` (${options.label})` : ""} refused: disposal has been requested`,
        ),
      );
    }
    if (this.#hasResetFailure) {
      return Promise.reject(
        new FixtureLifecycleError(
          `reset${options?.label ? ` (${options.label})` : ""} refused: a previous reset failed`,
          this.#resetFailure,
        ),
      );
    }
    if (this.#state === "failed") {
      return Promise.reject(
        new FixtureLifecycleError(
          `reset${options?.label ? ` (${options.label})` : ""} refused: lifecycle failed`,
          this.#failure,
        ),
      );
    }
    if (this.#resetInFlight) {
      return this.#resetInFlight as Promise<T>;
    }
    const timeoutMs = options?.timeoutMs ?? this.#defaultWaitTimeoutMs;
    const run = this.#executeReset(operation, timeoutMs);
    this.#resetInFlight = run;
    void run.then(
      () => {
        if (this.#resetInFlight === run) this.#resetInFlight = null;
      },
      () => {
        if (this.#resetInFlight === run) this.#resetInFlight = null;
      },
    );
    return run;
  }

  async #executeReset<T>(
    operation: (proof: QuiescenceProof) => Promise<T> | T,
    timeoutMs: number,
  ): Promise<T> {
    let proof: QuiescenceProof;
    if (
      this.#state === "quiescent" &&
      this.#quiescenceProof &&
      this.#isQuiescentNow()
    ) {
      proof = this.#quiescenceProof;
    } else {
      if (this.#state === "active") {
        this.#state = "quiescing";
      }
      if (
        this.#state !== "quiescing" &&
        this.#state !== "blocked" &&
        this.#state !== "failed"
      ) {
        throw new FixtureLifecycleStateError(
          `reset cannot start from state ${this.#state}`,
        );
      }
      try {
        proof = await this.#waitForQuiescence(timeoutMs);
      } catch (err) {
        // Blocked-before-reset is retryable and must not become a sticky
        // reset failure.
        throw err;
      }
    }
    this.#state = "resetting";
    try {
      const result = await operation(proof);
      this.#resetCount += 1;
      this.#generation += 1;
      this.#quiescenceProof = null;
      if (this.#disposeRequested) {
        this.#state = "quiescent";
        this.#quiescenceProof = this.#mintProof();
      } else {
        this.#state = "active";
      }
      return result;
    } catch (err) {
      this.#state = "failed";
      this.#resetFailure = err;
      this.#hasResetFailure = true;
      if (!this.#failure) {
        this.#failure = err;
        this.#hasFailure = true;
      }
      if (!this.#quiescenceProof && this.#isQuiescentNow()) {
        this.#quiescenceProof = this.#mintProof();
      }
      throw err;
    }
  }

  /**
   * Close admission, wait for quiescence, then run `release` exactly once.
   *
   * - Repeated/concurrent callers share one execution and the same outcome.
   * - A failure is terminal: every caller observes the same rejection, and a
   *   later call rejects with the same error rather than reporting success.
   * - A {@link FixtureQuiescenceBlockedError} before any release, or a
   *   {@link FixtureReleaseBlockedError} surfaced by `release`, is retryable:
   *   the shared promise is cleared and admission stays closed.
   */
  dispose(
    release: () => Promise<void>,
    options?: { timeoutMs?: number; label?: string },
  ): Promise<void> {
    if (this.#disposePromise) return this.#disposePromise;
    if (this.#state === "disposed") return Promise.resolve();
    this.#disposeRequested = true;
    const timeoutMs = options?.timeoutMs ?? this.#defaultWaitTimeoutMs;
    const run = this.#executeDispose(release, timeoutMs);
    this.#disposePromise = run;
    void run.catch(() => {
      // If executeDispose cleared #disposePromise for a retryable block, make
      // sure it is not re-installed (it was assigned synchronously below).
    });
    return run;
  }

  async #executeDispose(
    release: () => Promise<void>,
    timeoutMs: number,
  ): Promise<void> {
    if (this.#resetInFlight) {
      try {
        await this.#resetInFlight;
      } catch {
        // The reset failure is recorded on the lifecycle; disposal still
        // proceeds against the quiescent state so resources can be reclaimed.
      }
    }
    if (this.#state === "initializing") {
      throw new FixtureLifecycleError(
        "cannot dispose a fixture that has not finished initializing",
      );
    }
    if (
      this.#quiescenceProof &&
      (this.#state === "quiescent" || this.#state === "resetting")
    ) {
      // Proof already issued for this generation.
    } else if (this.#state === "failed" && this.#quiescenceProof) {
      // Reset failed after quiescence; the zero-work proof stays valid.
    } else {
      if (this.#state === "active") this.#state = "quiescing";
      if (
        this.#state === "quiescing" ||
        this.#state === "blocked" ||
        this.#state === "failed"
      ) {
        try {
          await this.#waitForQuiescence(timeoutMs);
        } catch (err) {
          if (err instanceof FixtureQuiescenceBlockedError) {
            this.#disposePromise = null;
          }
          throw err;
        }
      } else if (this.#state !== "quiescent") {
        throw new FixtureLifecycleStateError(
          `cannot dispose from state ${this.#state}`,
        );
      }
    }
    this.#state = "disposing";
    try {
      await release();
    } catch (err) {
      if (err instanceof FixtureReleaseBlockedError) {
        this.#state = "blocked";
        this.#lastBlocked = err.quiescence;
        this.#disposePromise = null;
        throw err.quiescence;
      }
      this.#state = "failed";
      this.#failure = err;
      this.#hasFailure = true;
      throw err;
    }
    this.#disposeCount += 1;
    this.#quiescenceProof = null;
    this.#state = "disposed";
  }

  #createToken(
    kind: FixtureWorkKind,
    generation: number,
    parentId: number | null,
  ): FixtureWorkToken {
    const record: WorkRecord = {
      id: this.#nextWorkId++,
      kind,
      generation,
      parentId,
      startedAt: this.#clock(),
      released: false,
    };
    this.#work.set(record.id, record);
    const handle: WorkTokenHandle = {
      id: record.id,
      kind: record.kind,
      generation: record.generation,
      get released() {
        return record.released;
      },
      release: () => {
        if (record.released) return;
        record.released = true;
        this.#work.delete(record.id);
        this.#notifyWorkChanged();
      },
    };
    return handle;
  }

  async #runWithToken<T>(
    token: FixtureWorkToken,
    fn: () => Promise<T> | T,
  ): Promise<T> {
    const handle = token as WorkTokenHandle;
    try {
      return await this.bindContext(handle, async () => await fn());
    } finally {
      handle.release();
    }
  }

  #isQuiescentNow(): boolean {
    if (this.#work.size > 0) return false;
    for (const source of this.#sources) {
      if (source.pending() > 0) return false;
    }
    return true;
  }

  #mintProof(): QuiescenceProof {
    const proof: QuiescenceProof = Object.freeze({
      [QUIESCENCE_PROOF_BRAND]: true as const,
      generation: this.#generation,
      issuedAt: this.#clock(),
      activeWork: 0 as const,
    });
    this.#quiescenceProof = proof;
    return proof;
  }

  async #waitForQuiescence(timeoutMs: number): Promise<QuiescenceProof> {
    this.#waitTimeoutMs = timeoutMs;
    const deadline = this.#clock() + timeoutMs;
    while (true) {
      if (this.#isQuiescentNow()) {
        if (
          this.#state === "quiescing" ||
          this.#state === "blocked" ||
          this.#state === "active"
        ) {
          this.#state = "quiescent";
          const proof = this.#mintProof();
          this.#lastBlocked = null;
          this.#wakeAll();
          return proof;
        }
        if (this.#state === "failed") {
          return this.#quiescenceProof ?? this.#mintProof();
        }
        if (
          (this.#state === "quiescent" ||
            this.#state === "resetting" ||
            this.#state === "disposing") &&
          this.#quiescenceProof
        ) {
          return this.#quiescenceProof;
        }
      }
      const remaining = deadline - this.#clock();
      if (remaining <= 0) break;
      await this.#sleepUntilWakeOrDeadline(remaining);
    }
    if (this.#isQuiescentNow()) {
      if (
        this.#state === "quiescing" ||
        this.#state === "blocked" ||
        this.#state === "active"
      ) {
        this.#state = "quiescent";
        const proof = this.#mintProof();
        this.#lastBlocked = null;
        this.#wakeAll();
        return proof;
      }
      if (this.#quiescenceProof) return this.#quiescenceProof;
    }
    if (
      this.#state === "quiescing" ||
      this.#state === "active" ||
      this.#state === "blocked"
    ) {
      this.#state = "blocked";
    }
    const blocked = new FixtureQuiescenceBlockedError({
      generation: this.#generation,
      timeoutMs,
      pendingWork: this.pendingWorkDescriptors(),
      pendingSources: this.pendingSourceDescriptors(),
    });
    this.#lastBlocked = blocked;
    this.#wakeAll();
    throw blocked;
  }

  #sleepUntilWakeOrDeadline(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      let settled = false;
      const wake = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.#waiters.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, Math.max(1, Math.ceil(ms)));
      timer.unref?.();
      this.#waiters.add(wake);
    });
  }

  #notifyWorkChanged(): void {
    if (
      (this.#state === "quiescing" || this.#state === "blocked") &&
      this.#isQuiescentNow()
    ) {
      this.#state = "quiescent";
      this.#mintProof();
      this.#lastBlocked = null;
    }
    this.#wakeAll();
  }

  #onExternalChange(): void {
    this.#notifyWorkChanged();
  }

  #wakeAll(): void {
    for (const wake of [...this.#waiters]) wake();
  }
}

type WorkTokenHandle = FixtureWorkToken & { readonly id: number };

function isPromiseLike<T>(value: Promise<T> | T): value is Promise<T> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

// ---------------------------------------------------------------------------
// Resource ownership with dependency-aware, exception-safe release
// ---------------------------------------------------------------------------

export type ResourceReleaseStatus =
  | "pending"
  | "released"
  | "failed"
  | "blocked"
  | "skipped";

export interface ResourceReleaseRecord {
  readonly name: string;
  readonly status: ResourceReleaseStatus;
  readonly error?: unknown;
  readonly reason?: string;
  readonly durationMs?: number;
}

export interface FixtureResourceDefinition {
  release: () => Promise<void> | void;
  /**
   * Resources that must be released before this one is safe to release.
   * If a dependency is not released (failed, blocked or skipped), this
   * resource is retained and reported as skipped.
   */
  dependsOn?: string[] | (() => string[]);
  label?: string;
}

/**
 * Thrown by a resource release fn when the release is refused because a
 * precondition (e.g. quiescence of abandoned work) is not yet proven. The
 * registry records the resource as `blocked` and allows a later retry; it never
 * treats the resource as released.
 */
export class FixtureReleaseBlockedError extends Error {
  readonly retryable = true;
  constructor(
    message: string,
    readonly quiescence: FixtureQuiescenceBlockedError,
  ) {
    super(message);
    this.name = "FixtureReleaseBlockedError";
  }
}

interface ResourceEntry {
  readonly name: string;
  readonly definition: FixtureResourceDefinition;
  status: ResourceReleaseStatus;
  error?: unknown;
  reason?: string | undefined;
  durationMs?: number | undefined;
  attempts: number;
}

/**
 * Reverse-acquisition-order resource registry.
 *
 * INVARIANT: a release failure never prevents an independent resource from
 * being attempted, and a dependent resource is retained when any dependency
 * did not reach `released`. Blocked releases are retryable; failed releases
 * are terminal for the registry.
 */
export class FixtureResourceRegistry {
  readonly #entries = new Map<string, ResourceEntry>();
  readonly #order: string[] = [];
  readonly #clock: () => number;

  constructor(options?: { clock?: () => number }) {
    this.#clock = options?.clock ?? (() => performance.now());
  }

  register(name: string, definition: FixtureResourceDefinition): void {
    if (this.#entries.has(name)) {
      throw new FixtureLifecycleStateError(
        `resource ${name} is already registered`,
      );
    }
    this.#entries.set(name, {
      name,
      definition,
      status: "pending",
      attempts: 0,
    });
    this.#order.push(name);
  }

  has(name: string): boolean {
    return this.#entries.has(name);
  }

  statusOf(name: string): ResourceReleaseStatus | undefined {
    return this.#entries.get(name)?.status;
  }

  /**
   * Remove a resource from registry ownership (e.g. a prepared schema handle
   * that transfers its release responsibility to the caller's handle).
   */
  claim(name: string): void {
    if (!this.#entries.delete(name)) {
      throw new FixtureLifecycleStateError(
        `resource ${name} is not registered`,
      );
    }
    const index = this.#order.indexOf(name);
    if (index >= 0) this.#order.splice(index, 1);
  }

  names(): string[] {
    return [...this.#order];
  }

  /**
   * Run one release pass (reverse registration order = dependents first).
   * Re-running after a blocked outcome retries blocked resources and
   * re-evaluates retained dependents; released/failed entries are not
   * released again.
   */
  async releaseAll(): Promise<ResourceReleaseRecord[]> {
    for (const name of [...this.#order].reverse()) {
      const entry = this.#entries.get(name)!;
      await this.#releaseEntry(entry);
    }
    return this.#records();
  }

  /**
   * Release one resource immediately (used when an initialization step's
   * resource is no longer needed). Applies the same dependency/failure rules;
   * a failed entry is not retried.
   */
  async releaseOne(name: string): Promise<ResourceReleaseRecord> {
    const entry = this.#entries.get(name);
    if (!entry) {
      throw new FixtureLifecycleStateError(
        `resource ${name} is not registered`,
      );
    }
    await this.#releaseEntry(entry);
    return this.#records().find((r) => r.name === name)!;
  }

  async #releaseEntry(entry: ResourceEntry): Promise<void> {
    if (entry.status === "released" || entry.status === "failed") {
      return;
    }
    if (entry.status === "blocked" || entry.status === "skipped") {
      entry.status = "pending";
      entry.error = undefined;
      entry.reason = undefined;
    }
    const deps =
      typeof entry.definition.dependsOn === "function"
        ? entry.definition.dependsOn()
        : (entry.definition.dependsOn ?? []);
    const blockedBy: string[] = [];
    for (const dep of deps) {
      const depEntry = this.#entries.get(dep);
      if (!depEntry || depEntry.status !== "released") {
        blockedBy.push(
          `${dep}${depEntry ? `(${depEntry.status})` : "(not registered)"}`,
        );
      }
    }
    if (blockedBy.length > 0) {
      entry.status = "skipped";
      entry.reason = `dependency not released: ${blockedBy.join(", ")}`;
      return;
    }
    entry.attempts += 1;
    const started = this.#clock();
    try {
      await entry.definition.release();
      entry.status = "released";
      entry.error = undefined;
      entry.reason = undefined;
      entry.durationMs = this.#clock() - started;
    } catch (err) {
      entry.durationMs = this.#clock() - started;
      if (err instanceof FixtureReleaseBlockedError) {
        entry.status = "blocked";
        entry.error = err.quiescence;
      } else {
        entry.status = "failed";
        entry.error = err;
      }
    }
  }

  #records(): ResourceReleaseRecord[] {
    return [...this.#order].reverse().map((name) => {
      const entry = this.#entries.get(name)!;
      return {
        name,
        status: entry.status,
        ...(entry.error !== undefined ? { error: entry.error } : {}),
        ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
        ...(entry.durationMs !== undefined
          ? { durationMs: entry.durationMs }
          : {}),
      };
    });
  }
}

export interface ReleaseOutcome {
  readonly records: readonly ResourceReleaseRecord[];
  readonly failures: readonly ResourceReleaseRecord[];
  readonly blocked: readonly ResourceReleaseRecord[];
  readonly retained: readonly ResourceReleaseRecord[];
  readonly error: Error | null;
  readonly blockedError: FixtureQuiescenceBlockedError | null;
}

/** Classify a release pass and build an aggregate error preserving causes. */
export function summarizeResourceRelease(
  records: readonly ResourceReleaseRecord[],
): ReleaseOutcome {
  const failures = records.filter((r) => r.status === "failed");
  const blocked = records.filter((r) => r.status === "blocked");
  const retained = records.filter((r) => r.status === "skipped");
  const blockedError =
    (blocked.find((r) => r.error instanceof FixtureQuiescenceBlockedError)
      ?.error as FixtureQuiescenceBlockedError | undefined) ?? null;
  let error: Error | null = null;
  if (failures.length > 0 || retained.length > 0) {
    const parts: string[] = [];
    for (const r of failures) {
      parts.push(`release ${r.name} failed: ${String(r.error)}`);
    }
    for (const r of blocked) {
      parts.push(`release ${r.name} blocked: ${String(r.error)}`);
    }
    for (const r of retained) {
      parts.push(
        `retained ${r.name}: ${r.reason ?? "dependency not released"}`,
      );
    }
    const aggregate = new Error(
      `fixture resource cleanup failed: ${parts.join("; ")}`,
    ) as Error & { records?: readonly ResourceReleaseRecord[] };
    aggregate.cause = failures[0]?.error ?? blockedError ?? retained[0]?.reason;
    aggregate.records = records;
    error = aggregate;
  }
  return { records, failures, blocked, retained, error, blockedError };
}
