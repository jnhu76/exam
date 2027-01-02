import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import type {
  EmailMessage,
  EmailOutboxStatus,
  EmailSendResult,
  EmailSender,
  RequestContext,
} from "@exam/domain";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { getIsolatedTestDb } from "@exam/db/testDb";
import { createOrganizationRepo } from "@exam/db/repository/organizationRepo";
import { emailOutbox, workerHeartbeats } from "@exam/db/schema/pg";
import type { Database } from "@exam/db/types";
import { resetRuntimeConfigForTest } from "../config/runtimeConfig.js";
import { hasAbandonedLoopWork } from "../lib/loopShutdown.js";
import type { NowProvider } from "./now.js";
import emailOutboxLoopPlugin, {
  EMAIL_DELIVERY_WORKER_NAME,
} from "./emailOutboxLoop.js";

const permissions: RequestContext["permissions"] = [];

function createContext(organizationId: string): RequestContext {
  return {
    actorId: randomUUID(),
    organizationId,
    role: "Admin",
    permissions,
    sessionId: randomUUID(),
  };
}

/** Inserts an outbox row with arbitrary pre-state for loop tests. */
async function seedRow(
  db: Database,
  orgId: string,
  overrides: Partial<{
    attemptCount: number;
    maxAttempts: number;
    status: EmailOutboxStatus;
    recipientEmail: string;
  }> = {},
) {
  const ts = new Date();
  const [row] = await db
    .insert(emailOutbox)
    .values({
      id: randomUUID(),
      organizationId: orgId,
      type: "grade_notification",
      recipientEmail: overrides.recipientEmail ?? "to@example.com",
      subject: "s",
      bodyText: "t",
      bodyHtml: null,
      status: overrides.status ?? "pending",
      attemptCount: overrides.attemptCount ?? 0,
      maxAttempts: overrides.maxAttempts ?? 3,
      lastError: null,
      nextAttemptAt: null,
      lockedAt: null,
      lockedBy: null,
      providerMessageId: null,
      dedupeKey: null,
      sentAt: null,
      createdAt: ts,
      updatedAt: ts,
    })
    .returning();
  return row!;
}

async function getRow(db: Database, id: string) {
  const [row] = await db
    .select()
    .from(emailOutbox)
    .where(eq(emailOutbox.id, id));
  return row!;
}

async function getHeartbeats(db: Database) {
  return db
    .select()
    .from(workerHeartbeats)
    .where(eq(workerHeartbeats.workerName, EMAIL_DELIVERY_WORKER_NAME));
}

/**
 * Deterministic poll driver for the loop's fake-timer schedule: advances the
 * controlled timer queue (which owns poll sleeps and shutdown budgets) and
 * yields to the real event loop so genuine PostgreSQL I/O can settle. The
 * real-time ceiling only bounds a stuck driver; it never decides correctness.
 */
async function advanceLoopUntil(
  predicate: () => Promise<boolean>,
  opts: { maxRealMs?: number; stepMs?: number; label?: string } = {},
): Promise<void> {
  const maxRealMs = opts.maxRealMs ?? 10_000;
  const stepMs = opts.stepMs ?? 25;
  const deadline = performance.now() + maxRealMs;
  while (true) {
    if (await predicate()) return;
    if (performance.now() > deadline) {
      throw new Error(
        `loop condition not met within bounded driver budget: ${opts.label ?? "condition"}`,
      );
    }
    await vi.advanceTimersByTimeAsync(stepMs);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/** Lets a clean close settle its in-flight interruptible sleep timer. */
async function closeCleanLoopApp(
  app: Awaited<ReturnType<typeof buildLoopApp>>,
  pollIntervalMs = 25,
): Promise<void> {
  const closePromise = app.close();
  await vi.advanceTimersByTimeAsync(pollIntervalMs * 2);
  await closePromise;
}

function stubSender(
  impl: (message: EmailMessage) => Promise<EmailSendResult>,
): EmailSender {
  return { send: impl };
}

/** Builds a Fastify instance with the loop plugin against an isolated test DB. */
async function buildLoopApp(
  db: Database,
  sender: EmailSender,
  shutdownTimeoutMs = 1000,
) {
  process.env.EMAIL_WORKER_POLL_INTERVAL_MS = "25";
  process.env.EMAIL_WORKER_BATCH_SIZE = "10";
  process.env.EMAIL_WORKER_LOCK_TIMEOUT_MS = "30000";
  process.env.EMAIL_WORKER_SHUTDOWN_TIMEOUT_MS = String(shutdownTimeoutMs);
  resetRuntimeConfigForTest();

  const app = Fastify({ logger: false });
  app.decorate<Database>("db", db);
  app.decorate<NowProvider>("now", () => new Date());
  app.decorate<EmailSender>("emailSender", sender);
  await app.register(emailOutboxLoopPlugin);
  await app.ready();
  return app;
}

const LOOP_ENV_KEYS = [
  "EMAIL_WORKER_POLL_INTERVAL_MS",
  "EMAIL_WORKER_BATCH_SIZE",
  "EMAIL_WORKER_LOCK_TIMEOUT_MS",
  "EMAIL_WORKER_SHUTDOWN_TIMEOUT_MS",
];

describe("emailOutboxLoop plugin", () => {
  let db: Database;
  let cleanup: () => Promise<void>;
  let ctx: RequestContext;
  let savedEnv: Record<string, string | undefined>;

  beforeAll(async () => {
    savedEnv = Object.fromEntries(
      LOOP_ENV_KEYS.map((key) => [key, process.env[key]]),
    );
    const result = await getIsolatedTestDb("api-email-outbox-loop");
    db = result.db;
    cleanup = result.cleanup;
    const organizationRepo = createOrganizationRepo(db);
    const org = await organizationRepo.create(
      {
        actorId: "system",
        organizationId: "system",
        role: "Admin",
        permissions,
        sessionId: "s",
      },
      {
        name: "org",
        displayName: "Org",
        slug: `slug-${randomUUID().slice(0, 8)}`,
      },
    );
    ctx = createContext(org.id);
  }, 30_000);

  afterAll(async () => {
    for (const key of LOOP_ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key]!;
    }
    resetRuntimeConfigForTest();
    await cleanup();
  }, 30_000);

  it("delivers a pending row through the loop and writes a success heartbeat", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    try {
      const sentMessages: EmailMessage[] = [];
      const sender = stubSender(async (message) => {
        sentMessages.push(message);
        return { providerMessageId: `mid-${sentMessages.length}` };
      });
      const row = await seedRow(db, ctx.organizationId);
      const app = await buildLoopApp(db, sender);

      try {
        await advanceLoopUntil(
          async () => (await getRow(db, row.id)).status === "sent",
          { label: "row delivered" },
        );
        const heartbeats = await getHeartbeats(db);
        expect(heartbeats.length).toBe(1);
        expect(heartbeats[0]!.lastSuccessAt).not.toBeNull();
        expect(heartbeats[0]!.lastError).toBeNull();
      } finally {
        await closeCleanLoopApp(app);
      }
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("stops cleanly on close; rows enqueued afterwards stay pending", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    try {
      let senderCalls = 0;
      const sender = stubSender(async () => {
        senderCalls += 1;
        return { providerMessageId: "mid" };
      });
      const app = await buildLoopApp(db, sender);
      await advanceLoopUntil(async () => (await getHeartbeats(db)).length > 0, {
        label: "initial heartbeat",
      });
      await closeCleanLoopApp(app);
      const heartbeatBefore = (await getHeartbeats(db))[0]!;

      const row = await seedRow(db, ctx.organizationId);
      // Controlled time: advance five full poll intervals. Any surviving loop
      // timer would fire and deliver the row; none exists after close.
      await vi.advanceTimersByTimeAsync(25 * 5);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect((await getRow(db, row.id)).status).toBe("pending");
      expect(senderCalls).toBe(0);
      const heartbeatAfter = (await getHeartbeats(db))[0]!;
      expect(heartbeatAfter.lastPollAt?.toISOString()).toBe(
        heartbeatBefore.lastPollAt?.toISOString(),
      );
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("bounds shutdown: an in-flight send is abandoned past the shutdown timeout", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    try {
      const sender = stubSender(
        () => new Promise<EmailSendResult>(() => undefined),
      );
      const row = await seedRow(db, ctx.organizationId);
      const app = await buildLoopApp(db, sender, 150);
      await advanceLoopUntil(
        async () => (await getRow(db, row.id)).status === "processing",
        { label: "row claimed" },
      );

      let closed = false;
      const closePromise = app.close().then(() => {
        closed = true;
      });
      // The abandoned verdict is produced by the shutdown budget timer, not by
      // wall-clock waiting: at 149ms the close must still be pending.
      await vi.advanceTimersByTimeAsync(149);
      expect(closed).toBe(false);
      expect(hasAbandonedLoopWork(app)).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await closePromise;
      expect(closed).toBe(true);
      expect(hasAbandonedLoopWork(app)).toBe(true);
      expect((await getRow(db, row.id)).status).toBe("processing");
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("marks a row dead when the sender keeps failing and the loop keeps running", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    try {
      // attemptCount seeded at maxAttempts so the first failed send is terminal
      // (the claim increments attemptCount; >= maxAttempts marks dead immediately).
      const deadRow = await seedRow(db, ctx.organizationId, {
        attemptCount: 3,
        maxAttempts: 3,
        recipientEmail: "poisoned@example.com",
      });
      let sendCalls = 0;
      const sender = stubSender(async (message) => {
        sendCalls += 1;
        if (message.to === "poisoned@example.com") {
          throw new Error("smtp unavailable");
        }
        return { providerMessageId: `mid-${sendCalls}` };
      });
      const app = await buildLoopApp(db, sender);

      try {
        await advanceLoopUntil(
          async () => (await getRow(db, deadRow.id)).status === "dead",
          { label: "row marked dead" },
        );
        const dead = await getRow(db, deadRow.id);
        // #1012 closed field: the sender's free text never persists; only the
        // fixed safe classification does.
        expect(dead.lastError).toBe("email_error:internal_error");

        // The loop must survive the failure: a later row still gets delivered.
        const followupRow = await seedRow(db, ctx.organizationId);
        await advanceLoopUntil(
          async () => (await getRow(db, followupRow.id)).status === "sent",
          { label: "follow-up row sent" },
        );
        expect(sendCalls).toBeGreaterThanOrEqual(2);
      } finally {
        await closeCleanLoopApp(app);
      }
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  }, 20000);
});
