import { z } from "zod";
import { utf8ByteLength } from "@exam/domain";

/**
 * Client event categories. `log` is the general frontend logger category,
 * `exam_telemetry` the candidate runtime telemetry channel, and `proctor` the
 * server-revalidated proctor monitoring rows. The union is the wire
 * vocabulary: an unknown kind is rejected by this closed enum.
 */
export const ClientEventKindEnum = z.enum(["log", "exam_telemetry", "proctor"]);
/** Type for a client event kind. */
export type ClientEventKind = z.infer<typeof ClientEventKindEnum>;

/** Severity levels for client events, matching common logger conventions. */
export const ClientEventLevelEnum = z.enum(["debug", "info", "warn", "error"]);
/** Type for a client event level. */
export type ClientEventLevel = z.infer<typeof ClientEventLevelEnum>;

/**
 * Maximum serialized JSON **byte** length of a single event's `metadata` blob.
 * Measured in UTF-8 bytes (not UTF-16 code units) so multi-byte payloads
 * (CJK, emoji) cannot inflate to several times the limit by character count.
 * 32 KiB is generous for structured telemetry while bounding per-row storage.
 */
export const CLIENT_EVENT_METADATA_MAX_BYTES = 32 * 1024;

/**
 * Maximum nesting depth tolerated when walking `metadata`. Anything deeper
 * is rejected to keep the persisted JSON flat and queryable.
 */
export const CLIENT_EVENT_METADATA_MAX_DEPTH = 5;

/**
 * Maximum number of events accepted in a single batch POST. Bounded so a
 * single request cannot flood the table; the buffer flushes well below this.
 */
export const CLIENT_EVENT_BATCH_MAX_SIZE = 50;

/**
 * Walks a plain JS value and returns its maximum nesting depth. Objects and
 * arrays increment depth; primitives are depth 0. Used to enforce the
 * metadata depth limit without relying on `JSON.stringify` quotas.
 */
function measureDepth(value: unknown): number {
  if (value === null || typeof value !== "object") return 0;
  let max = 0;
  const stack: Array<{ value: unknown; depth: number }> = [{ value, depth: 1 }];
  let visited = 0;
  while (stack.length > 0) {
    if (visited++ > 5_000) return Number.POSITIVE_INFINITY;
    const { value: cur, depth } = stack.pop()!;
    if (depth > max) max = depth;
    if (cur !== null && typeof cur === "object") {
      for (const child of Object.values(cur as Record<string, unknown>)) {
        stack.push({ value: child, depth: depth + 1 });
      }
    }
  }
  return max;
}

/**
 * Schema for a single client event reported from the browser. The server
 * derives `organizationId`, `userId`, `receivedAt`, and `userAgent` itself
 * — they are intentionally absent here so a client cannot forge them.
 *
 * `metadata` is bounded by both nesting depth and serialized size to
 * prevent abuse; the web logger also redacts sensitive keys before send.
 */
export const ClientEventSchema = z
  .object({
    kind: ClientEventKindEnum,
    level: ClientEventLevelEnum,
    name: z
      .string()
      .min(1)
      .max(120)
      // Stable, machine-friendly identifiers: letters, digits, and . _ -.
      // The /i flag makes the check case-insensitive, so BOTH lower-case
      // ("system_diagnostics.refreshed") and PascalCase names are accepted;
      // free-form prose / whitespace is still rejected.
      .regex(/^[a-z0-9][a-z0-9._-]{0,119}$/i),
    occurredAt: z.string().datetime(),
    route: z.string().min(1).max(500).optional(),
    attemptId: z.string().min(1).max(200).optional(),
    examId: z.string().min(1).max(200).optional(),
    questionId: z.string().min(1).max(200).optional(),
    clientSessionId: z.string().min(1).max(200).optional(),
    // #863 idempotency key: client-generated, stable across resends (ACK
    // lost / split-batch retry / tab reload), opaque to the server. Optional
    // by design — legacy clients omit it and keep append-only ingestion.
    // Dedup identity is (organization, authenticated user, eventId); an
    // eventId alone proves nothing and is NEVER a trusted business identity.
    eventId: z
      .string()
      .min(8)
      .max(64)
      .regex(/^[A-Za-z0-9_-]+$/)
      .optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .superRefine((event, ctx) => {
    // INVARIANT (#874): the accepted client-claim domain for occurredAt is
    // years 0001–9999. Year 0000 is not representable as a PostgreSQL
    // timestamptz (22008 date/time field value out of range), so accepting it
    // here let a single event fail the whole batch INSERT with 500 and block
    // its schema-valid peers. `datetime()` has already fixed the wire shape,
    // so the first four characters are exactly the year digits (no sign, no
    // other year encoding) — this check adds no second time authority and no
    // window policy; it is the write-representability boundary only.
    if (event.occurredAt.startsWith("0000-")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["occurredAt"],
        message:
          "occurredAt year 0000 is outside the supported 0001-9999 range",
      });
    }
    if (event.metadata !== undefined) {
      const depth = measureDepth(event.metadata);
      if (depth > CLIENT_EVENT_METADATA_MAX_DEPTH) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["metadata"],
          message: `metadata nesting depth exceeds ${CLIENT_EVENT_METADATA_MAX_DEPTH}`,
        });
        return;
      }
      let serialized: string;
      try {
        // Serialize once; the byte length is measured on this string.
        serialized = JSON.stringify(event.metadata);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["metadata"],
          message: "metadata is not JSON-serializable",
        });
        return;
      }
      const byteLength = utf8ByteLength(serialized);
      if (byteLength > CLIENT_EVENT_METADATA_MAX_BYTES) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["metadata"],
          message: `metadata exceeds ${CLIENT_EVENT_METADATA_MAX_BYTES} bytes (got ${byteLength})`,
        });
      }
    }
  });

/** Type for a single client event payload (as sent by the browser). */
export type ClientEvent = z.infer<typeof ClientEventSchema>;

/**
 * Schema for a batch client-event upload. The array is length-bounded so a
 * single POST cannot persist an unbounded number of rows.
 */
export const ClientEventBatchSchema = z.object({
  events: z.array(ClientEventSchema).max(CLIENT_EVENT_BATCH_MAX_SIZE),
});

/** Type for a client event batch upload request. */
export type ClientEventBatch = z.infer<typeof ClientEventBatchSchema>;

/**
 * Response schema for `POST /api/client-events`: the count of events the
 * server accepted and persisted.
 */
export const ClientEventBatchResponseSchema = z.object({
  accepted: z.number().int().min(0),
});

/** Type for the client-event batch response. */
export type ClientEventBatchResponse = z.infer<
  typeof ClientEventBatchResponseSchema
>;
