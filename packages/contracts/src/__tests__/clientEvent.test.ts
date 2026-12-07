import { describe, it, expect } from "vitest";
import {
  ClientEventSchema,
  ClientEventBatchSchema,
  CLIENT_EVENT_BATCH_MAX_SIZE,
  CLIENT_EVENT_METADATA_MAX_BYTES,
  CLIENT_EVENT_METADATA_MAX_DEPTH,
} from "../clientEvent.js";
// Byte-count oracle for the multi-byte safety row (the single authority).
import { utf8ByteLength } from "@exam/domain";

/** Minimal valid event factory. */
function baseEvent(overrides: Record<string, unknown> = {}) {
  return {
    kind: "log",
    level: "info",
    name: "system_diagnostics.refreshed",
    occurredAt: "2026-06-25T00:00:00.000Z",
    ...overrides,
  };
}

describe("ClientEventSchema", () => {
  it("accepts a minimal valid event", () => {
    const result = ClientEventSchema.safeParse(baseEvent());
    expect(result.success).toBe(true);
  });

  it("accepts all optional fields", () => {
    const result = ClientEventSchema.safeParse(
      baseEvent({
        route: "/admin/diagnostics",
        attemptId: "att-1",
        examId: "exam-1",
        questionId: "q-1",
        clientSessionId: "sess-1",
        metadata: { foo: "bar", count: 3 },
      }),
    );
    expect(result.success).toBe(true);
  });

  it("rejects an invalid kind", () => {
    const result = ClientEventSchema.safeParse(baseEvent({ kind: "noise" }));
    expect(result.success).toBe(false);
  });

  it("rejects an invalid level", () => {
    const result = ClientEventSchema.safeParse(baseEvent({ level: "fatal" }));
    expect(result.success).toBe(false);
  });

  it("rejects an empty name", () => {
    const result = ClientEventSchema.safeParse(baseEvent({ name: "" }));
    expect(result.success).toBe(false);
  });

  it("rejects a name longer than 120 chars", () => {
    const result = ClientEventSchema.safeParse({
      ...baseEvent(),
      name: "a".repeat(121),
    });
    expect(result.success).toBe(false);
  });

  it("rejects a name with spaces / free-form prose", () => {
    const result = ClientEventSchema.safeParse(
      baseEvent({ name: "刷新失败 提示" }),
    );
    expect(result.success).toBe(false);
  });

  it("rejects an invalid occurredAt datetime", () => {
    const result = ClientEventSchema.safeParse(
      baseEvent({ occurredAt: "not-a-date" }),
    );
    expect(result.success).toBe(false);
  });

  // #874 PR-W write representability: year 0000 is not representable as a
  // PostgreSQL timestamptz (22008), so it must be rejected at the schema
  // boundary — the accepted client-claim domain is years 0001–9999.
  it("rejects a year-0000 occurredAt (write-representability boundary)", () => {
    const result = ClientEventSchema.safeParse(
      baseEvent({ occurredAt: "0000-01-01T00:00:00.000Z" }),
    );
    expect(result.success).toBe(false);
  });

  it("keeps the 0001–9999 occurredAt support range", () => {
    expect(
      ClientEventSchema.safeParse(
        baseEvent({ occurredAt: "0001-01-01T00:00:00.000Z" }),
      ).success,
    ).toBe(true);
    expect(
      ClientEventSchema.safeParse(
        baseEvent({ occurredAt: "9999-12-31T23:59:59.000Z" }),
      ).success,
    ).toBe(true);
  });

  it("rejects a year-0000 batch event with the events.<index>.occurredAt path", () => {
    const result = ClientEventBatchSchema.safeParse({
      events: [baseEvent(), baseEvent({ occurredAt: "0000-06-15T12:00:00Z" })],
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      const paths = result.error.issues.map((issue) =>
        issue.path.map(String).join("."),
      );
      expect(paths).toContain("events.1.occurredAt");
    }
  });

  it("rejects metadata nested deeper than the limit", () => {
    // Build an obviously-over-limit chain (8 levels of nesting).
    let nested: unknown = { leaf: true };
    for (let i = 0; i < 8; i++) {
      nested = { nested };
    }
    const result = ClientEventSchema.safeParse(baseEvent({ metadata: nested }));
    expect(result.success).toBe(false);
  });

  it("accepts shallow metadata well within the limit", () => {
    // 3 levels of nesting — comfortably below the depth cap.
    const nested = { a: { b: { c: 1 } } };
    const result = ClientEventSchema.safeParse(baseEvent({ metadata: nested }));
    expect(result.success).toBe(true);
  });

  it("rejects metadata whose serialized size exceeds the limit", () => {
    const big = "x".repeat(CLIENT_EVENT_METADATA_MAX_BYTES + 100);
    const result = ClientEventSchema.safeParse(
      baseEvent({ metadata: { blob: big } }),
    );
    expect(result.success).toBe(false);
  });

  it("measures payload in UTF-8 BYTES, not characters (multi-byte safety)", () => {
    // Each "🚀" is 1 UTF-16 code unit (char) but 4 UTF-8 bytes. A payload that
    // is under the limit by char count but over it by byte count must be rejected.
    // Craft a serialized JSON whose char length is < MAX but byte length > MAX.
    const chars = Math.floor(CLIENT_EVENT_METADATA_MAX_BYTES / 2); // half by char count
    const emojiBlob = "🚀".repeat(chars); // ~2x MAX in bytes
    // Sanity: by characters this is at/under the limit...
    expect(emojiBlob.length).toBeLessThanOrEqual(
      CLIENT_EVENT_METADATA_MAX_BYTES,
    );
    // ...but by bytes it overflows.
    expect(utf8ByteLength(emojiBlob)).toBeGreaterThan(
      CLIENT_EVENT_METADATA_MAX_BYTES,
    );
    const result = ClientEventSchema.safeParse(
      baseEvent({ metadata: { blob: emojiBlob } }),
    );
    expect(result.success).toBe(false);
  });

  it("accepts an event with empty-string name boundaries already covered; name regex is case-insensitive", () => {
    // Documents the deliberate /i behavior (H1): mixed-case names are accepted.
    const result = ClientEventSchema.safeParse(
      baseEvent({ name: "SystemDiagnostics.Refreshed" }),
    );
    expect(result.success).toBe(true);
  });
});

describe("ClientEventSchema — eventId idempotency key (#863)", () => {
  it("accepts a well-formed eventId", () => {
    const event = ClientEventSchema.parse({
      kind: "log",
      level: "info",
      name: "system_diagnostics.refreshed",
      occurredAt: "2026-06-25T00:00:00.000Z",
      eventId: "evt-0123456789abcdef",
    });
    expect(event.eventId).toBe("evt-0123456789abcdef");
  });

  it("rejects eventIds that are too short, too long, or not opaque [A-Za-z0-9_-]", () => {
    const base = {
      kind: "log",
      level: "info",
      name: "system_diagnostics.refreshed",
      occurredAt: "2026-06-25T00:00:00.000Z",
    };
    expect(
      ClientEventSchema.safeParse({ ...base, eventId: "short" }).success,
    ).toBe(false);
    expect(
      ClientEventSchema.safeParse({ ...base, eventId: "x".repeat(65) }).success,
    ).toBe(false);
    // Free-form prose / spaces are not opaque keys.
    expect(
      ClientEventSchema.safeParse({ ...base, eventId: "has spaces in it!!" })
        .success,
    ).toBe(false);
  });

  it("keeps the field optional — legacy clients without eventId stay valid", () => {
    const base = {
      kind: "log",
      level: "info",
      name: "system_diagnostics.refreshed",
      occurredAt: "2026-06-25T00:00:00.000Z",
    };
    const event = ClientEventSchema.parse(base);
    expect(event.eventId).toBeUndefined();
  });
});

describe("ClientEventBatchSchema", () => {
  it("accepts a valid batch within the size limit", () => {
    const events = Array.from({ length: 5 }, () => baseEvent());
    const result = ClientEventBatchSchema.safeParse({ events });
    expect(result.success).toBe(true);
  });

  it("accepts an empty batch", () => {
    const result = ClientEventBatchSchema.safeParse({ events: [] });
    expect(result.success).toBe(true);
  });

  it("rejects a batch exceeding the max size", () => {
    const events = Array.from({ length: CLIENT_EVENT_BATCH_MAX_SIZE + 1 }, () =>
      baseEvent(),
    );
    const result = ClientEventBatchSchema.safeParse({ events });
    expect(result.success).toBe(false);
  });

  it("rejects a batch containing one invalid event", () => {
    const result = ClientEventBatchSchema.safeParse({
      events: [baseEvent(), baseEvent({ level: "bogus" })],
    });
    expect(result.success).toBe(false);
  });
});
