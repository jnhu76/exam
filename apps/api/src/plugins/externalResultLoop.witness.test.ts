import { generateKeyPairSync, randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import http from "node:http";
import os from "node:os";
import Fastify, { type FastifyInstance } from "fastify";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import { getIsolatedTestDb } from "@exam/db/testDb";
import { createOrganizationRepo } from "@exam/db/repository/organizationRepo";
import { schema, workerHeartbeats } from "@exam/db/schema/pg";
import type { Database } from "@exam/db/types";
import { resetRuntimeConfigForTest } from "../config/runtimeConfig.js";
import { resetResolvedProductConfigurationForTest } from "../product/compositionRoot.js";
import { buildExternalResultProjection } from "../lib/externalResult/externalResultProjection.js";
import type { NowProvider } from "./now.js";
import type { ExternalResultProjection } from "@exam/contracts";

/**
 * #645 C5.7 RED witnesses for the external-result delivery loop — the
 * ③ layer: lifecycle catch sites reaching the REAL Pino transport, plus the
 * worker_heartbeats write they perform, and the D12 red line that an upstream
 * response body never reaches the log stream or any persisted error field.
 *
 * Unlike externalResultLoop.test.ts (logger:false, business-only), this file
 * boots the plugin with a REAL Fastify/Pino logger writing to a capturing
 * stream and asserts the actual serialized JSON bytes. Database assertions
 * read back rows written by the loop into an isolated real PostgreSQL schema.
 * Markers are synthetic (no real credentials, subjects, or upstreams).
 *
 * RED: apps/api/src/plugins/externalResultLoop.ts does not exist yet — every
 * case fails at the per-test dynamic import, the contract-fetch point (the
 * same red shape the committed repo-test precedent uses,
 * packages/db/src/repository/externalResultOutboxRepo.test.ts:14).
 */

const M_UPSTREAM_BODY = "UPSTREAM-RESPONSE-BODY-RED645-do-not-store";
const M_SQL = "RED645-SELECT-graded-FROM-exam_attempts";
const M_BIND = "RED645-bind-$1::uuid";
const M_SECRET = "RED645-result-signing-private-key-bytes";

const MARKERS = [M_UPSTREAM_BODY, M_SQL, M_BIND, M_SECRET];

function leakedIn(text: string): string[] {
  return MARKERS.filter((m) => text.includes(m));
}

/** Captures every pino JSON line emitted by the app under test. */
class LogCapture extends Writable {
  readonly lines: string[] = [];
  override _write(
    chunk: Buffer,
    _enc: BufferEncoding,
    done: (err?: Error | null) => void,
  ) {
    this.lines.push(chunk.toString("utf8"));
    done();
  }
  parsed(): Array<Record<string, unknown>> {
    return this.lines
      .filter((l) => l.startsWith("{"))
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  }
}

/** No marker byte may appear anywhere in the captured serialized stream. */
function assertNoMarkersInStream(logs: LogCapture) {
  const leaked = leakedIn(logs.lines.join("\n"));
  expect(
    leaked,
    `markers reached the Pino stream: ${leaked.join(", ")}`,
  ).toEqual([]);
}

/** Latest error heartbeat the loop wrote (snapshot value). */
async function findErrorHeartbeat(
  db: Database,
  workerName: string,
): Promise<string | null> {
  const rows = await db
    .select()
    .from(workerHeartbeats)
    .where(eq(workerHeartbeats.workerName, workerName));
  let latest: string | null = null;
  let latestPoll = 0;
  for (const row of rows) {
    if (row.lastError !== null && row.lastPollAt.getTime() >= latestPoll) {
      latest = row.lastError;
      latestPoll = row.lastPollAt.getTime();
    }
  }
  return latest;
}

/**
 * DB-boundary fault injection: wraps the real drizzle handle so ONE method
 * (select / update / insert) rejects with the marker error while everything
 * else passes through to real PostgreSQL. This reaches the loop's lifecycle
 * catch sites through their real code paths:
 *  - `update` fails recoverAbandoned  -> poll catch
 *  - `select` fails org resolution    -> supervisor catch
 *  - `insert` fails the heartbeat write -> writeHeartbeat catch
 */
function failingDbProxy(
  db: Database,
  method: "select" | "update" | "insert",
  markerError: Error,
): Database {
  return new Proxy(db, {
    get(target, prop) {
      if (prop === method) {
        return () => {
          throw markerError;
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

interface WitnessRequest {
  method: string | undefined;
  url: string | undefined;
  body: string;
}

type WitnessMode = { kind: "respond"; status: number; body?: string };

class WebhookWitness {
  readonly requests: WitnessRequest[] = [];
  private readonly modes: WitnessMode[] = [];
  private readonly server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      this.requests.push({
        method: req.method,
        url: req.url,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      const mode = this.modes.shift() ?? {
        kind: "respond" as const,
        status: 200,
      };
      res.writeHead(mode.status, { "content-type": "text/plain" });
      res.end(mode.body ?? "");
    });
  });

  /** Queues the response script (REPLACING any leftover entries earlier
   * cases left unconsumed); each entry serves ONE request. */
  script(...modes: WitnessMode[]): void {
    this.modes.splice(0, this.modes.length, ...modes);
  }

  countWhere(predicate: (req: WitnessRequest) => boolean): number {
    return this.requests.filter(predicate).length;
  }

  async listen(): Promise<number> {
    await new Promise<void>((resolve) => {
      this.server.listen(0, "0.0.0.0", resolve);
    });
    return (this.server.address() as AddressInfo).port;
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    this.server.closeAllConnections();
  }
}

function resolveWitnessHost(): string {
  for (const interfaces of Object.values(os.networkInterfaces())) {
    for (const entry of interfaces ?? []) {
      if (entry.family === "IPv4" && !entry.internal) return entry.address;
    }
  }
  throw new Error(
    "no non-loopback IPv4 interface available for the webhook witness",
  );
}

async function waitFor(
  predicate: () => Promise<boolean>,
  timeoutMs = 15_000,
  stepMs = 25,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  throw new Error("loop condition not met within timeout");
}

async function waitForMatch<T>(
  probe: () => T | null,
  what: string,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const match = probe();
    if (match !== null) return match;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`witness condition not met within timeout: ${what}`);
}

const ISS = "https://loop-witness.exam.internal/federation";
const KID = "loop-witness-result-key";

const SIGNING_KEY_PAIR = generateKeyPairSync("rsa", { modulusLength: 2048 });
const SIGNING_PRIVATE_PEM = SIGNING_KEY_PAIR.privateKey.export({
  type: "pkcs8",
  format: "pem",
}) as string;

type ExternalResultLoopModule = {
  default: (fastify: FastifyInstance) => Promise<void>;
  EXTERNAL_RESULT_DELIVERY_WORKER_NAME: string;
};

async function loopModule(): Promise<ExternalResultLoopModule> {
  return (await import("./externalResultLoop.js")) as never;
}

/** The loop's worker identity, fetched at the contract point per test. */
async function theWorkerName(): Promise<string> {
  return (await loopModule()).EXTERNAL_RESULT_DELIVERY_WORKER_NAME;
}

describe("externalResultLoop plugin — RED witnesses (real Pino bytes)", () => {
  let db: Database;
  let cleanup: () => Promise<void>;
  let orgId: string;
  let courseId: string;
  let examId: string;
  let witness: WebhookWitness;
  let witnessPort: number;
  let witnessHost: string;
  const loopEnvKeys = [
    "EXTERNAL_RESULT_SCAN_INTERVAL_MS",
    "EXTERNAL_RESULT_BATCH_SIZE",
    "EXTERNAL_RESULT_LOCK_TIMEOUT_MS",
    "EXTERNAL_RESULT_SHUTDOWN_TIMEOUT_MS",
    "EXTERNAL_RESULT_SEND_TIMEOUT_MS",
    "EXTERNAL_RESULT_RETRY_BASE_SECONDS",
    "EXTERNAL_RESULT_MAX_PROCESSING_PER_ISSUER",
    "EXTERNAL_RESULT_WEBHOOK_ALLOWED_CIDRS",
    "EXTERNAL_RESULT_SIGNING_PRIVATE_KEY",
    "EXTERNAL_RESULT_SIGNING_ALGORITHM",
    "EXTERNAL_RESULT_SIGNING_KID",
    "FEDERATION_AUDIENCE",
    "PRODUCT_CAPABILITIES_APPEND",
  ];
  let savedEnv: Record<string, string | undefined>;

  beforeAll(async () => {
    savedEnv = Object.fromEntries(
      loopEnvKeys.map((key) => [key, process.env[key]]),
    );
    witness = new WebhookWitness();
    witnessPort = await witness.listen();
    witnessHost = resolveWitnessHost();

    const result = await getIsolatedTestDb("api-external-result-loop-witness");
    db = result.db;
    cleanup = result.cleanup;
    const organizationRepo = createOrganizationRepo(db);
    const org = await organizationRepo.create(
      {
        actorId: "system",
        organizationId: "system",
        role: "Admin",
        permissions: [],
        sessionId: "s",
      },
      {
        name: "org",
        displayName: "Org",
        slug: `slug-${randomUUID().slice(0, 8)}`,
      },
    );
    orgId = org.id;
    courseId = randomUUID();
    await db.insert(schema.courses).values({
      id: courseId,
      organizationId: orgId,
      name: "External Result Loop Witness Course",
      code: `ERW-${courseId.slice(0, 4)}`,
      description: "",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    examId = randomUUID();
    const now = new Date();
    await db.insert(schema.exams).values({
      id: examId,
      organizationId: orgId,
      title: "External Result Loop Witness Exam",
      description: "",
      courseId,
      status: "published",
      timingMode: "timed_window",
      durationMinutes: 60,
      openAt: new Date(now.getTime() - 60_000),
      closeAt: new Date(now.getTime() + 24 * 60 * 60_000),
      passingScore: 0,
      totalScore: 100,
      questionSelectionMode: "manual",
      questionIds: [],
      questionSnapshot: [],
      controlFlags: {
        shuffleQuestions: false,
        shuffleOptions: false,
        detectTabSwitch: false,
        disableCopyPaste: false,
        requireQueue: false,
        requireRosterAdmission: false,
        requireSingleActiveDevice: false,
        batchSize: 10,
        batchInterval: 3,
        restrictIp: false,
        requireLockdown: false,
        showResultImmediately: true,
      },
      retakePolicy: "unlimited",
      scoreStrategy: "highest",
      maxAttempts: 1,
      latestStartOffsetMinutes: null,
      minSubmitAfterStartMinutes: null,
      resultPublicationMode: "immediate",
      resultsPublishedAt: null,
      interruptionTimePolicy: "strict",
      interruptionGracePerIncidentSeconds: null,
      interruptionGracePerAttemptSeconds: null,
      syncStartedAt: null,
      createdAt: now,
      updatedAt: now,
    } as never);
  }, 60_000);

  afterAll(async () => {
    for (const key of loopEnvKeys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key]!;
    }
    resetRuntimeConfigForTest();
    resetResolvedProductConfigurationForTest();
    if (witness) await witness.close();
    if (cleanup) await cleanup();
  }, 60_000);

  function setLoopEnv(): void {
    process.env.EXTERNAL_RESULT_SCAN_INTERVAL_MS = "50";
    process.env.EXTERNAL_RESULT_BATCH_SIZE = "10";
    process.env.EXTERNAL_RESULT_LOCK_TIMEOUT_MS = "30000";
    process.env.EXTERNAL_RESULT_SHUTDOWN_TIMEOUT_MS = "1000";
    process.env.EXTERNAL_RESULT_SEND_TIMEOUT_MS = "2000";
    process.env.EXTERNAL_RESULT_RETRY_BASE_SECONDS = "3600";
    process.env.EXTERNAL_RESULT_MAX_PROCESSING_PER_ISSUER = "4";
    process.env.EXTERNAL_RESULT_WEBHOOK_ALLOWED_CIDRS = `${witnessHost}/32`;
    process.env.EXTERNAL_RESULT_SIGNING_PRIVATE_KEY = SIGNING_PRIVATE_PEM;
    process.env.EXTERNAL_RESULT_SIGNING_ALGORITHM = "RS256";
    process.env.EXTERNAL_RESULT_SIGNING_KID = KID;
    process.env.FEDERATION_AUDIENCE = ISS;
    process.env.PRODUCT_CAPABILITIES_APPEND =
      "admission.federated,integration.external_result";
    resetRuntimeConfigForTest();
    resetResolvedProductConfigurationForTest();
  }

  /** Boots the plugin against real PostgreSQL with a REAL Pino logger. */
  async function buildLoopApp(
    logs: LogCapture,
    database: Database = db,
  ): Promise<FastifyInstance> {
    setLoopEnv();
    const app = Fastify({ logger: { level: "info", stream: logs } });
    app.decorate<Database>("db", database);
    app.decorate<NowProvider>("now", () => new Date());
    app.get("/api/probe", async () => ({ ok: true }));
    const mod = await loopModule();
    await app.register(mod.default);
    await app.ready();
    return app;
  }

  /** Seeds one enabled issuer + active binding pair + one pending row. */
  async function seedDeadRowCandidate(): Promise<{
    rowId: string;
    webhookPath: string;
  }> {
    const now = new Date();
    const issuerId = randomUUID();
    const issuerKey = `upstream-${randomUUID().slice(0, 12)}`;
    const subject = `subject-${randomUUID().slice(0, 10)}`;
    const examKey = `exam-key-${randomUUID().slice(0, 8)}`;
    const webhookPath = `/webhooks/${randomUUID()}`;
    await db.insert(schema.externalIssuers).values({
      id: issuerId,
      organizationId: orgId,
      issuerKey,
      displayName: `Upstream ${issuerId.slice(-4)}`,
      algorithm: "RS256",
      publicKey: `public-key-${issuerId}`,
      keyFingerprint: `fingerprint-${issuerId}`,
      status: "enabled",
      allowJit: false,
      webhookEndpointUrl: `http://${witnessHost}:${witnessPort}${webhookPath}`,
      createdAt: now,
      updatedAt: now,
    });
    const profileId = randomUUID();
    await db.insert(schema.candidateProfiles).values({
      id: profileId,
      organizationId: orgId,
      userId: null,
      fields: {},
      source: "federated",
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(schema.externalIdentityBindings).values({
      id: randomUUID(),
      organizationId: orgId,
      issuerId,
      externalSubject: subject,
      candidateProfileId: profileId,
      status: "active",
      origin: "staff",
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(schema.externalExamBindings).values({
      id: randomUUID(),
      organizationId: orgId,
      issuerId,
      externalExamKey: examKey,
      examId,
      allowJitEnrollment: false,
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    const payload: ExternalResultProjection = buildExternalResultProjection({
      issuer: { issuerKey },
      examBinding: { externalExamKey: examKey },
      identityBinding: { externalSubject: subject },
      attempt: { attemptNo: 1, score: 87.5, passed: true, gradedAt: now },
    });
    const rowId = randomUUID();
    // attemptCount seeded AT maxAttempts so the first failed send is terminal.
    await db.insert(schema.externalResultOutbox).values({
      id: rowId,
      organizationId: orgId,
      issuerId,
      payload,
      externalSubject: subject,
      externalExamKey: examKey,
      attemptNo: 1,
      resultVersion: 1,
      status: "pending",
      attemptCount: 1,
      maxAttempts: 1,
      createdAt: now,
      updatedAt: now,
    } as never);
    return { rowId, webhookPath };
  }

  it(
    "witness: an upstream error body reaches neither the Pino stream nor the persisted delivery evidence",
    { timeout: 30_000 },
    async () => {
      const workerName = await theWorkerName();
      const logs = new LogCapture();
      const seeded = await seedDeadRowCandidate();
      witness.script({
        kind: "respond",
        status: 500,
        body: `oops: ${M_UPSTREAM_BODY}`,
      });
      const app = await buildLoopApp(logs);
      try {
        await waitFor(async () => {
          const [row] = await db
            .select()
            .from(schema.externalResultOutbox)
            .where(eq(schema.externalResultOutbox.id, seeded.rowId));
          return row!.status === "dead";
        });
        expect(
          witness.countWhere((req) => req.url === seeded.webhookPath),
        ).toBe(1);

        // The persisted evidence read back from PostgreSQL.
        const [row] = await db
          .select()
          .from(schema.externalResultOutbox)
          .where(eq(schema.externalResultOutbox.id, seeded.rowId));
        const persistedLeak = leakedIn(row!.lastError ?? "");
        expect(
          persistedLeak,
          `markers persisted into external_result_outbox.last_error: ${persistedLeak.join(", ")}\nlastError: ${row!.lastError}`,
        ).toEqual([]);

        // The whole serialized Pino stream — no marker byte may appear.
        assertNoMarkersInStream(logs);

        // The loop logs structured lines carrying the worker identity.
        const workerLines = logs
          .parsed()
          .filter((line) => line.worker === workerName);
        expect(workerLines.length).toBeGreaterThan(0);
      } finally {
        await app.close();
      }
    },
  );

  it(
    "witness: a marker DB failure inside the poll reaches the poll catch — safe bytes through real Pino, error heartbeat written, loop alive",
    { timeout: 30_000 },
    async () => {
      const workerName = await theWorkerName();
      const logs = new LogCapture();
      const marker = new Error(
        `recover failed: sql=${M_SQL} bind=${M_BIND} secret=${M_SECRET}`,
      );
      const app = await buildLoopApp(
        logs,
        failingDbProxy(db, "update", marker),
      );
      try {
        // The poll catch emits an error-level line and feeds the SAME safe
        // representation into the error heartbeat.
        await waitForMatch(
          () => logs.parsed().find((line) => line.level === 50) ?? null,
          "poll-catch error line",
        );
        const heartbeatError = await waitForMatch(
          () => findErrorHeartbeat(db, workerName),
          "error heartbeat written by the poll catch",
        );
        expect(
          leakedIn(heartbeatError ?? ""),
          "marker error reached the heartbeat",
        ).toEqual([]);
        assertNoMarkersInStream(logs);

        // Failure containment: the API process stays served and closes cleanly.
        const probe = await app.inject({ method: "GET", url: "/api/probe" });
        expect(probe.statusCode).toBe(200);
      } finally {
        await app.close();
      }
    },
  );

  it(
    "witness: a marker DB failure while resolving the organization reaches the supervisor catch — the loop degrades, does not exit",
    { timeout: 30_000 },
    async () => {
      const workerName = await theWorkerName();
      const logs = new LogCapture();
      const marker = new Error(
        `org resolve failed: sql=${M_SQL} bind=${M_BIND} secret=${M_SECRET}`,
      );
      const app = await buildLoopApp(
        logs,
        failingDbProxy(db, "select", marker),
      );
      try {
        await waitForMatch(
          () => logs.parsed().find((line) => line.level === 50) ?? null,
          "supervisor-catch error line",
        );
        const heartbeatError = await waitForMatch(
          () => findErrorHeartbeat(db, workerName),
          "error heartbeat written by the supervisor catch",
        );
        expect(leakedIn(heartbeatError ?? "")).toEqual([]);
        assertNoMarkersInStream(logs);

        const probe = await app.inject({ method: "GET", url: "/api/probe" });
        expect(probe.statusCode).toBe(200);
      } finally {
        await app.close();
      }
    },
  );

  it(
    "witness: a marker heartbeat-write failure is non-fatal — warn line only, delivery unaffected",
    { timeout: 30_000 },
    async () => {
      const logs = new LogCapture();
      const marker = new Error(
        `heartbeat insert failed: sql=${M_SQL} bind=${M_BIND} secret=${M_SECRET}`,
      );
      const seeded = await seedDeadRowCandidate();
      witness.script({ kind: "respond", status: 200 });
      const app = await buildLoopApp(
        logs,
        failingDbProxy(db, "insert", marker),
      );
      try {
        await waitFor(async () => {
          const [row] = await db
            .select()
            .from(schema.externalResultOutbox)
            .where(eq(schema.externalResultOutbox.id, seeded.rowId));
          return row!.status === "sent";
        });
        // The heartbeat failure surfaced as a warn (non-fatal), never as an
        // error-level line.
        await waitForMatch(
          () => logs.parsed().find((line) => line.level === 40) ?? null,
          "heartbeat-failure warn line",
        );
        expect(logs.parsed().filter((line) => line.level === 50)).toEqual([]);
        assertNoMarkersInStream(logs);
      } finally {
        await app.close();
      }
    },
  );
});
