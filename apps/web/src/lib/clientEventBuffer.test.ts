import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ClientEvent } from "@exam/contracts";
import type { ClientEventPostResult } from "./clientEvents";
import { ClientEventBuffer } from "./clientEventBuffer";
import { setBuffer, logger } from "./logger";
import { setSessionPrincipal } from "./sessionPrincipal";

function makeEvent(name = "test.event"): ClientEvent {
  return {
    kind: "log",
    level: "info",
    name,
    occurredAt: "2026-06-25T00:00:00.000Z",
  };
}

/**
 * #874 PR-W send contract. A transport override that ACKNOWLEDGES every
 * event it receives; a transport override that leaves everything
 * UNCONFIRMED (the old boolean-failure case).
 */
const ackAllImpl = async (events: ClientEvent[]) => ({
  acknowledgedCount: events.length,
  rejected: [],
});
const retryAllImpl = async () => ({ acknowledgedCount: 0, rejected: [] });

/** Buffers created by {@link makeBuffer}, disposed after every test. */
const buffers: ClientEventBuffer[] = [];

beforeEach(() => {
  buffers.length = 0;
  // Reset the logger singleton so tests don't share state.
  setBuffer(null);
});

afterEach(() => {
  for (const b of buffers) b.dispose();
  buffers.length = 0;
  setBuffer(null);
  vi.useRealTimers();
});

function makeBuffer(opts: ConstructorParameters<typeof ClientEventBuffer>[0]) {
  const b = new ClientEventBuffer(opts);
  buffers.push(b);
  return b;
}

describe("ClientEventBuffer", () => {
  it("queues events until batch size triggers a flush", async () => {
    const send = vi.fn(ackAllImpl);
    const buf = makeBuffer({
      send,
      batchSize: 3,
      flushIntervalMs: 0,
    });
    buf.push(makeEvent("e1"));
    buf.push(makeEvent("e2"));
    // Below batch size: no flush yet.
    expect(send).not.toHaveBeenCalled();
    expect(buf.size).toBe(2);

    buf.push(makeEvent("e3"));
    // Batch size reached → flush scheduled; let microtasks settle.
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0]![0]).toHaveLength(3);
    expect(buf.size).toBe(0);
  });

  it("flush sends the current queue and reports count", async () => {
    const send = vi.fn(ackAllImpl);
    const buf = makeBuffer({ send, batchSize: 100, flushIntervalMs: 0 });
    buf.push(makeEvent("a"));
    buf.push(makeEvent("b"));
    const sent = await buf.flush();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toHaveLength(2);
    expect(sent).toBe(2);
    expect(buf.size).toBe(0);
  });

  it("flush on empty queue is a no-op", async () => {
    const send = vi.fn(ackAllImpl);
    const buf = makeBuffer({ send, batchSize: 100, flushIntervalMs: 0 });
    const sent = await buf.flush();
    expect(send).not.toHaveBeenCalled();
    expect(sent).toBe(0);
  });

  it("does not throw and requeues the batch on transient send failure", async () => {
    // H-requeue: a failed flush re-enqueues the batch to the FRONT of the
    // queue so the next (post-backoff) flush retries it, instead of silently
    // dropping it. Combined with maxBufferSize this stays memory-bounded.
    const send = vi.fn(retryAllImpl);
    const buf = makeBuffer({ send, batchSize: 100, flushIntervalMs: 0 });
    buf.push(makeEvent("x"));
    await buf.flush();
    // Batch survives in the queue for retry.
    expect(buf.size).toBe(1);
  });

  it("retried batch is sent again once backoff elapses (transient recovery)", async () => {
    // First flush fails (transient), second succeeds -> data not lost.
    const send = vi
      .fn()
      .mockResolvedValueOnce({ acknowledgedCount: 0, rejected: [] })
      .mockImplementation(ackAllImpl);
    const buf = makeBuffer({ send, batchSize: 100, flushIntervalMs: 0 });
    buf.push(makeEvent("keep"));
    await buf.flush(); // fails, requeued
    expect(buf.size).toBe(1);
    // Force the backoff window to be in the past so the next flush can run.
    buf.clearBackoffForTest();
    const sent = await buf.flush();
    expect(sent).toBe(1);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("does not throw when send rejects (defensive)", async () => {
    const send = vi.fn().mockRejectedValue(new Error("network"));
    const buf = makeBuffer({ send, batchSize: 100, flushIntervalMs: 0 });
    buf.push(makeEvent("y"));
    await expect(buf.flush()).resolves.toBe(0);
    // Requeued for retry (same as a boolean failure).
    expect(buf.size).toBe(1);
  });

  it("backs off after a failed flush (skips retries within backoff window)", async () => {
    const send = vi.fn(retryAllImpl);
    const buf = makeBuffer({ send, batchSize: 100, flushIntervalMs: 0 });
    buf.push(makeEvent("f1"));
    await buf.flush(); // fails, requeued to front
    expect(send).toHaveBeenCalledTimes(1);
    // Immediately after a failure, backoff skips the next flush attempt even
    // though the batch is still queued.
    buf.push(makeEvent("f2"));
    const sent = await buf.flush();
    expect(sent).toBe(0);
    expect(send).toHaveBeenCalledTimes(1); // still only the first attempt
    // The failed batch remains queued for a later retry.
    expect(buf.size).toBe(2);
  });

  it("pagehide flush bypasses the backoff window (best-effort unload send)", async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({ acknowledgedCount: 0, rejected: [] })
      .mockImplementation(ackAllImpl);
    const buf = makeBuffer({ send, batchSize: 100, flushIntervalMs: 0 });
    buf.push(makeEvent("u1"));
    await buf.flush(); // fails → backoff set
    expect(buf.currentBackoffForTest()).toBeGreaterThan(0);

    // A regular flush during the backoff window is still skipped.
    buf.push(makeEvent("u2"));
    await expect(buf.flush()).resolves.toBe(0);
    expect(send).toHaveBeenCalledTimes(1);

    // The pagehide lifecycle flush sends despite the backoff window — a
    // candidate closing the tab during backoff must not lose the batch.
    window.dispatchEvent(new Event("pagehide"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("successful pagehide flush clears the backoff window", async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({ acknowledgedCount: 0, rejected: [] })
      .mockImplementation(ackAllImpl);
    const buf = makeBuffer({ send, batchSize: 100, flushIntervalMs: 0 });
    buf.push(makeEvent("r1"));
    await buf.flush();
    expect(buf.currentBackoffForTest()).toBeGreaterThan(0);

    window.dispatchEvent(new Event("pagehide"));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(buf.currentBackoffForTest()).toBe(0);
    expect(buf.size).toBe(0);
  });

  it("visibilitychange hidden flush still respects the backoff window", async () => {
    const send = vi.fn(retryAllImpl);
    const buf = makeBuffer({ send, batchSize: 100, flushIntervalMs: 0 });
    buf.push(makeEvent("v1"));
    await buf.flush();
    expect(send).toHaveBeenCalledTimes(1);

    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    window.dispatchEvent(new Event("visibilitychange"));
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Only pagehide bypasses the backoff; a mere tab-hide does not.
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("grows backoff exponentially across consecutive failures", async () => {
    // Exponential backoff: each consecutive failure roughly doubles the wait.
    // Assert on the COMPUTED backoff (pure function of consecutiveFailures),
    // not currentBackoffForTest() — that returns a remaining-time value
    // (flushBlockedUntil - Date.now()) that shrinks as real wall-clock elapses
    // between flush() and the assertion, flaking as `expected 9 >= 10` under
    // CI coverage instrumentation.
    const send = vi.fn(retryAllImpl);
    const buf = makeBuffer({
      send,
      batchSize: 100,
      flushIntervalMs: 0,
      // Tiny base so the test runs fast; doubling still observable.
      failureBackoffBaseMs: 10,
    });
    buf.push(makeEvent("b1"));
    await buf.flush();
    // After 1 failure: base * 2^0 = 10.
    expect(buf.computeBackoffForTest()).toBe(10);

    // Second consecutive failure should double the backoff.
    buf.clearBackoffForTest();
    buf.push(makeEvent("b2"));
    await buf.flush();
    // After 2 failures: base * 2^1 = 20 — strictly greater than the first.
    expect(buf.computeBackoffForTest()).toBe(20);
  });

  it("resets backoff to zero after a successful flush", async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({ acknowledgedCount: 0, rejected: [] })
      .mockImplementation(ackAllImpl);
    const buf = makeBuffer({
      send,
      batchSize: 100,
      flushIntervalMs: 0,
      failureBackoffBaseMs: 10,
    });
    buf.push(makeEvent("r"));
    await buf.flush(); // fail
    // Computed backoff is the base after one failure (deterministic, not
    // wall-clock dependent).
    expect(buf.computeBackoffForTest()).toBe(10);
    buf.clearBackoffForTest();
    await buf.flush(); // success
    // On success, flushBlockedUntil is reset to 0, so the buffer is fully
    // unblocked. This remaining-time value is deterministic (always 0) because
    // the window is in the past — unlike the post-failure case.
    expect(buf.currentBackoffForTest()).toBe(0);
  });

  it("bounds memory: requeued batch is still subject to max buffer size", async () => {
    // Requeue must not grow the queue beyond maxBufferSize even under failures.
    const send = vi.fn(retryAllImpl);
    const buf = makeBuffer({
      send,
      batchSize: 2,
      flushIntervalMs: 0,
      maxBufferSize: 3,
    });
    buf.push(makeEvent("1"));
    buf.push(makeEvent("2")); // triggers flush (batchSize 2), fails, requeued
    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    buf.push(makeEvent("3"));
    buf.push(makeEvent("4"));
    buf.push(makeEvent("5")); // over cap regardless of requeue
    expect(buf.size).toBeLessThanOrEqual(3);
  });

  it("drops oldest events when exceeding max buffer size", () => {
    const send = vi.fn(ackAllImpl);
    const buf = makeBuffer({
      send,
      batchSize: 1000, // never auto-flush
      flushIntervalMs: 0,
      maxBufferSize: 3,
    });
    buf.push(makeEvent("1"));
    buf.push(makeEvent("2"));
    buf.push(makeEvent("3"));
    buf.push(makeEvent("4")); // overflow by 1
    expect(buf.size).toBe(3); // capped
  });
});

describe("logger → buffer integration", () => {
  it("logger attaches a unique eventId per event; a resent batch carries the SAME ids (#863 idempotency)", async () => {
    // First flush fails (ACK lost), the batch requeues, the retry sends the
    // identical event objects — so the server-side (org, user, eventId)
    // unique key absorbs the duplicate instead of storing it twice.
    const send = vi
      .fn()
      .mockResolvedValueOnce({ acknowledgedCount: 0, rejected: [] })
      .mockImplementation(ackAllImpl);
    const buf = new ClientEventBuffer({
      send,
      batchSize: 100,
      flushIntervalMs: 0,
    });
    setBuffer(buf);
    logger.warn("test.idem.one");
    logger.warn("test.idem.two");
    await buf.flush(); // fails, requeued
    expect(buf.size).toBe(2);
    buf.clearBackoffForTest();
    const sent = await buf.flush();
    expect(sent).toBe(2);
    expect(send).toHaveBeenCalledTimes(2);
    const first = send.mock.calls[0]![0] as ClientEvent[];
    const retry = send.mock.calls[1]![0] as ClientEvent[];
    // Ids exist, are unique per event, and are IDENTICAL across the resend.
    expect(first.map((e) => e.eventId)).toEqual(retry.map((e) => e.eventId));
    expect(new Set(first.map((e) => e.eventId)).size).toBe(2);
    expect(first[0]!.eventId).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
  });

  it("logger routes events through the buffer and sanitizes metadata", async () => {
    const send = vi.fn(ackAllImpl);
    const buf = new ClientEventBuffer({
      send,
      batchSize: 100,
      flushIntervalMs: 0,
    });
    setBuffer(buf);

    logger.warn("test.warn.event", { password: "secret", keep: 1 });
    expect(buf.size).toBe(1);

    await buf.flush();
    expect(send).toHaveBeenCalledTimes(1);
    const sent = send.mock.calls[0]![0] as ClientEvent[];
    expect(sent[0]!.level).toBe("warn");
    expect(sent[0]!.name).toBe("test.warn.event");
    // Sanitized before reaching the transport.
    expect(sent[0]!.metadata).toEqual({ password: "[redacted]", keep: 1 });
  });

  it("logger never throws even if the buffer is broken", () => {
    // Inject a buffer whose push throws; the logger must swallow it.
    const buf = new ClientEventBuffer({
      send: vi.fn().mockResolvedValue(true),
      batchSize: 100,
      flushIntervalMs: 0,
    });
    buf.push = () => {
      throw new Error("boom");
    };
    setBuffer(buf);
    expect(() => logger.error("no.throw")).not.toThrow();
  });
});

// #874 PR-W poison-batch recovery. The transport result now classifies each
// round trip (acknowledged prefix / deterministic rejections / unconfirmed),
// so the buffer must: keep determinately-rejected events OUT of the queue,
// keep their schema-valid peers pending for bounded-backoff retry with the
// ORIGINAL eventId/occurredAt/payload, never count a rejection as accepted,
// and record payload-free local diagnostics for the visible loss. Scaffolding
// (buffers / hooks / makeBuffer) is shared at module scope.
describe("ClientEventBuffer — poison batch isolation (#874 PR-W)", () => {
  it("isolates a determinately rejected event and keeps its valid peers pending in order", async () => {
    const send = vi.fn(async (_events: ClientEvent[]) => ({
      acknowledgedCount: 0,
      rejected: [{ index: 1, fields: ["occurredAt"] }],
    }));
    const buf = makeBuffer({ send, batchSize: 100, flushIntervalMs: 0 });
    buf.push(makeEvent("good.one"));
    buf.push(makeEvent("poison"));
    buf.push(makeEvent("good.two"));

    // The flush itself confirmed nothing: rejected events are NOT accepted.
    await expect(buf.flush()).resolves.toBe(0);
    // The poison is gone; its schema-valid peers stay queued, in order.
    expect(buf.size).toBe(2);
    expect(buf.getRejectedDiagnostics()).toEqual([
      { identifier: "poison", fields: ["occurredAt"] },
    ]);

    // Retry after the isolation sends ONLY the valid peers, unchanged.
    buf.clearBackoffForTest();
    await buf.flush();
    expect(send).toHaveBeenCalledTimes(2);
    const resent = send.mock.calls[1]![0] as ClientEvent[];
    expect(resent.map((e) => e.name)).toEqual(["good.one", "good.two"]);
  });

  it("diagnostics prefer the stable eventId and never retain the payload", async () => {
    const send = vi.fn(async () => ({
      acknowledgedCount: 0,
      rejected: [{ index: 0, fields: ["occurredAt"] }],
    }));
    const buf = makeBuffer({ send, batchSize: 100, flushIntervalMs: 0 });
    buf.push({
      ...makeEvent("poison.named"),
      eventId: "evt-poison-000000001",
      metadata: { secret: "sensitive-payload" },
    });
    await buf.flush();
    expect(buf.getRejectedDiagnostics()).toEqual([
      { identifier: "evt-poison-000000001", fields: ["occurredAt"] },
    ]);
    expect(JSON.stringify(buf.getRejectedDiagnostics())).not.toContain(
      "sensitive-payload",
    );
  });

  it("bounds retained diagnostics while still counting every rejection", async () => {
    const send = vi.fn(async () => ({
      acknowledgedCount: 0,
      rejected: [{ index: 0, fields: ["occurredAt"] }],
    }));
    const buf = makeBuffer({ send, batchSize: 100, flushIntervalMs: 0 });
    for (let i = 0; i < 60; i++) {
      buf.push(makeEvent(`poison.${i}`));
      await buf.flush();
      expect(buf.size).toBe(0);
    }
    // All rejections counted; only the most recent entries retained.
    expect(buf.rejectedEventCount).toBe(60);
    expect(buf.getRejectedDiagnostics().length).toBeLessThanOrEqual(50);
    expect(buf.getRejectedDiagnostics().at(-1)!.identifier).toBe("poison.59");
  });

  it("resolves the batch when every event is determinately rejected (no retry loop)", async () => {
    const send = vi.fn(async (_events: ClientEvent[]) => ({
      acknowledgedCount: 0,
      rejected: [
        { index: 0, fields: ["occurredAt"] },
        { index: 1, fields: ["occurredAt"] },
      ],
    }));
    const buf = makeBuffer({ send, batchSize: 100, flushIntervalMs: 0 });
    buf.push(makeEvent("bad.one"));
    buf.push(makeEvent("bad.two"));
    await expect(buf.flush()).resolves.toBe(0);
    // Queue is empty and the channel answered definitively: no backoff debt.
    expect(buf.size).toBe(0);
    expect(buf.currentBackoffForTest()).toBe(0);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("keeps only unconfirmed events when a later sub-batch fails after an acknowledged one", async () => {
    const send = vi.fn(async (_events: ClientEvent[]) => ({
      acknowledgedCount: 2,
      rejected: [],
    }));
    const buf = makeBuffer({ send, batchSize: 100, flushIntervalMs: 0 });
    buf.push(makeEvent("acked.0"));
    buf.push(makeEvent("acked.1"));
    buf.push(makeEvent("pending.2"));
    await expect(buf.flush()).resolves.toBe(2);
    expect(buf.size).toBe(1);
    buf.clearBackoffForTest();
    await buf.flush();
    const resent = send.mock.calls[1]![0] as ClientEvent[];
    expect(resent.map((e) => e.name)).toEqual(["pending.2"]);
  });

  it("removes rejected events from a partially acknowledged batch and requeues the rest", async () => {
    const send = vi.fn(async (_events: ClientEvent[]) => ({
      acknowledgedCount: 1,
      rejected: [{ index: 2, fields: ["occurredAt"] }],
    }));
    const buf = makeBuffer({ send, batchSize: 100, flushIntervalMs: 0 });
    buf.push(makeEvent("acked.0"));
    buf.push(makeEvent("pending.1"));
    buf.push(makeEvent("poison.2"));
    buf.push(makeEvent("pending.3"));
    await expect(buf.flush()).resolves.toBe(1);
    expect(buf.size).toBe(2);
    expect(buf.getRejectedDiagnostics()).toEqual([
      { identifier: "poison.2", fields: ["occurredAt"] },
    ]);
    buf.clearBackoffForTest();
    await buf.flush();
    const resent = send.mock.calls[1]![0] as ClientEvent[];
    expect(resent.map((e) => e.name)).toEqual(["pending.1", "pending.3"]);
  });

  it("keeps new events flowing: a poison event never blocks later valid events", async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({
        acknowledgedCount: 0,
        rejected: [{ index: 0, fields: ["occurredAt"] }],
      })
      .mockResolvedValueOnce({ acknowledgedCount: 1, rejected: [] });
    const buf = makeBuffer({ send, batchSize: 100, flushIntervalMs: 0 });
    buf.push(makeEvent("poison"));
    await buf.flush();
    // New traffic after the poison was identified.
    buf.push(makeEvent("fresh.valid"));
    buf.clearBackoffForTest();
    await expect(buf.flush()).resolves.toBe(1);
    const resent = send.mock.calls[1]![0] as ClientEvent[];
    expect(resent.map((e) => e.name)).toEqual(["fresh.valid"]);
    expect(buf.size).toBe(0);
  });

  it("treats an ambiguous 400 as pending, deleting nothing, and records the protocol diagnostic (§C4.5)", async () => {
    const send = vi.fn(
      async (_events: ClientEvent[]): Promise<ClientEventPostResult> => ({
        acknowledgedCount: 0,
        rejected: [],
        protocolAnomaly: {
          status: 400,
          reason: "http_400_without_usable_event_indices",
        },
      }),
    );
    const buf = makeBuffer({ send, batchSize: 100, flushIntervalMs: 0 });
    buf.push(makeEvent("keep.0"));
    buf.push(makeEvent("keep.1"));
    await expect(buf.flush()).resolves.toBe(0);
    // Nothing was determinate: the whole batch stays queued for backoff retry.
    expect(buf.size).toBe(2);
    expect(buf.getRejectedDiagnostics()).toEqual([]);
    expect(buf.rejectedEventCount).toBe(0);
    // The protocol violation is visibly diagnosable — unlike a network
    // failure, an ambiguous 400 is a protocol-level event.
    expect(buf.protocolAnomalyCount).toBe(1);
    expect(buf.getProtocolAnomalies()).toEqual([
      { status: 400, reason: "http_400_without_usable_event_indices" },
    ]);
  });

  it("does NOT record a protocol diagnostic for a network-style retry (no 400 seen)", async () => {
    const send = vi.fn(retryAllImpl);
    const buf = makeBuffer({ send, batchSize: 100, flushIntervalMs: 0 });
    buf.push(makeEvent("keep.0"));
    await expect(buf.flush()).resolves.toBe(0);
    expect(buf.size).toBe(1);
    expect(buf.protocolAnomalyCount).toBe(0);
    expect(buf.getProtocolAnomalies()).toEqual([]);
  });

  it("does NOT record a protocol diagnostic when a 400 determinately names events", async () => {
    const send = vi.fn(async () => ({
      acknowledgedCount: 0,
      rejected: [{ index: 0, fields: ["occurredAt"] }],
    }));
    const buf = makeBuffer({ send, batchSize: 100, flushIntervalMs: 0 });
    buf.push(makeEvent("poison"));
    await expect(buf.flush()).resolves.toBe(0);
    expect(buf.size).toBe(0);
    expect(buf.protocolAnomalyCount).toBe(0);
    expect(buf.getProtocolAnomalies()).toEqual([]);
  });
});

describe("ClientEventBuffer — credential session (ADR-030 Q11-c, #645)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    setSessionPrincipal(null);
  });

  // The real transport, and the answer the server gives a credential
  // session for every batch. Without the transport's own guard that 403 is
  // an UNCONFIRMED outcome, and the buffer re-sends the same undeliverable
  // events with backoff for the whole exam.
  it("settles a credential session's events without a round-trip — no requeue, no backoff debt", async () => {
    setSessionPrincipal("candidate_session");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const buf = makeBuffer({ batchSize: 100, flushIntervalMs: 0 });

    buf.push(makeEvent("exam_page_loaded"));
    buf.push(makeEvent("exam_telemetry"));

    await expect(buf.flush()).resolves.toBe(2);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(buf.size).toBe(0);
    expect(buf.currentBackoffForTest()).toBe(0);
  });
});
