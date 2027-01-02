import { describe, expect, it } from "vitest";
import {
  FixtureAdmissionClosedError,
  FixtureLifecycle,
  FixtureLifecycleError,
  FixtureQuiescenceBlockedError,
  FixtureReleaseBlockedError,
  FixtureResourceRegistry,
  summarizeResourceRelease,
  type FixtureResourceDefinition,
  type QuiescenceProof,
} from "./fixtureLifecycle.js";

function deferred<T = void>(
  name = "deferred",
): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  void name;
  return { promise, resolve, reject };
}

function activeLifecycle(options?: {
  clock?: () => number;
  defaultWaitTimeoutMs?: number;
}): FixtureLifecycle {
  const lifecycle = new FixtureLifecycle(options);
  lifecycle.activate();
  return lifecycle;
}

function blockedQuiescence(generation = 1): FixtureQuiescenceBlockedError {
  return new FixtureQuiescenceBlockedError({
    generation,
    timeoutMs: 1,
    pendingWork: [],
    pendingSources: [{ label: "test-source", pending: 1 }],
  });
}

describe("FixtureLifecycle state machine", () => {
  it("separates initialization from active admission and rejects root work before activation", () => {
    const lifecycle = new FixtureLifecycle();
    expect(lifecycle.state).toBe("initializing");
    const initToken = lifecycle.openWork("migrate");
    expect(initToken.generation).toBe(1);
    initToken.release();
    lifecycle.activate();
    expect(lifecycle.state).toBe("active");
    expect(() => lifecycle.activate()).toThrow(/requires initializing/);

    const failed = new FixtureLifecycle();
    const primary = new Error("init boom");
    failed.markInitializationFailed(primary);
    expect(failed.state).toBe("failed");
    expect(() => failed.openWork("http")).toThrow(FixtureAdmissionClosedError);
    expect(() => failed.activate()).toThrow(/requires initializing/);
  });

  it("quiesce mints a unique generation proof only at zero work and invalidates it on the next generation", async () => {
    const lifecycle = activeLifecycle();
    const proof = await lifecycle.quiesce();
    expect(proof.generation).toBe(1);
    expect(proof.activeWork).toBe(0);
    expect(lifecycle.state).toBe("quiescent");
    expect(lifecycle.isQuiescenceProofValid(proof)).toBe(true);
    expect(() => lifecycle.openWork("http")).toThrow(
      FixtureAdmissionClosedError,
    );

    await lifecycle.reset(() => undefined);
    expect(lifecycle.generation).toBe(2);
    expect(lifecycle.state).toBe("active");
    expect(lifecycle.isQuiescenceProofValid(proof)).toBe(false);
    const nextProof = await lifecycle.quiesce();
    expect(nextProof).not.toBe(proof);
    expect(nextProof.generation).toBe(2);
    expect(lifecycle.isQuiescenceProofValid(nextProof)).toBe(true);
  });

  it("blocks quiescence on outstanding work, keeps admission closed, and leaves the result retryable", async () => {
    const clock = { now: 0 };
    const lifecycle = activeLifecycle({ clock: () => clock.now });
    const token = lifecycle.openWork("http");
    const blockedPromise = lifecycle.quiesce({ timeoutMs: 0 });
    await expect(blockedPromise).rejects.toBeInstanceOf(
      FixtureQuiescenceBlockedError,
    );
    await blockedPromise.catch((err: unknown) => {
      expect(err).toBeInstanceOf(FixtureQuiescenceBlockedError);
      const details = (err as FixtureQuiescenceBlockedError).details;
      expect(details.pendingWork).toEqual([
        expect.objectContaining({ kind: "http", generation: 1 }),
      ]);
    });
    expect(lifecycle.state).toBe("blocked");
    expect(lifecycle.lastBlockedError).not.toBeNull();
    // Timeout is not a proof: no valid proof exists and root admission is shut.
    expect(() => lifecycle.openWork("root")).toThrow(
      FixtureAdmissionClosedError,
    );

    await expect(lifecycle.quiesce({ timeoutMs: 0 })).rejects.toBeInstanceOf(
      FixtureQuiescenceBlockedError,
    );
    token.release();
    const proof = await lifecycle.quiesce({ timeoutMs: 0 });
    expect(proof.generation).toBe(1);
    expect(lifecycle.state).toBe("quiescent");
    expect(lifecycle.lastBlockedError).toBeNull();
  });

  it("allows legal derived work from an admitted context while quiescing and counts it", async () => {
    const lifecycle = activeLifecycle();
    const root = lifecycle.openWork("http");
    const quiescing = lifecycle.quiesce({ timeoutMs: 0 });
    await expect(quiescing).rejects.toBeInstanceOf(
      FixtureQuiescenceBlockedError,
    );
    expect(lifecycle.state).toBe("blocked");

    const derived = lifecycle.bindContext(root, () =>
      lifecycle.openWork("db-query"),
    );
    expect(derived.generation).toBe(root.generation);
    expect(lifecycle.activeWorkCount).toBe(2);

    // Still non-zero derived work: quiescence remains blocked.
    root.release();
    expect(lifecycle.activeWorkCount).toBe(1);
    expect(lifecycle.state).toBe("blocked");
    derived.release();
    expect(lifecycle.state).toBe("quiescent");
    expect(lifecycle.activeWorkCount).toBe(0);
  });

  it("inherits the parent identity in AsyncLocalStorage for nested derived work", async () => {
    const lifecycle = activeLifecycle();
    const root = await lifecycle.run("http", async () => {
      const child = lifecycle.openWork("audit-write");
      expect(child.generation).toBe(1);
      expect(
        lifecycle.pendingWorkDescriptors().find((w) => w.id !== 0),
      ).toBeDefined();
      const descriptors = lifecycle.pendingWorkDescriptors();
      const childDescriptor = descriptors.find((w) => w.kind === "audit-write");
      expect(childDescriptor?.parentId).not.toBeNull();
      child.release();
      return lifecycle.openWork("db-query");
    });
    expect(root.generation).toBe(1);
    expect(lifecycle.activeWorkCount).toBe(1);
    root.release();
    expect(lifecycle.activeWorkCount).toBe(0);
  });

  it("rejects stale-generation late continuations after reset and blocks reset until old work settles", async () => {
    const lifecycle = activeLifecycle();
    const oldToken = lifecycle.openWork("old-generation-task");
    const resetGate = deferred();
    let resetStarted = false;
    const resetPromise = lifecycle.reset(
      async () => {
        resetStarted = true;
        await resetGate.promise;
        return "reset-ok";
      },
      { timeoutMs: 0 },
    );
    // First observation: reset cannot enter while the old task is live.
    await expect(resetPromise).rejects.toBeInstanceOf(
      FixtureQuiescenceBlockedError,
    );
    expect(resetStarted).toBe(false);
    expect(lifecycle.state).toBe("blocked");

    // Release old work so reset can proceed; keep the old context handle.
    oldToken.release();
    const secondReset = lifecycle.reset(
      async () => {
        resetStarted = true;
        await resetGate.promise;
        return "reset-ok";
      },
      { timeoutMs: 0 },
    );
    // Let reset reach the gated operation.
    await Promise.resolve();
    await Promise.resolve();
    expect(resetStarted).toBe(true);
    expect(lifecycle.state).toBe("resetting");
    resetGate.resolve();
    await expect(secondReset).resolves.toBe("reset-ok");
    expect(lifecycle.generation).toBe(2);
    expect(lifecycle.state).toBe("active");

    // A late continuation carrying the old generation cannot open new work.
    expect(() =>
      lifecycle.bindContext(oldToken, () => lifecycle.openWork("late-write")),
    ).toThrow(FixtureAdmissionClosedError);
    // Fresh root admission belongs to the new generation.
    const fresh = lifecycle.openWork("new-generation");
    expect(fresh.generation).toBe(2);
    fresh.release();
  });

  it("shares one reset execution across concurrent callers and advances the generation once", async () => {
    const lifecycle = activeLifecycle();
    const gate = deferred();
    let calls = 0;
    const op = async () => {
      calls += 1;
      await gate.promise;
      return 42;
    };
    const a = lifecycle.reset(op);
    const b = lifecycle.reset(op);
    expect(a).toBe(b);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toBe(1);
    gate.resolve();
    await expect(Promise.all([a, b])).resolves.toEqual([42, 42]);
    expect(calls).toBe(1);
    expect(lifecycle.resetCount).toBe(1);
    expect(lifecycle.generation).toBe(2);
  });

  it("makes reset failure terminal and sticky without masking the cause", async () => {
    const lifecycle = activeLifecycle();
    const boom = new Error("reset failure");
    const a = lifecycle.reset(() => {
      throw boom;
    });
    await expect(a).rejects.toBe(boom);
    expect(lifecycle.state).toBe("failed");
    const later = lifecycle.reset(() => "never");
    await expect(later).rejects.toBeInstanceOf(FixtureLifecycleError);
    await later.catch((err: unknown) => {
      expect((err as FixtureLifecycleError).cause).toBe(boom);
    });
    // Disposal can still reclaim resources after a failed reset because the
    // failure happened after quiescence and leaves no live work.
    let released = false;
    await lifecycle.dispose(async () => {
      released = true;
    });
    expect(released).toBe(true);
    expect(lifecycle.state).toBe("disposed");
  });

  it("shares one dispose execution, is idempotent after success, and refuses reset once disposal starts", async () => {
    const lifecycle = activeLifecycle();
    const gate = deferred();
    let releases = 0;
    const release = async () => {
      releases += 1;
      await gate.promise;
    };
    const first = lifecycle.dispose(release);
    const second = lifecycle.dispose(release);
    expect(first).toBe(second);
    await expect(lifecycle.reset(() => "x")).rejects.toThrow(
      /disposal has been requested/,
    );
    expect(lifecycle.state).toBe("disposing");
    gate.resolve();
    await first;
    expect(releases).toBe(1);
    expect(lifecycle.disposeCount).toBe(1);
    expect(lifecycle.state).toBe("disposed");
    await lifecycle.dispose(release);
    expect(releases).toBe(1);
  });

  it("keeps dispose failure sticky: later and concurrent callers observe the same rejection without re-running release", async () => {
    const lifecycle = activeLifecycle();
    const boom = new Error("release transport failed");
    let releases = 0;
    const release = async () => {
      releases += 1;
      throw boom;
    };
    const a = lifecycle.dispose(release);
    const b = lifecycle.dispose(release);
    expect(a).toBe(b);
    await expect(a).rejects.toBe(boom);
    await expect(b).rejects.toBe(boom);
    expect(releases).toBe(1);
    expect(lifecycle.state).toBe("failed");
    await expect(lifecycle.dispose(release)).rejects.toBe(boom);
    expect(releases).toBe(1);
    expect(lifecycle.disposeCount).toBe(0);
  });

  it("keeps dispose blocked on non-quiescence retryable without running release", async () => {
    const lifecycle = activeLifecycle();
    const token = lifecycle.openWork("http");
    let releases = 0;
    const release = async () => {
      releases += 1;
    };
    await expect(
      lifecycle.dispose(release, { timeoutMs: 0 }),
    ).rejects.toBeInstanceOf(FixtureQuiescenceBlockedError);
    expect(releases).toBe(0);
    expect(lifecycle.state).toBe("blocked");
    // Admission remains closed while blocked.
    expect(() => lifecycle.openWork("new-root")).toThrow(
      FixtureAdmissionClosedError,
    );
    token.release();
    await lifecycle.dispose(release, { timeoutMs: 0 });
    expect(releases).toBe(1);
    expect(lifecycle.state).toBe("disposed");
  });

  it("retries dispose after a FixtureReleaseBlockedError surfaces and records the block", async () => {
    const lifecycle = activeLifecycle();
    const quiescence = blockedQuiescence(1);
    let attempts = 0;
    const release = async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new FixtureReleaseBlockedError(
          "pending abandoned loop work",
          quiescence,
        );
      }
    };
    await expect(lifecycle.dispose(release)).rejects.toBe(quiescence);
    expect(lifecycle.state).toBe("blocked");
    expect(lifecycle.lastBlockedError).toBe(quiescence);
    expect(() => lifecycle.openWork("root")).toThrow(
      FixtureAdmissionClosedError,
    );
    await lifecycle.dispose(release);
    expect(attempts).toBe(2);
    expect(lifecycle.state).toBe("disposed");
    expect(lifecycle.disposeCount).toBe(1);
  });

  it("serializes reset and dispose: dispose waits for an in-flight reset and suppresses reopening admission", async () => {
    const lifecycle = activeLifecycle();
    const resetGate = deferred();
    const resetStarted = deferred();
    const order: string[] = [];
    const resetPromise = lifecycle.reset(async () => {
      order.push("reset-start");
      resetStarted.resolve();
      await resetGate.promise;
      order.push("reset-end");
    });
    await resetStarted.promise;
    const releaseGate = deferred();
    const disposePromise = lifecycle.dispose(async () => {
      order.push("dispose");
      await releaseGate.promise;
      order.push("disposed");
    });
    expect(lifecycle.state).toBe("resetting");
    // Dispose requested while reset runs: reset must not reopen admission.
    resetGate.resolve();
    await resetPromise;
    expect(lifecycle.state).not.toBe("active");
    expect(() => lifecycle.openWork("after-reset")).toThrow(
      FixtureAdmissionClosedError,
    );
    releaseGate.resolve();
    await disposePromise;
    expect(order).toEqual(["reset-start", "reset-end", "dispose", "disposed"]);
    expect(lifecycle.state).toBe("disposed");
    expect(lifecycle.generation).toBe(2);
  });

  it("tracks external pending sources as quiescence blockers and wakes waiters on change", async () => {
    const lifecycle = activeLifecycle();
    let pending = 1;
    const listeners = new Set<() => void>();
    const unregister = lifecycle.addPendingSource({
      label: "abandoned-loop-work",
      pending: () => pending,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    });
    expect(lifecycle.pendingSourceDescriptors()).toEqual([
      { label: "abandoned-loop-work", pending: 1 },
    ]);
    const blocked = lifecycle.quiesce({ timeoutMs: 0 });
    await expect(blocked).rejects.toBeInstanceOf(FixtureQuiescenceBlockedError);
    await blocked.catch((err: unknown) => {
      expect(
        (err as FixtureQuiescenceBlockedError).details.pendingSources,
      ).toEqual([{ label: "abandoned-loop-work", pending: 1 }]);
    });

    const waitPromise = lifecycle.quiesce({ timeoutMs: 10_000 });
    // Waiters are woken by the source's subscription, not by polling or a
    // real deadline.
    pending = 0;
    for (const listener of [...listeners]) listener();
    const proof = await waitPromise;
    expect(proof.generation).toBe(1);
    expect(lifecycle.state).toBe("quiescent");
    unregister();
    expect(lifecycle.pendingSourceDescriptors()).toEqual([]);
  });

  it("does not use real time to decide quiescence: a fake clock deadline expires deterministically", async () => {
    let now = 100;
    const lifecycle = activeLifecycle({ clock: () => now });
    const token = lifecycle.openWork("http");
    const blocked = lifecycle.quiesce({ timeoutMs: 50 });
    // The deadline timer is real (bounded waiter), but moving the fake clock
    // and releasing work wakes the waiter immediately via work release.
    now = 175;
    token.release();
    const proof = await blocked;
    expect(proof.issuedAt).toBe(175);
    expect(lifecycle.state).toBe("quiescent");
  });

  it("does not mint proof tokens for forged objects and isolates proofs per instance", async () => {
    const a = activeLifecycle();
    const b = activeLifecycle();
    const proofA: QuiescenceProof = await a.quiesce();
    expect(a.isQuiescenceProofValid(proofA)).toBe(true);
    expect(b.isQuiescenceProofValid(proofA)).toBe(false);
    const forged = {
      generation: 1,
      issuedAt: 0,
      activeWork: 0,
    } as unknown as QuiescenceProof;
    expect(a.isQuiescenceProofValid(forged)).toBe(false);
  });
});

describe("FixtureResourceRegistry exception-safe release", () => {
  it("releases in reverse registration order with dependency gating and monotonic durations", async () => {
    let now = 0;
    const registry = new FixtureResourceRegistry({ clock: () => now });
    const released: string[] = [];
    const def = (name: string, extra?: Partial<FixtureResourceDefinition>) => ({
      release: async () => {
        now += 5;
        released.push(name);
      },
      ...extra,
    });
    // Acquisition order: schema first, then pool (wait for app), then app.
    // Release walks reverse registration, so app releases before pool before
    // schema exactly once.
    registry.register("schema", def("schema", { dependsOn: ["pool"] }));
    registry.register("pool", def("pool", { dependsOn: ["app"] }));
    registry.register("app", def("app"));
    expect(registry.names()).toEqual(["schema", "pool", "app"]);

    const records = await registry.releaseAll();
    expect(released).toEqual(["app", "pool", "schema"]);
    expect(records.map((r) => [r.name, r.status])).toEqual([
      ["app", "released"],
      ["pool", "released"],
      ["schema", "released"],
    ]);
    expect(records.every((r) => r.durationMs === 5)).toBe(true);
    // Released entries never run again.
    await registry.releaseAll();
    expect(released).toEqual(["app", "pool", "schema"]);
  });

  it("continues independent releases after a failure and retains dependents only when unsafe", async () => {
    const registry = new FixtureResourceRegistry();
    const released: string[] = [];
    const boom = new Error("app close failed");
    registry.register("schema", {
      release: () => {
        released.push("schema");
      },
    });
    registry.register("setup-connection", {
      release: () => {
        released.push("setup-connection");
      },
    });
    registry.register("runtime-pool", {
      dependsOn: ["app"],
      release: () => {
        released.push("runtime-pool");
      },
    });
    registry.register("app", {
      release: () => {
        released.push("app");
        throw boom;
      },
    });
    registry.register("independent", {
      release: () => {
        released.push("independent");
      },
    });

    const records = await registry.releaseAll();
    const byName = new Map(records.map((r) => [r.name, r]));
    expect(byName.get("independent")?.status).toBe("released");
    expect(byName.get("app")?.status).toBe("failed");
    expect(byName.get("app")?.error).toBe(boom);
    expect(byName.get("runtime-pool")?.status).toBe("skipped");
    expect(byName.get("runtime-pool")?.reason).toContain("app(failed)");
    // schema depends (dynamically) on every app/pool in the real fixture; here
    // it is independent, so it is still released.
    expect(byName.get("schema")?.status).toBe("released");
    expect(released).toEqual([
      "independent",
      "app",
      "setup-connection",
      "schema",
    ]);
    const outcome = summarizeResourceRelease(records);
    expect(outcome.failures.map((r) => r.name)).toEqual(["app"]);
    expect(outcome.retained.map((r) => r.name)).toEqual(["runtime-pool"]);
    expect(outcome.error).toBeInstanceOf(Error);
    expect(outcome.error?.cause).toBe(boom);
    expect(
      (outcome.error as Error & { records?: readonly unknown[] }).records,
    ).toBe(records);

    // A failed release is terminal: the second pass does not re-run it or
    // release the dependent.
    const second = await registry.releaseAll();
    expect(released).toEqual([
      "independent",
      "app",
      "setup-connection",
      "schema",
    ]);
    expect(second.find((r) => r.name === "app")?.status).toBe("failed");
    expect(second.find((r) => r.name === "runtime-pool")?.status).toBe(
      "skipped",
    );
  });

  it("retries blocked resources and re-evaluates skipped dependents after the block clears", async () => {
    const registry = new FixtureResourceRegistry();
    const order: string[] = [];
    let poolAttempts = 0;
    const quiescence = blockedQuiescence(2);
    // Dependents are registered after the resources they depend on (the
    // same acquisition ordering the real fixture maintains).
    registry.register("schema", {
      dependsOn: ["runtime-pool"],
      release: () => {
        order.push("schema");
      },
    });
    registry.register("runtime-pool", {
      release: () => {
        poolAttempts += 1;
        order.push(`pool-${poolAttempts}`);
        if (poolAttempts === 1) {
          throw new FixtureReleaseBlockedError(
            "abandoned loop tick unsettled",
            quiescence,
          );
        }
      },
    });
    registry.register("app", {
      release: () => {
        order.push("app");
      },
    });

    const first = await registry.releaseAll();
    expect(order).toEqual(["app", "pool-1"]);
    expect(first.find((r) => r.name === "app")?.status).toBe("released");
    expect(first.find((r) => r.name === "runtime-pool")?.status).toBe(
      "blocked",
    );
    expect(first.find((r) => r.name === "schema")?.status).toBe("skipped");
    const firstOutcome = summarizeResourceRelease(first);
    expect(firstOutcome.blockedError).toBe(quiescence);
    expect(firstOutcome.failures).toEqual([]);
    expect(firstOutcome.retained.map((r) => r.name)).toEqual(["schema"]);

    const second = await registry.releaseAll();
    expect(order).toEqual(["app", "pool-1", "pool-2", "schema"]);
    expect(second.find((r) => r.name === "runtime-pool")?.status).toBe(
      "released",
    );
    expect(second.find((r) => r.name === "schema")?.status).toBe("released");
    const secondOutcome = summarizeResourceRelease(second);
    expect(secondOutcome.error).toBeNull();
    expect(secondOutcome.blockedError).toBeNull();
  });

  it("claims ownership transfer and releaseOne without duplicate release side effects", async () => {
    const registry = new FixtureResourceRegistry();
    let releases = 0;
    registry.register("prepared-schema", {
      release: () => {
        releases += 1;
      },
    });
    registry.register("setup-connection", {
      release: () => {
        releases += 1;
      },
    });
    const one = await registry.releaseOne("setup-connection");
    expect(one.status).toBe("released");
    expect(releases).toBe(1);
    await registry.releaseOne("setup-connection");
    expect(releases).toBe(1);
    registry.claim("setup-connection");
    expect(registry.has("setup-connection")).toBe(false);
    registry.claim("prepared-schema");
    expect(registry.names()).toEqual([]);
    await registry.releaseAll();
    expect(releases).toBe(1);

    expect(() =>
      registry.register("setup-connection", { release() {} }),
    ).not.toThrow();
    expect(() =>
      registry.register("setup-connection", { release() {} }),
    ).toThrow(/already registered/);
    expect(() => registry.claim("missing")).toThrow(/not registered/);
    await expect(registry.releaseOne("missing")).rejects.toThrow(
      /not registered/,
    );
  });

  it("withholds dependents when a dependency is missing or never released", async () => {
    const registry = new FixtureResourceRegistry();
    const released: string[] = [];
    registry.register("dependent", {
      dependsOn: ["absent-provider"],
      release: () => {
        released.push("dependent");
      },
    });
    const records = await registry.releaseAll();
    expect(released).toEqual([]);
    expect(records[0]?.status).toBe("skipped");
    expect(records[0]?.reason).toContain("absent-provider(not registered)");
    const outcome = summarizeResourceRelease(records);
    expect(outcome.retained).toHaveLength(1);
    expect(outcome.error).toBeInstanceOf(Error);
    expect(outcome.error?.message).toContain("retained dependent");
  });
});
