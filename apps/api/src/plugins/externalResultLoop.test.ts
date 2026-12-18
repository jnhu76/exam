import { generateKeyPairSync, randomUUID } from "node:crypto";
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
 * The external-result delivery loop end-to-end (ADR-031 D8.4, D12, D14;
 * Acceptance 10/17/26, #645 C5.7) — REAL PostgreSQL plus a local HTTP witness
 * upstream, the D14 "投递循环（本地 HTTP 见证服务）" layer.
 *
 * The loop plugin is the ADR-named paradigm of apps/api/src/plugins/
 * emailOutboxLoop.ts:24-39: per-round recoverAbandoned → convergence scan →
 * classifyAndDispose → claimDue (FOR UPDATE SKIP LOCKED, claim-time re-check,
 * claim-side per-issuer cap) → per-row send-precheck re-read → JWS assembly →
 * bounded outbound send → fenced finalize, with dead/cancel dispositions
 * audited atomically under the system:external-result-delivery synthetic
 * actor. Every failure degrades the delivery only — the API process and the
 * candidate request path stay served (proven here with a probe route on the
 * same app while an upstream send is parked).
 *
 * RED: apps/api/src/plugins/externalResultLoop.ts does not exist yet, so
 * every case fails at the per-test dynamic import — the contract-fetch point,
 * the same red shape the committed repo-test precedent uses
 * (packages/db/src/repository/externalResultOutboxRepo.test.ts:14). The
 * type-side import keeps every call type-checked against the same module.
 *
 * Rows are seeded directly into external_result_outbox (the C5.2 repo tests
 * own the SQL semantics; this file owns the LOOP wiring). The convergence
 * scan (C5.5) runs per round but finds no candidates — the fixtures carry
 * bindings and outbox rows without enrollments/attempts, so scan rounds are
 * no-ops and the seeded row lifecycle is fully attributable to the loop.
 */

const ISS = "https://loop-test.exam.internal/federation";
const KID = "loop-test-result-key";

/** The loop contract C5.7 pins. */
type ExternalResultLoopPlugin = (fastify: FastifyInstance) => Promise<void>;

async function loopPlugin(): Promise<{
  default: ExternalResultLoopPlugin;
  EXTERNAL_RESULT_DELIVERY_WORKER_NAME: string;
}> {
  return (await import("./externalResultLoop.js")) as never;
}

/** Decodes a compact JWS into header/payload without any library. */
function decodeJws(token: string): {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
} {
  const parts = token.split(".");
  expect(parts).toHaveLength(3);
  return {
    header: JSON.parse(
      Buffer.from(parts[0]!, "base64url").toString("utf8"),
    ) as Record<string, unknown>,
    payload: JSON.parse(
      Buffer.from(parts[1]!, "base64url").toString("utf8"),
    ) as Record<string, unknown>,
  };
}

const BODY_MARKER = "UPSTREAM-RESPONSE-BODY-RED645-do-not-store";

interface WitnessRequest {
  method: string | undefined;
  url: string | undefined;
  contentType: string | string[] | undefined;
  deliveryId: string | string[] | undefined;
  body: string;
}

type WitnessMode =
  | { kind: "respond"; status: number; body?: string }
  | { kind: "park" };

/**
 * Local HTTP witness upstream. Parked requests are only answered when the
 * test releases them — that parks the loop's in-flight send so a revocation
 * can land between the claim of one row and the send of the next.
 */
class WebhookWitness {
  readonly requests: WitnessRequest[] = [];
  private readonly modes: WitnessMode[] = [];
  private readonly parked: Array<(status: number) => void> = [];
  private readonly server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      this.requests.push({
        method: req.method,
        url: req.url,
        contentType: req.headers["content-type"],
        deliveryId: req.headers["x-exam-delivery-id"],
        body: Buffer.concat(chunks).toString("utf8"),
      });
      const mode = this.modes.shift() ?? { kind: "respond", status: 200 };
      if (mode.kind === "park") {
        this.parked.push((status: number) => {
          res.writeHead(status, { "content-type": "text/plain" });
          res.end();
        });
        return;
      }
      res.writeHead(mode.status, { "content-type": "text/plain" });
      res.end(mode.body ?? "");
    });
  });

  /** Queues the response script (REPLACING any leftover entries earlier
   * cases left unconsumed); each entry serves ONE request. */
  script(...modes: WitnessMode[]): void {
    this.modes.splice(0, this.modes.length, ...modes);
  }

  /** Answers every parked request, resolving the parked senders. */
  releaseParked(status = 200): void {
    for (const resolve of this.parked.splice(0)) resolve(status);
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

/** A non-loopback IPv4 interface address — the witness's reachable host. */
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

/** Throwaway deployment result-signing key for the loop's JWS assembly. */
const SIGNING_KEY_PAIR = generateKeyPairSync("rsa", { modulusLength: 2048 });
const SIGNING_PRIVATE_PEM = SIGNING_KEY_PAIR.privateKey.export({
  type: "pkcs8",
  format: "pem",
}) as string;

async function waitFor(
  predicate: () => Promise<boolean>,
  timeoutMs = 10_000,
  stepMs = 25,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  throw new Error("loop condition not met within timeout");
}

interface SeedOptions {
  subject?: string;
  maxAttempts?: number;
}

interface SeededDelivery {
  rowId: string;
  issuerId: string;
  issuerKey: string;
  subject: string;
  examKey: string;
  webhookPath: string;
  payload: ExternalResultProjection;
}

async function getRow(db: Database, rowId: string) {
  const [row] = await db
    .select()
    .from(schema.externalResultOutbox)
    .where(eq(schema.externalResultOutbox.id, rowId));
  return row!;
}

async function auditRows(db: Database, orgId: string, action: string) {
  return db
    .select()
    .from(schema.auditLogs)
    .where(
      and(
        eq(schema.auditLogs.organizationId, orgId),
        eq(schema.auditLogs.action, action),
      ),
    );
}

describe("externalResultLoop plugin (D8.4 delivery loop, #645)", () => {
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

    const result = await getIsolatedTestDb("api-external-result-loop");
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
      name: "External Result Loop Course",
      code: `ERL-${courseId.slice(0, 4)}`,
      description: "",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    examId = randomUUID();
    const now = new Date();
    await db.insert(schema.exams).values({
      id: examId,
      organizationId: orgId,
      title: "External Result Loop Exam",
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
    await witness.close();
    await cleanup();
  }, 60_000);

  /**
   * Builds a Fastify instance carrying ONLY the loop plugin (plus a probe
   * route standing in for the candidate request path). The caller reads
   * `resetRuntimeConfigForTest`-visible env — set per test by the options.
   */
  async function buildLoopApp(
    options: { ceiling?: boolean; sendTimeoutMs?: number } = {},
  ): Promise<FastifyInstance> {
    process.env.EXTERNAL_RESULT_SCAN_INTERVAL_MS = "25";
    process.env.EXTERNAL_RESULT_BATCH_SIZE = "10";
    process.env.EXTERNAL_RESULT_LOCK_TIMEOUT_MS = "30000";
    process.env.EXTERNAL_RESULT_SHUTDOWN_TIMEOUT_MS = "1000";
    process.env.EXTERNAL_RESULT_SEND_TIMEOUT_MS = String(
      options.sendTimeoutMs ?? 2000,
    );
    process.env.EXTERNAL_RESULT_RETRY_BASE_SECONDS = "1";
    process.env.EXTERNAL_RESULT_MAX_PROCESSING_PER_ISSUER = "4";
    process.env.EXTERNAL_RESULT_WEBHOOK_ALLOWED_CIDRS = `${witnessHost}/32`;
    process.env.FEDERATION_AUDIENCE = ISS;
    if (options.ceiling === false) {
      // The deployment ceiling omits integration.external_result — the loop
      // must not claim, sweep or dispose anything.
      delete process.env.EXTERNAL_RESULT_SIGNING_PRIVATE_KEY;
      delete process.env.EXTERNAL_RESULT_SIGNING_ALGORITHM;
      delete process.env.EXTERNAL_RESULT_SIGNING_KID;
      process.env.PRODUCT_CAPABILITIES_APPEND = "admission.federated";
    } else {
      process.env.EXTERNAL_RESULT_SIGNING_PRIVATE_KEY = SIGNING_PRIVATE_PEM;
      process.env.EXTERNAL_RESULT_SIGNING_ALGORITHM = "RS256";
      process.env.EXTERNAL_RESULT_SIGNING_KID = KID;
      process.env.PRODUCT_CAPABILITIES_APPEND =
        "admission.federated,integration.external_result";
    }
    resetRuntimeConfigForTest();
    resetResolvedProductConfigurationForTest();

    const app = Fastify({ logger: false });
    app.decorate<Database>("db", db);
    app.decorate<NowProvider>("now", () => new Date());
    app.get("/api/probe", async () => ({ ok: true }));
    const mod = await loopPlugin();
    await app.register(mod.default);
    await app.ready();
    return app;
  }

  /** Seeds one enabled issuer + active binding pair + one pending outbox row. */
  async function seedDelivery(
    options: SeedOptions = {},
  ): Promise<SeededDelivery> {
    const now = new Date();
    const issuerId = randomUUID();
    const issuerKey = `upstream-${randomUUID().slice(0, 12)}`;
    const subject = options.subject ?? `subject-${randomUUID().slice(0, 10)}`;
    const examKey = `exam-key-${randomUUID().slice(0, 8)}`;
    const webhookPath = `/webhooks/${randomUUID()}`;
    const webhookEndpointUrl = `http://${witnessHost}:${witnessPort}${webhookPath}`;

    await db.insert(schema.externalIssuers).values({
      id: issuerId,
      organizationId: orgId,
      issuerKey,
      displayName: `Upstream ${issuerKey.slice(-4)}`,
      algorithm: "RS256",
      publicKey: `public-key-${issuerId}`,
      keyFingerprint: `fingerprint-${issuerId}`,
      status: "enabled",
      allowJit: false,
      webhookEndpointUrl,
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
    const identityBindingId = randomUUID();
    await db.insert(schema.externalIdentityBindings).values({
      id: identityBindingId,
      organizationId: orgId,
      issuerId,
      externalSubject: subject,
      candidateProfileId: profileId,
      status: "active",
      origin: "staff",
      createdAt: now,
      updatedAt: now,
    });
    const examBindingId = randomUUID();
    await db.insert(schema.externalExamBindings).values({
      id: examBindingId,
      organizationId: orgId,
      issuerId,
      externalExamKey: examKey,
      examId,
      allowJitEnrollment: false,
      status: "active",
      createdAt: now,
      updatedAt: now,
    });

    const payload = buildExternalResultProjection({
      issuer: { issuerKey },
      examBinding: { externalExamKey: examKey },
      identityBinding: { externalSubject: subject },
      attempt: { attemptNo: 1, score: 87.5, passed: true, gradedAt: now },
    });
    const rowId = randomUUID();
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
      attemptCount: 0,
      maxAttempts: options.maxAttempts ?? 24,
      createdAt: now,
      updatedAt: now,
    } as never);
    return {
      rowId,
      issuerId,
      issuerKey,
      subject,
      examKey,
      webhookPath,
      payload,
    };
  }

  it(
    "delivers a claimed row to the issuer row's webhook endpoint and marks it sent with the D8.5 JWS",
    { timeout: 20_000 },
    async () => {
      const seeded = await seedDelivery();
      witness.script({ kind: "respond", status: 200 });
      const app = await buildLoopApp();
      try {
        await waitFor(async () => {
          const row = await getRow(db, seeded.rowId);
          return row.status === "sent";
        });

        // Outbound wire shape (D8.5 :1690-1692): POST to the ISSUER ROW's
        // configured endpoint only.
        const delivered = witness.requests.find(
          (req) => req.url === seeded.webhookPath,
        );
        expect(delivered).toBeDefined();
        expect(delivered!.method).toBe("POST");
        expect(delivered!.contentType).toBe("application/jwt");
        expect(delivered!.deliveryId).toBe(seeded.rowId);
        const { header, payload } = decodeJws(delivered!.body);
        expect(header).toMatchObject({ typ: "exam-result+jwt", kid: KID });
        expect(payload.iss).toBe(ISS);
        // aud is the row issuer's issuer_key — the frozen snapshot's issuer.
        expect(payload.aud).toBe(seeded.issuerKey);
        expect(payload.jti).toBe(seeded.rowId);
        const row = await getRow(db, seeded.rowId);
        expect(payload.iat).toBe(Math.floor(row.createdAt.getTime() / 1000));
        expect(payload).toMatchObject(
          seeded.payload as Record<string, unknown>,
        );

        expect(row.sentAt).not.toBeNull();
        expect(row.lastStatusCode).toBe(200);
        expect(row.lockedBy).toBeNull();
        expect(row.lockedAt).toBeNull();
      } finally {
        await app.close();
      }
    },
  );

  it(
    "retry after a 5xx schedules a bounded backoff and the retried delivery re-emits the SAME claims",
    { timeout: 20_000 },
    async () => {
      const seeded = await seedDelivery();
      witness.script(
        { kind: "respond", status: 500, body: BODY_MARKER },
        { kind: "respond", status: 200 },
      );
      const app = await buildLoopApp();
      try {
        await waitFor(async () => {
          const row = await getRow(db, seeded.rowId);
          return row.status === "sent";
        });
        const row = await getRow(db, seeded.rowId);
        expect(row.attemptCount).toBe(2);

        const deliveries = witness.requests.filter(
          (req) => req.url === seeded.webhookPath,
        );
        expect(deliveries).toHaveLength(2);
        // Same jti, same iat, same projection — claims equality across
        // retries (D8.2 :1556-1557, D8.5 :1683-1685); bytes are not compared.
        const first = decodeJws(deliveries[0]!.body);
        const second = decodeJws(deliveries[1]!.body);
        expect(second.payload).toEqual(first.payload);
        expect(first.payload.jti).toBe(seeded.rowId);
        // The 5xx body never reached last_error (D12 red line at the DB).
        expect(row.lastError).not.toContain(BODY_MARKER);
      } finally {
        await app.close();
      }
    },
  );

  it(
    "exhausted retries dead-letter with an atomic system-actor audit row",
    { timeout: 20_000 },
    async () => {
      const seeded = await seedDelivery({ maxAttempts: 1 });
      witness.script({ kind: "respond", status: 503, body: BODY_MARKER });
      const app = await buildLoopApp();
      try {
        await waitFor(async () => {
          const row = await getRow(db, seeded.rowId);
          return row.status === "dead";
        });
        const row = await getRow(db, seeded.rowId);
        expect(row.attemptCount).toBe(1);
        expect(row.lastStatusCode).toBe(503);
        expect(row.lastError).not.toBeNull();
        expect(row.lastError).not.toContain(BODY_MARKER);
        expect(row.lockedBy).toBeNull();

        const audits = await auditRows(
          db,
          orgId,
          "integration.result_delivery.dead",
        );
        const ours = audits.filter((entry) => entry.targetId === seeded.rowId);
        expect(ours).toHaveLength(1);
        // D12 :1926-1930: no human executor — the system synthetic identity.
        expect(ours[0]!.actorId).toBe("system:external-result-delivery");
        const metadata = ours[0]!.metadata as Record<string, unknown>;
        expect(metadata.attemptCount).toBe(1);
        expect(metadata.errorCategory).not.toBeNull();
        // The upstream response body is not representable in audit metadata.
        expect(JSON.stringify(metadata)).not.toContain(BODY_MARKER);
      } finally {
        await app.close();
      }
    },
  );

  it(
    "a revoked identity binding cancels the row without sending and audits the batch cancel",
    { timeout: 20_000 },
    async () => {
      const seeded = await seedDelivery();
      // Revoke BEFORE the loop round: neither the pre-claim sweep nor the
      // claim-time re-check may let this row reach the wire.
      await db
        .update(schema.externalIdentityBindings)
        .set({ status: "revoked", updatedAt: new Date() })
        .where(
          and(
            eq(schema.externalIdentityBindings.organizationId, orgId),
            eq(schema.externalIdentityBindings.externalSubject, seeded.subject),
          ),
        );
      const app = await buildLoopApp();
      try {
        await waitFor(async () => {
          const row = await getRow(db, seeded.rowId);
          return row.status === "cancelled";
        });
        const row = await getRow(db, seeded.rowId);
        expect(row.cancelReason).toBe("identity_binding_unbound");
        expect(row.lockedBy).toBeNull();
        expect(
          witness.countWhere((req) => req.url === seeded.webhookPath),
        ).toBe(0);

        const audits = await auditRows(
          db,
          orgId,
          "integration.result_delivery.cancel",
        );
        const ours = audits.filter((entry) => entry.targetId === seeded.rowId);
        expect(ours).toHaveLength(1);
        expect(ours[0]!.actorId).toBe("system:external-result-delivery");
        expect(ours[0]!.metadata).toMatchObject({
          cancelReason: "identity_binding_unbound",
        });
      } finally {
        await app.close();
      }
    },
  );

  it(
    "a revocation landing after the claim but before the send stops that row from reaching the wire",
    { timeout: 30_000 },
    async () => {
      // Two rows of one issuer. The loop (the ADR-named emailOutboxLoop
      // paradigm) processes a claimed batch sequentially in created_at order:
      // row A's send is parked at the witness, the revocation of row B's
      // identity binding lands inside A's send window, and B's send-precheck
      // (same-fence re-read) must then refuse to deliver it.
      const first = await seedDelivery();
      const second = await seedDelivery();
      witness.script({ kind: "park" }, { kind: "respond", status: 200 });
      const app = await buildLoopApp();
      try {
        // Wait until the first row is claimed (processing) — its send is
        // parked at the witness now.
        await waitFor(async () => {
          const row = await getRow(db, first.rowId);
          return row.status === "processing";
        });
        await db
          .update(schema.externalIdentityBindings)
          .set({ status: "revoked", updatedAt: new Date() })
          .where(
            and(
              eq(schema.externalIdentityBindings.organizationId, orgId),
              eq(
                schema.externalIdentityBindings.externalSubject,
                second.subject,
              ),
            ),
          );
        witness.releaseParked(200);
        await waitFor(async () => {
          const row = await getRow(db, second.rowId);
          return row.status === "cancelled";
        });
        expect(
          await getRow(db, second.rowId).then((row) => row.cancelReason),
        ).toBe("identity_binding_unbound");
        // Exactly ONE wire delivery happened: the parked first row. The
        // revoked row never reached the upstream.
        expect(
          witness.countWhere((req) => req.url === first.webhookPath) +
            witness.countWhere((req) => req.url === second.webhookPath),
        ).toBe(1);
        const cancelAudits = await auditRows(
          db,
          orgId,
          "integration.result_delivery.cancel",
        );
        expect(
          cancelAudits.filter((entry) => entry.targetId === second.rowId),
        ).toHaveLength(1);
      } finally {
        witness.releaseParked(200);
        await app.close();
      }
    },
  );

  it(
    "withdrawing the integration.external_result ceiling pauses rows in their state; re-appending resumes delivery",
    { timeout: 30_000 },
    async () => {
      const seeded = await seedDelivery();
      const pausedApp = await buildLoopApp({ ceiling: false });
      try {
        // Give the paused loop a few rounds: nothing may be claimed, swept,
        // cancelled or dead-lettered.
        await new Promise((resolve) => setTimeout(resolve, 300));
        const row = await getRow(db, seeded.rowId);
        expect(row.status).toBe("pending");
        expect(row.attemptCount).toBe(0);
        expect(
          witness.countWhere((req) => req.url === seeded.webhookPath),
        ).toBe(0);
        // Scope to THIS row: earlier cases in the file legitimately wrote
        // their own cancel audits.
        const deadAudits = (
          await auditRows(db, orgId, "integration.result_delivery.dead")
        ).filter((entry) => entry.targetId === seeded.rowId);
        const cancelAudits = (
          await auditRows(db, orgId, "integration.result_delivery.cancel")
        ).filter((entry) => entry.targetId === seeded.rowId);
        expect(deadAudits).toHaveLength(0);
        expect(cancelAudits).toHaveLength(0);
      } finally {
        await pausedApp.close();
      }

      // Re-append the capability: the very same pending row converges.
      witness.script({ kind: "respond", status: 200 });
      const resumedApp = await buildLoopApp({ ceiling: true });
      try {
        await waitFor(async () => {
          const row = await getRow(db, seeded.rowId);
          return row.status === "sent";
        });
        expect(
          witness.countWhere((req) => req.url === seeded.webhookPath),
        ).toBe(1);
      } finally {
        await resumedApp.close();
      }
    },
  );

  it(
    "a hanging upstream degrades to a bounded retry_wait while candidate requests stay served and the process survives",
    { timeout: 30_000 },
    async () => {
      const seeded = await seedDelivery();
      witness.script({ kind: "park" });
      const app = await buildLoopApp({ sendTimeoutMs: 500 });
      try {
        await waitFor(async () => {
          const row = await getRow(db, seeded.rowId);
          return row.status === "processing";
        });
        // While the send is parked at the dead upstream, the candidate
        // request path is served by the same process (D14: EXTERNAL_RESULT_
        // DELIVERY shares no cost with the candidate path).
        const probe = await app.inject({ method: "GET", url: "/api/probe" });
        expect(probe.statusCode).toBe(200);
        expect(probe.json()).toEqual({ ok: true });

        // The parked send hits the bounded timeout → retry_wait, process
        // alive.
        await waitFor(async () => {
          const row = await getRow(db, seeded.rowId);
          return row.status === "retry_wait";
        });
        const row = await getRow(db, seeded.rowId);
        expect(row.attemptCount).toBe(1);
        expect(row.lastStatusCode).toBeNull();
        expect(row.nextAttemptAt).not.toBeNull();
        const probeAfter = await app.inject({
          method: "GET",
          url: "/api/probe",
        });
        expect(probeAfter.statusCode).toBe(200);
      } finally {
        witness.releaseParked(200);
        await app.close();
      }
    },
  );

  it("writes its worker heartbeat under the external-result worker name", async () => {
    const seeded = await seedDelivery();
    witness.script({ kind: "respond", status: 200 });
    const app = await buildLoopApp();
    try {
      await waitFor(async () => {
        const row = await getRow(db, seeded.rowId);
        return row.status === "sent";
      });
      const { EXTERNAL_RESULT_DELIVERY_WORKER_NAME } = await loopPlugin();
      const heartbeats = await db
        .select()
        .from(workerHeartbeats)
        .where(
          eq(workerHeartbeats.workerName, EXTERNAL_RESULT_DELIVERY_WORKER_NAME),
        );
      expect(heartbeats.length).toBeGreaterThan(0);
      expect(heartbeats[0]!.lastSuccessAt).not.toBeNull();
      expect(heartbeats[0]!.lastError).toBeNull();
    } finally {
      await app.close();
    }
  });
});
