import { readFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";

/**
 * The outbound webhook client's network policy (ADR-031 D8.4 :1648-1657 and
 * :1651-1657 outbound red lines, D3.1 allowed networks, Acceptance 20, #645
 * C5.7).
 *
 * The client is the ONLY out-of-process HTTP surface of the delivery loop and
 * pins, per D8.4:
 *   - target = the issuer row's webhook_endpoint_url handed in by the caller
 *     (the loop reads it via externalResultQueryRepo.getDeliveryTarget) — no
 *     address is ever taken from request params, token claims or upstream
 *     responses, and the client exposes no surface to follow one;
 *   - SSRF refusal WITHOUT connecting: loopback, link-local, cloud metadata
 *     (link-local and the CGNAT shared-address range), IPv6 metadata and
 *     IPv4-mapped variants are rejected unconditionally; private-network
 *     targets must fall inside the deployment's allowed CIDRs (default empty
 *     = public only);
 *   - redirects are never followed — every 3xx classifies dead;
 *   - response mapping: 2xx → sent; 408/429/5xx/network/timeout → retry_wait;
 *     all other 4xx and all 3xx → dead;
 *   - the upstream response body is neither parsed nor stored (status code +
 *     safe category only, the D12 log/last_error red line);
 *   - a bounded per-send timeout (default 10s, configurable) — no unbounded
 *     wait;
 *   - https keeps certificate validation (no switch to disable it), and every
 *     delivery re-resolves the target and pins the resolution to its own
 *     connection (DNS rebinding defense) — the last two are structural
 *     witnesses (source-level), the reachable behaviors are witnessed over
 *     real HTTP below.
 *
 * RED: the client module does not exist yet, so every case fails at the
 * per-test dynamic import — the contract-fetch point, the same red shape the
 * committed repo-test precedent uses
 * (packages/db/src/repository/externalResultOutboxRepo.test.ts:14). The
 * type-side import keeps every call type-checked against the same module.
 *
 * WITNESS HOST: the client refuses loopback targets unconditionally, so the
 * local HTTP witness must be reached through a NON-loopback local interface
 * address (RFC1918 on CI runners and WSL2), admitted via the allowed-CIDR
 * config — which is itself the "allowed private range passes" witness.
 */

/** The client contract C5.7 pins (D8.4/D8.5). */
interface ExternalResultWebhookOutcome {
  classification: "sent" | "retry_wait" | "dead";
  statusCode: number | null;
  /** Fixed safe-to-log category; null on success. */
  errorCategory: string | null;
}

interface DeliverExternalResultWebhookInput {
  /** The issuer row's webhook_endpoint_url — the ONLY address source. */
  webhookEndpointUrl: string;
  /** The JWS compact serialization body (D8.5). */
  body: string;
  /** Rides the X-Exam-Delivery-Id header (value = the delivery id). */
  deliveryId: string;
  /** Deployment private-network allowlist (empty default = public only). */
  allowedCidrs: readonly string[];
  /** Bounded per-send timeout; default 10s. */
  timeoutMs?: number;
}

interface WebhookClientModule {
  deliverExternalResultWebhook(
    input: DeliverExternalResultWebhookInput,
  ): Promise<ExternalResultWebhookOutcome>;
}

async function client(): Promise<WebhookClientModule> {
  return (await import("./externalResultWebhookClient.js")) as never;
}

const BODY_MARKER = "UPSTREAM-RESPONSE-BODY-RED645-do-not-store";
const FAKE_JWS =
  "eyJhbGciOiJSUzI1NiIsInR5cCI6ImV4YW0tcmVzdWx0K2p3dCIsImtpZCI6InRlc3QifQ.e30.fakesig";

interface WitnessRequest {
  method: string | undefined;
  url: string | undefined;
  host: string | undefined;
  contentType: string | string[] | undefined;
  deliveryId: string | string[] | undefined;
  body: string;
}

type WitnessMode =
  | {
      kind: "respond";
      status: number;
      body?: string;
      headers?: Record<string, string>;
    }
  | { kind: "redirect"; status: number; location: string }
  | { kind: "hang" };

/** A local HTTP witness recording every request it receives. */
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
        host: req.headers.host,
        contentType: req.headers["content-type"],
        deliveryId: req.headers["x-exam-delivery-id"],
        body: Buffer.concat(chunks).toString("utf8"),
      });
      const mode = this.modes.shift() ?? { kind: "respond", status: 200 };
      if (mode.kind === "hang") return; // never respond; the client must time out
      if (mode.kind === "redirect") {
        res.writeHead(mode.status, { location: mode.location });
        res.end();
        return;
      }
      res.writeHead(mode.status, { "content-type": "text/plain" });
      res.end(mode.body ?? "");
    });
  });

  /** Queues the response script; each queued entry serves ONE request. */
  script(...modes: WitnessMode[]): void {
    this.modes.push(...modes);
  }

  async listen(): Promise<number> {
    await new Promise<void>((resolve) => {
      this.server.listen(0, "0.0.0.0", resolve);
    });
    return (this.server.address() as AddressInfo).port;
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    // Hang-mode requests park their sockets; destroy them so close() settles.
    this.server.closeAllConnections();
  }

  /** URL prefix for a given host form (loopback vs the admitted interface). */
  url(host: string, port: number, path: string): string {
    return `http://${host}:${port}${path}`;
  }

  countWhere(predicate: (req: WitnessRequest) => boolean): number {
    return this.requests.filter(predicate).length;
  }
}

/**
 * A non-loopback IPv4 address of this machine — the witness's reachable host
 * (RFC1918 private on CI runners and WSL2, so every witness-reaching case
 * below simultaneously exercises "private target admitted via allowed CIDRs").
 */
function resolveWitnessHost(): string {
  const candidates: string[] = [];
  for (const interfaces of Object.values(os.networkInterfaces())) {
    for (const entry of interfaces ?? []) {
      if (entry.family !== "IPv4" || entry.internal) continue;
      candidates.push(entry.address);
    }
  }
  const host = candidates[0];
  if (!host) {
    throw new Error(
      "no non-loopback IPv4 interface available for the webhook witness",
    );
  }
  return host;
}

const LOOPBACK_HOST = "127.0.0.1";
const PRIVATE_NOT_ALLOWED = "10.198.77.21"; // RFC1918, never in the allowlist
const METADATA_HOST = "169.254.169.254"; // link-local / cloud metadata

describe("D8.4 outbound webhook client — target address policy (SSRF)", () => {
  let witness: WebhookWitness;
  let port: number;
  let witnessHost: string;
  let allowedCidrs: string[];

  beforeAll(async () => {
    witness = new WebhookWitness();
    port = await witness.listen();
    witnessHost = resolveWitnessHost();
    allowedCidrs = [`${witnessHost}/32`];
  }, 30_000);

  afterAll(async () => {
    await witness.close();
  }, 30_000);

  it("rejects a loopback target without connecting to it", async () => {
    const { deliverExternalResultWebhook } = await client();
    const outcome = await deliverExternalResultWebhook({
      webhookEndpointUrl: witness.url(LOOPBACK_HOST, port, "/hook"),
      body: FAKE_JWS,
      deliveryId: "delivery-loopback-1",
      allowedCidrs,
      timeoutMs: 500,
    });
    expect(outcome.classification).toBe("dead");
    expect(outcome.errorCategory).not.toBeNull();
    // The refusal happens BEFORE any connection: the witness saw nothing on
    // the loopback path.
    expect(
      witness.countWhere((req) => (req.host ?? "").startsWith(LOOPBACK_HOST)),
    ).toBe(0);
  });

  it("rejects an IPv6 loopback target (::1) without connecting", async () => {
    const { deliverExternalResultWebhook } = await client();
    const outcome = await deliverExternalResultWebhook({
      webhookEndpointUrl: witness.url("[::1]", port, "/hook"),
      body: FAKE_JWS,
      deliveryId: "delivery-loopback-2",
      allowedCidrs,
      timeoutMs: 500,
    });
    expect(outcome.classification).toBe("dead");
    expect(
      witness.countWhere((req) => (req.host ?? "").includes("[::1]")),
    ).toBe(0);
  });

  it("rejects an IPv4-mapped loopback target after normalization", async () => {
    const { deliverExternalResultWebhook } = await client();
    // ::ffff:127.0.0.1 IS 127.0.0.1 — normalization must happen before the
    // loopback check, or a mapped literal smuggles loopback through.
    const outcome = await deliverExternalResultWebhook({
      webhookEndpointUrl: witness.url("[::ffff:127.0.0.1]", port, "/hook"),
      body: FAKE_JWS,
      deliveryId: "delivery-mapped-1",
      allowedCidrs,
      timeoutMs: 500,
    });
    expect(outcome.classification).toBe("dead");
    expect(
      witness.countWhere((req) =>
        (req.host ?? "").includes("::ffff:127.0.0.1"),
      ),
    ).toBe(0);
  });

  it("rejects an IPv4-mapped private target that is not in the allowlist", async () => {
    const { deliverExternalResultWebhook } = await client();
    const outcome = await deliverExternalResultWebhook({
      webhookEndpointUrl: witness.url(
        `[::ffff:${PRIVATE_NOT_ALLOWED}]`,
        port,
        "/hook",
      ),
      body: FAKE_JWS,
      deliveryId: "delivery-mapped-2",
      allowedCidrs,
      timeoutMs: 500,
    });
    expect(outcome.classification).toBe("dead");
  });

  it("rejects a link-local / cloud-metadata target unconditionally", async () => {
    const { deliverExternalResultWebhook } = await client();
    const outcome = await deliverExternalResultWebhook({
      webhookEndpointUrl: witness.url(METADATA_HOST, 80, "/latest/meta-data/"),
      body: FAKE_JWS,
      deliveryId: "delivery-metadata-1",
      // Even a blanket allowlist cannot admit link-local (D8.4 :1653-1654).
      allowedCidrs: ["0.0.0.0/0"],
      timeoutMs: 500,
    });
    expect(outcome.classification).toBe("dead");
    expect(outcome.errorCategory).not.toBeNull();
  });

  it("rejects a CGNAT shared-address / cloud-metadata target unconditionally", async () => {
    const { deliverExternalResultWebhook } = await client();
    // 100.64.0.0/10 shared address space is not publicly routable and
    // carries non-link-local cloud metadata (Aliyun ECS serves instance
    // metadata at 100.100.100.200 inside this range). The D8.4 :1653-1654
    // red line refuses cloud-metadata ranges regardless — even a blanket
    // allowlist cannot admit them.
    for (const host of ["100.100.100.200", "100.64.0.1", "100.127.255.254"]) {
      const outcome = await deliverExternalResultWebhook({
        webhookEndpointUrl: witness.url(host, 80, "/latest/meta-data/"),
        body: FAKE_JWS,
        deliveryId: `delivery-cgnat-${host}`,
        allowedCidrs: ["0.0.0.0/0"],
        timeoutMs: 500,
      });
      expect(outcome.classification, `host ${host}`).toBe("dead");
      expect(outcome.errorCategory, `host ${host}`).toBe("target_not_allowed");
    }
    // The IPv4-mapped literal IS the same address — normalization must not
    // smuggle the range past the check.
    const mapped = await deliverExternalResultWebhook({
      webhookEndpointUrl: witness.url(
        "[::ffff:100.100.100.200]",
        80,
        "/latest/meta-data/",
      ),
      body: FAKE_JWS,
      deliveryId: "delivery-cgnat-mapped",
      allowedCidrs: ["0.0.0.0/0"],
      timeoutMs: 500,
    });
    expect(mapped.classification).toBe("dead");
    expect(mapped.errorCategory).toBe("target_not_allowed");
  });

  it('rejects the reserved 0.0.0.0/8 "this network" segment unconditionally', async () => {
    const { deliverExternalResultWebhook } = await client();
    // RFC 1122 §3.2.1.3 reserves 0.0.0.0/8 as "this network" and mainline
    // Linux routes the whole segment to lo via the local routing table
    // (`local 0.0.0.0/8 dev lo`), so a non-zero member is loopback-equivalent
    // as a connection target — the D8.4 :1653 loopback red line refuses it
    // regardless of any allowlist. The category assertion is
    // kernel-independent: before the fix these addresses classify as public,
    // so the send degrades into a connection failure (network_error or
    // timeout, or a real loopback hit on a mainline kernel) — never
    // target_not_allowed.
    for (const host of ["0.1.2.3", "0.0.0.5", "0.255.255.254"]) {
      const outcome = await deliverExternalResultWebhook({
        webhookEndpointUrl: witness.url(host, 80, "/hook"),
        body: FAKE_JWS,
        deliveryId: `delivery-reserved-${host}`,
        allowedCidrs: ["0.0.0.0/0"],
        timeoutMs: 500,
      });
      expect(outcome.classification, `host ${host}`).toBe("dead");
      expect(outcome.errorCategory, `host ${host}`).toBe("target_not_allowed");
      expect(
        witness.countWhere((req) => (req.host ?? "").startsWith("0.")),
        `witness ${host}`,
      ).toBe(0);
    }
    // The IPv4-mapped literal IS the same address — normalization must not
    // smuggle the segment past the check.
    const mapped = await deliverExternalResultWebhook({
      webhookEndpointUrl: witness.url("[::ffff:0.1.2.3]", 80, "/hook"),
      body: FAKE_JWS,
      deliveryId: "delivery-reserved-mapped",
      allowedCidrs: ["0.0.0.0/0"],
      timeoutMs: 500,
    });
    expect(mapped.classification).toBe("dead");
    expect(mapped.errorCategory).toBe("target_not_allowed");
  });

  it("rejects the deprecated IPv4-compatible form after normalization", async () => {
    const { deliverExternalResultWebhook } = await client();
    // ::a.b.c.d (top 96 bits zero, deprecated by RFC 4291 §2.5.5.1) is the
    // IPv4-compatible form. The same invariant as the mapped form must hold:
    // the embedded IPv4 is judged before anything else, or ::127.0.0.1
    // smuggles loopback, ::0.1.2.3 smuggles the reserved segment and
    // ::10.0.0.9 smuggles an unadmitted private target through the public
    // branch. Kernel-independent for the same reason as above.
    for (const host of ["[::127.0.0.1]", "[::0.1.2.3]", "[::10.0.0.9]"]) {
      const outcome = await deliverExternalResultWebhook({
        webhookEndpointUrl: witness.url(host, port, "/hook"),
        body: FAKE_JWS,
        deliveryId: `delivery-compatible-${host}`,
        allowedCidrs: [],
        timeoutMs: 500,
      });
      expect(outcome.classification, `host ${host}`).toBe("dead");
      expect(outcome.errorCategory, `host ${host}`).toBe("target_not_allowed");
      expect(
        witness.countWhere((req) => (req.host ?? "").includes(host)),
        `witness ${host}`,
      ).toBe(0);
    }
  });

  it("rejects a private-network target outside the deployment allowed CIDRs", async () => {
    const { deliverExternalResultWebhook } = await client();
    for (const allowlist of [[], allowedCidrs]) {
      const outcome = await deliverExternalResultWebhook({
        webhookEndpointUrl: witness.url(PRIVATE_NOT_ALLOWED, 9, "/hook"),
        body: FAKE_JWS,
        deliveryId: `delivery-private-${allowlist.length}`,
        allowedCidrs: allowlist,
        timeoutMs: 500,
      });
      expect(
        outcome.classification,
        `allowlist ${JSON.stringify(allowlist)}`,
      ).toBe("dead");
    }
  });

  it("delivers through an admitted target: POST application/jwt with the delivery id header and the exact body", async () => {
    const { deliverExternalResultWebhook } = await client();
    witness.script({ kind: "respond", status: 200, body: BODY_MARKER });
    const outcome = await deliverExternalResultWebhook({
      webhookEndpointUrl: witness.url(witnessHost, port, "/hooks/exam-events"),
      body: FAKE_JWS,
      deliveryId: "delivery-ok-1",
      allowedCidrs,
      timeoutMs: 2000,
    });
    expect(outcome.classification).toBe("sent");
    expect(outcome.statusCode).toBe(200);
    expect(outcome.errorCategory).toBeNull();

    const delivered = witness.requests.at(-1);
    expect(delivered).toBeDefined();
    expect(delivered!.method).toBe("POST");
    expect(delivered!.url).toBe("/hooks/exam-events");
    // D8.5 :1690-1692 wire shape.
    expect(delivered!.contentType).toBe("application/jwt");
    expect(delivered!.deliveryId).toBe("delivery-ok-1");
    expect(delivered!.body).toBe(FAKE_JWS);
  });
});

describe("D8.4 outbound webhook client — response mapping and red lines", () => {
  let witness: WebhookWitness;
  let port: number;
  let witnessHost: string;
  let allowedCidrs: string[];

  beforeAll(async () => {
    witness = new WebhookWitness();
    port = await witness.listen();
    witnessHost = resolveWitnessHost();
    allowedCidrs = [`${witnessHost}/32`];
  }, 30_000);

  afterAll(async () => {
    await witness.close();
  }, 30_000);

  function target(path = "/hook"): string {
    return witness.url(witnessHost, port, path);
  }

  it("maps every 2xx to sent", async () => {
    const { deliverExternalResultWebhook } = await client();
    for (const status of [200, 201, 202, 204]) {
      witness.script({ kind: "respond", status });
      const outcome = await deliverExternalResultWebhook({
        webhookEndpointUrl: target(),
        body: FAKE_JWS,
        deliveryId: `delivery-2xx-${status}`,
        allowedCidrs,
        timeoutMs: 2000,
      });
      expect(outcome.classification, `status ${status}`).toBe("sent");
      expect(outcome.statusCode, `status ${status}`).toBe(status);
    }
  });

  it("maps 408/429/5xx to retry_wait", async () => {
    const { deliverExternalResultWebhook } = await client();
    for (const status of [408, 429, 500, 502, 503]) {
      witness.script({ kind: "respond", status, body: BODY_MARKER });
      const outcome = await deliverExternalResultWebhook({
        webhookEndpointUrl: target(),
        body: FAKE_JWS,
        deliveryId: `delivery-retry-${status}`,
        allowedCidrs,
        timeoutMs: 2000,
      });
      expect(outcome.classification, `status ${status}`).toBe("retry_wait");
      expect(outcome.statusCode, `status ${status}`).toBe(status);
    }
  });

  it("maps every other 4xx to dead", async () => {
    const { deliverExternalResultWebhook } = await client();
    for (const status of [400, 401, 403, 404, 410, 422]) {
      witness.script({ kind: "respond", status, body: BODY_MARKER });
      const outcome = await deliverExternalResultWebhook({
        webhookEndpointUrl: target(),
        body: FAKE_JWS,
        deliveryId: `delivery-dead-${status}`,
        allowedCidrs,
        timeoutMs: 2000,
      });
      expect(outcome.classification, `status ${status}`).toBe("dead");
      expect(outcome.statusCode, `status ${status}`).toBe(status);
    }
  });

  it("never follows a redirect — every 3xx classifies dead and no redirect target is contacted", async () => {
    const { deliverExternalResultWebhook } = await client();
    const landingPath = "/landed-after-redirect";
    for (const status of [301, 302, 303, 307, 308]) {
      witness.script({
        kind: "redirect",
        status,
        location: witness.url(LOOPBACK_HOST, port, landingPath),
      });
      const outcome = await deliverExternalResultWebhook({
        webhookEndpointUrl: target(`/redirecting-${status}`),
        body: FAKE_JWS,
        deliveryId: `delivery-3xx-${status}`,
        allowedCidrs,
        timeoutMs: 2000,
      });
      expect(outcome.classification, `status ${status}`).toBe("dead");
      expect(outcome.statusCode, `status ${status}`).toBe(status);
    }
    // The redirect targets (loopback landing path) were never contacted.
    expect(
      witness.countWhere((req) => (req.url ?? "").startsWith(landingPath)),
    ).toBe(0);
  });

  it("does not read or store the upstream response body — the outcome carries only status and category", async () => {
    const { deliverExternalResultWebhook } = await client();
    witness.script({ kind: "respond", status: 500, body: BODY_MARKER });
    const outcome = await deliverExternalResultWebhook({
      webhookEndpointUrl: target(),
      body: FAKE_JWS,
      deliveryId: "delivery-body-1",
      allowedCidrs,
      timeoutMs: 2000,
    });
    expect(outcome.classification).toBe("retry_wait");
    expect(JSON.stringify(outcome)).not.toContain(BODY_MARKER);
    // The error category is a fixed safe class, not the body.
    expect(outcome.errorCategory).not.toBeNull();
    expect(outcome.errorCategory!.length).toBeLessThan(64);
    expect(outcome.errorCategory).not.toContain(" ");
    // Same red line on a success response body.
    witness.script({ kind: "respond", status: 200, body: BODY_MARKER });
    const sent = await deliverExternalResultWebhook({
      webhookEndpointUrl: target(),
      body: FAKE_JWS,
      deliveryId: "delivery-body-2",
      allowedCidrs,
      timeoutMs: 2000,
    });
    expect(sent.classification).toBe("sent");
    expect(JSON.stringify(sent)).not.toContain(BODY_MARKER);
  });

  it("bounds a hanging upstream by the per-send timeout and classifies the timeout as retry_wait", async () => {
    const { deliverExternalResultWebhook } = await client();
    witness.script({ kind: "hang" });
    const startedAt = Date.now();
    const outcome = await deliverExternalResultWebhook({
      webhookEndpointUrl: target("/hanging"),
      body: FAKE_JWS,
      deliveryId: "delivery-hang-1",
      allowedCidrs,
      timeoutMs: 300,
    });
    const elapsedMs = Date.now() - startedAt;
    expect(outcome.classification).toBe("retry_wait");
    expect(outcome.statusCode).toBeNull();
    expect(outcome.errorCategory).not.toBeNull();
    // Bounded: the delivery must give up near the configured timeout, never
    // wait for an unbounded connection.
    expect(elapsedMs).toBeLessThan(5000);
    expect(
      witness.countWhere((req) => (req.url ?? "").startsWith("/hanging")),
    ).toBe(1);
  });
});

describe("D8.4 outbound webhook client — structural witnesses (source-level)", () => {
  // Two D8.4 properties have no deterministic behavioral witness at this
  // layer and are pinned structurally, the same shape the repo's envelope
  // tests use (federated-launch-envelope.test.ts source scans):
  //   - https targets keep certificate validation — the module must not
  //     provide any switch that disables it;
  //   - every delivery re-resolves the target and pins the resolution to its
  //     own connection (DNS rebinding defense) — the module must own a custom
  //     DNS resolution and hand it to the connection.
  function moduleSource(): string {
    return readFileSync(
      fileURLToPath(
        new URL("./externalResultWebhookClient.ts", import.meta.url),
      ),
      "utf8",
    );
  }

  it("provides no switch that disables https certificate validation", () => {
    const source = moduleSource();
    expect(source).not.toMatch(/rejectUnauthorized\s*:\s*false/);
    expect(source).not.toContain("NODE_TLS_REJECT_UNAUTHORIZED");
    expect(source).not.toMatch(/rejectUnauthorized\s*[?]/);
  });

  it("re-resolves the target per delivery and pins the resolution to the connection (custom lookup)", () => {
    const source = moduleSource();
    expect(source).toContain("node:dns");
    expect(source).toMatch(/\blookup\b/);
  });
});
