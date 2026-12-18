import http from "node:http";
import https from "node:https";
import net from "node:net";
import { promises as dnsPromises } from "node:dns";
import type { LookupAddress, LookupOptions } from "node:dns";
import type { ClientRequest } from "node:http";

/**
 * The outbound webhook client of the external-result delivery loop
 * (ADR-031 D8.4 :1648-1657, D3.1 allowed networks, Acceptance 20, #645
 * PR-5). It is the ONLY out-of-process HTTP surface of the delivery loop.
 *
 * OUTBOUND RED LINES (D8.4 :1651-1657), each pinned by
 * externalResultWebhookClient.test.ts:
 *   - The target is the issuer row's `webhook_endpoint_url` handed in by the
 *     loop (read via externalResultQueryRepo.getDeliveryTarget). The client
 *     exposes no surface to take an address from anywhere else and never
 *     follows a redirect — every 3xx is a terminal classification.
 *   - Every delivery re-resolves the target host and PINS the resolution to
 *     its own connection through a custom `lookup` (DNS-rebinding defense);
 *     the request still connects BY HOSTNAME, so https SNI and certificate
 *     validation bind to the configured name. https uses the transport's
 *     default certificate validation and this module provides NO switch to
 *     disable it.
 *   - Address policy runs BEFORE any byte leaves the process: loopback,
 *     link-local (which carries the cloud-metadata endpoint), the CGNAT
 *     shared-address range 100.64.0.0/10 (which carries non-link-local
 *     cloud metadata), the IPv6 metadata range, unspecified addresses and
 *     the reserved 0.0.0.0/8 "this network" segment are refused
 *     unconditionally; RFC1918 and IPv6 ULA targets are only allowed when
 *     they fall inside the deployment's allowed CIDRs (empty list = public
 *     targets only). IPv4 embedded in IPv6 — mapped or the deprecated
 *     compatible form — is normalized before every check.
 *   - The upstream response body is consumed and discarded — never parsed,
 *     logged or persisted; the outcome carries only the status code and a
 *     fixed error category (the D12 log/last_error red line).
 *   - Each send is bounded by an overall deadline (default 10s, D8.4 :1656)
 *     that covers DNS resolution, connect, send and response — no unbounded
 *     wait, and the delivery loop never calls the upstream synchronously on
 *     a candidate request path.
 */

/** Closed, safe-to-log error categories (D8.4/D12 — status code + category
 * only; the categories mirror the response mapping below, plus the loop's
 * mechanism-level signing rejection). */
export const EXTERNAL_RESULT_ERROR_CATEGORIES = [
  "invalid_url",
  "target_not_allowed",
  "timeout",
  "network_error",
  "redirect_not_followed",
  "upstream_4xx",
  "upstream_5xx",
  "signing_rejected",
] as const;

export type ExternalResultErrorCategory =
  (typeof EXTERNAL_RESULT_ERROR_CATEGORIES)[number];

export type ExternalResultWebhookClassification =
  | "sent"
  | "retry_wait"
  | "dead";

/**
 * The delivery outcome. A `sent` outcome always carries the 2xx status; a
 * schedulable or terminal failure always carries a fixed category, with the
 * status code when the upstream answered.
 */
export type ExternalResultWebhookOutcome =
  | { classification: "sent"; statusCode: number; errorCategory: null }
  | {
      classification: "retry_wait" | "dead";
      statusCode: number | null;
      errorCategory: ExternalResultErrorCategory;
    };

export interface DeliverExternalResultWebhookInput {
  /** The issuer row's webhook_endpoint_url — the only address source. */
  webhookEndpointUrl: string;
  /** The JWS compact serialization body (D8.5). */
  body: string;
  /** Rides the X-Exam-Delivery-Id header (value = the delivery id). */
  deliveryId: string;
  /** Deployment private-network allowlist (empty default = public only). */
  allowedCidrs: readonly string[];
  /** Bounded per-send deadline in ms; default 10s (D8.4 :1656). */
  timeoutMs?: number;
}

const DEFAULT_SEND_TIMEOUT_MS = 10_000;

// Identity marker for the deadline destroy — lets the error path tell a
// bounded timeout apart from a genuine socket failure without reading any
// error text (the marker's message is never logged or persisted).
const DEADLINE_MARKER = new Error("external result webhook deadline exceeded");

// ── Address analysis (BigInt-based, IPv4-mapped normalized) ────────────────

type AddressScope =
  | "loopback"
  | "link_local"
  | "metadata"
  | "unspecified"
  | "reserved"
  | "private"
  | "public";

interface AnalyzedAddress {
  scope: AddressScope;
  /** 32 for IPv4 (incl. IPv4 embedded in IPv6), 128 for IPv6. */
  bits: 32 | 128;
  value: bigint;
}

function ipv4Value(address: string): bigint | null {
  const octets = address.split(".");
  if (octets.length !== 4) return null;
  let value = 0n;
  for (const octet of octets) {
    const n = Number(octet);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    value = (value << 8n) | BigInt(n);
  }
  return value;
}

function ipv6Value(address: string): bigint | null {
  const halves = address.split("::");
  if (halves.length > 2) return null;
  const parseGroups = (part: string): bigint[] | null => {
    if (part === "") return [];
    const groups: bigint[] = [];
    for (const piece of part.split(":")) {
      if (piece.includes(".")) {
        // Trailing IPv4 dotted quad (e.g. ::ffff:127.0.0.1) → two groups.
        const high = ipv4Value(piece.split(".").slice(0, 2).join("."));
        const low = ipv4Value(piece.split(".").slice(2).join("."));
        if (high === null || low === null) return null;
        groups.push(high >> 8n, high & 0xffn, low >> 8n, low & 0xffn);
      } else {
        if (piece.length === 0 || piece.length > 4) return null;
        if (!/^[0-9a-fA-F]{1,4}$/.test(piece)) return null;
        groups.push(BigInt(`0x${piece}`));
      }
    }
    return groups;
  };
  const left = parseGroups(halves[0] ?? "");
  const right = parseGroups(halves[1] ?? "");
  if (left === null || right === null) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 0) return null;
  let value = 0n;
  for (const group of left) value = (value << 16n) | group;
  value <<= BigInt(16 * missing);
  for (const group of right) value = (value << 16n) | group;
  return value;
}

function analyzeIpv4(value: bigint): AddressScope {
  if (value >> 24n === 0x7fn) return "loopback"; // 127.0.0.0/8
  if (value >> 16n === 0xa9fen) return "link_local"; // 169.254.0.0/16 (cloud metadata)
  // 100.64.0.0/10 CGNAT shared address space (RFC 6598): not publicly
  // routable, and it carries non-link-local cloud metadata (e.g. Aliyun ECS
  // instance metadata at 100.100.100.200) — the D8.4 :1653 red line refuses
  // cloud-metadata ranges regardless of any allowlist.
  if (value >> 22n === 0x191n) return "metadata"; // 100.64.0.0/10
  if (value >> 24n === 0x0an) return "private"; // 10.0.0.0/8
  if (value >> 20n === 0xac1n) return "private"; // 172.16.0.0/12
  if (value >> 16n === 0xc0a8n) return "private"; // 192.168.0.0/16
  if (value === 0n) return "unspecified";
  // 0.0.0.0/8 "this network" (RFC 1122 §3.2.1.3) minus the exact
  // unspecified address: reserved as a host target, and mainline Linux
  // routes the whole segment to lo via the local routing table
  // (`local 0.0.0.0/8 dev lo`), which makes it loopback-equivalent — the
  // D8.4 :1653 red line refuses it regardless of any allowlist.
  if (value >> 24n === 0n) return "reserved";
  return "public";
}

/**
 * Classifies one address for the outbound policy. IPv4 embedded in IPv6
 * (::ffff:0:0/96) is normalized to the embedded IPv4 first — a mapped
 * literal must never smuggle a blocked range past the check (D8.4 :1653).
 */
function analyzeAddress(address: string): AnalyzedAddress | null {
  if (net.isIPv4(address)) {
    const value = ipv4Value(address);
    return value === null
      ? null
      : { scope: analyzeIpv4(value), bits: 32, value };
  }
  if (!net.isIPv6(address)) return null;
  const value = ipv6Value(address);
  if (value === null) return null;
  if (value >> 32n === 0xffffn && value >> 96n === 0n) {
    // IPv4-mapped — judge the embedded IPv4.
    const embedded = value & ((1n << 32n) - 1n);
    return { scope: analyzeIpv4(embedded), bits: 32, value: embedded };
  }
  if (value === 0n) return { scope: "unspecified", bits: 128, value };
  if (value === 1n) return { scope: "loopback", bits: 128, value }; // ::1
  if (value >> 32n === 0n) {
    // IPv4-compatible form (::a.b.c.d, deprecated by RFC 4291 §2.5.5.1) —
    // the top 96 bits are zero, so judge the embedded IPv4 under the same
    // invariant as the mapped form: the embedded host must never smuggle a
    // refused IPv4 range (or the reserved 0.0.0.0/8 segment) past the
    // check. :: and ::1 were already classified above.
    const embedded = value & ((1n << 32n) - 1n);
    return { scope: analyzeIpv4(embedded), bits: 32, value: embedded };
  }
  if (value >> 118n === 0x3fan)
    return { scope: "link_local", bits: 128, value }; // fe80::/10
  if (value >> 96n === 0xfd000ec2n)
    return { scope: "metadata", bits: 128, value }; // fd00:ec2::/32 (IPv6 metadata)
  if (value >> 121n === 0x7en) return { scope: "private", bits: 128, value }; // fc00::/7 ULA
  return { scope: "public", bits: 128, value };
}

interface ParsedCidr {
  bits: 32 | 128;
  value: bigint;
  prefix: number;
}

function parseCidr(entry: string): ParsedCidr | null {
  const slash = entry.lastIndexOf("/");
  if (slash < 0) return null;
  const parsed = analyzeAddress(entry.slice(0, slash));
  if (parsed === null) return null;
  const prefix = Number(entry.slice(slash + 1));
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > parsed.bits)
    return null;
  return { bits: parsed.bits, value: parsed.value, prefix };
}

function cidrContains(cidr: ParsedCidr, target: AnalyzedAddress): boolean {
  if (cidr.bits !== target.bits) return false;
  const shift = BigInt(cidr.bits - cidr.prefix);
  return cidr.value >> shift === target.value >> shift;
}

/**
 * The D8.4 :1653-1654 address policy, evaluated BEFORE any connection:
 * loopback, link-local (cloud metadata), the CGNAT shared-address metadata
 * range, the IPv6 metadata range, unspecified addresses and the reserved
 * 0.0.0.0/8 "this network" segment are refused unconditionally; private
 * (RFC1918, IPv6 ULA) targets must fall inside the deployment's allowed
 * CIDRs; public targets pass. An unparseable allowlist entry never matches
 * (fail-closed).
 */
function targetAllowed(
  target: AnalyzedAddress,
  allowedCidrs: readonly string[],
): boolean {
  switch (target.scope) {
    case "loopback":
    case "link_local":
    case "metadata":
    case "unspecified":
    case "reserved":
      return false;
    case "private":
      return allowedCidrs.some((entry) => {
        const cidr = parseCidr(entry);
        return cidr !== null && cidrContains(cidr, target);
      });
    case "public":
      return true;
  }
}

// ── Resolution pinning (DNS rebinding defense) ─────────────────────────────

interface PinnedResolution {
  family: 4 | 6;
  addresses: string[];
}

/**
 * The per-delivery pinned lookup handed to the transport: it serves ONLY the
 * addresses this delivery resolved, re-checking the policy on every serve —
 * it never re-queries DNS mid-delivery. The request still carries the
 * configured hostname, so https SNI and certificate validation bind to the
 * name (D8.4 :1652).
 */
function pinnedLookup(
  pinned: PinnedResolution,
  allowedCidrs: readonly string[],
): NonNullable<http.RequestOptions["lookup"]> {
  let cursor = 0;
  return (hostname, options, callback) => {
    const wanted = typeof options.family === "number" ? options.family : 0;
    const candidates = pinned.addresses.filter((address) => {
      if (wanted === 0) return true;
      return net.isIPv4(address) ? wanted === 4 : wanted === 6;
    });
    const usable = candidates.length > 0 ? candidates : pinned.addresses;
    // Every serve re-runs the address policy: the connection can only be
    // pinned to an address this delivery already admitted.
    const admitted = usable.filter((address) => {
      const analyzed = analyzeAddress(address);
      return analyzed !== null && targetAllowed(analyzed, allowedCidrs);
    });
    if (admitted.length === 0) {
      // Address/value arguments are ignored by the transport on an error
      // callback; the marker identity is what classifies the failure.
      callback(DEADLINE_MARKER as unknown as NodeJS.ErrnoException, "", 0);
      return;
    }
    const familyOf = (address: string): 4 | 6 => (net.isIPv4(address) ? 4 : 6);
    if (options.all) {
      callback(
        null,
        admitted.map((address) => ({
          address,
          family: familyOf(address),
        })) as LookupAddress[],
      );
      return;
    }
    const address = admitted[cursor % admitted.length]!;
    cursor += 1;
    callback(null, address, familyOf(address));
  };
}

/**
 * Resolves the target host once for this delivery and admits the whole
 * resolution: if ANY resolved address is refused by the policy the delivery
 * dies before connecting — a name must not be able to smuggle a blocked
 * range past the check by resolving to a mix of addresses.
 */
async function resolveAndCheck(
  parsed: URL,
  allowedCidrs: readonly string[],
  deadline: number,
): Promise<
  { outcome: ExternalResultWebhookOutcome } | { pinned: PinnedResolution }
> {
  // WHATWG URL keeps the brackets on an IPv6 hostname; every check and the
  // transport work on the bare address.
  const hostname = parsed.hostname.startsWith("[")
    ? parsed.hostname.slice(1, -1)
    : parsed.hostname;
  const literalFamily = net.isIP(hostname);
  if (literalFamily !== 0) {
    const analyzed = analyzeAddress(hostname);
    if (analyzed === null || !targetAllowed(analyzed, allowedCidrs)) {
      return {
        outcome: {
          classification: "dead",
          statusCode: null,
          errorCategory: "target_not_allowed",
        },
      };
    }
    return {
      pinned: {
        family: literalFamily === 6 ? 6 : 4,
        addresses: [hostname],
      },
    };
  }

  // A name: resolve ONCE for this delivery, bounded by the send deadline —
  // the deadline covers DNS (D8.4 :1656).
  const lookup = dnsPromises
    .lookup(hostname, { all: true, verbatim: true })
    .catch(() => []);
  const remaining = deadline - Date.now();
  let resolved: LookupAddress[] = [];
  let timedOut = false;
  if (remaining <= 0) {
    timedOut = true;
  } else {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<"deadline">((resolve) => {
      timer = setTimeout(() => resolve("deadline"), remaining);
      timer.unref();
    });
    const raced = await Promise.race([lookup, timeoutPromise]);
    clearTimeout(timer);
    if (raced === "deadline") {
      timedOut = true;
    } else {
      resolved = raced;
    }
  }
  if (timedOut) {
    return {
      outcome: {
        classification: "retry_wait",
        statusCode: null,
        errorCategory: "timeout",
      },
    };
  }
  if (resolved.length === 0) {
    return {
      outcome: {
        classification: "retry_wait",
        statusCode: null,
        errorCategory: "network_error",
      },
    };
  }
  const analyzed = resolved
    .map((entry) => analyzeAddress(entry.address))
    .filter((entry): entry is AnalyzedAddress => entry !== null);
  if (
    analyzed.length !== resolved.length ||
    analyzed.some((entry) => !targetAllowed(entry, allowedCidrs))
  ) {
    return {
      outcome: {
        classification: "dead",
        statusCode: null,
        errorCategory: "target_not_allowed",
      },
    };
  }
  const family = resolved.some((entry) => entry.family === 4) ? 4 : 6;
  return {
    pinned: {
      family,
      addresses: resolved.map((entry) => entry.address),
    },
  };
}

// ── Response mapping (D8.4 :1648-1650) ─────────────────────────────────────

function classifyResponse(statusCode: number): ExternalResultWebhookOutcome {
  if (statusCode >= 200 && statusCode < 300) {
    return { classification: "sent", statusCode, errorCategory: null };
  }
  if (statusCode === 408 || statusCode === 429 || statusCode >= 500) {
    return {
      classification: "retry_wait",
      statusCode,
      errorCategory: statusCode >= 500 ? "upstream_5xx" : "upstream_4xx",
    };
  }
  if (statusCode >= 300 && statusCode < 400) {
    // A redirect is a terminal rejection: following it would deliver an
    // address the issuer row never promised (D8.4 :1654).
    return {
      classification: "dead",
      statusCode,
      errorCategory: "redirect_not_followed",
    };
  }
  if (statusCode >= 400 && statusCode < 500) {
    return {
      classification: "dead",
      statusCode,
      errorCategory: "upstream_4xx",
    };
  }
  // Informational or unknown final code — no usable delivery evidence.
  return {
    classification: "retry_wait",
    statusCode: null,
    errorCategory: "network_error",
  };
}

/**
 * Sends one delivery POST and returns the mapped outcome. Never throws: the
 * delivery loop consumes outcomes, and every failure degrades to a bounded
 * retry (D8.4 失败隔离).
 */
export async function deliverExternalResultWebhook(
  input: DeliverExternalResultWebhookInput,
): Promise<ExternalResultWebhookOutcome> {
  let parsed: URL;
  try {
    parsed = new URL(input.webhookEndpointUrl);
  } catch {
    return {
      classification: "dead",
      statusCode: null,
      errorCategory: "invalid_url",
    };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      classification: "dead",
      statusCode: null,
      errorCategory: "invalid_url",
    };
  }

  const deadline = Date.now() + (input.timeoutMs ?? DEFAULT_SEND_TIMEOUT_MS);

  const resolution = await resolveAndCheck(
    parsed,
    input.allowedCidrs,
    deadline,
  );
  if ("outcome" in resolution) return resolution.outcome;

  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    return {
      classification: "retry_wait",
      statusCode: null,
      errorCategory: "timeout",
    };
  }

  const transport = parsed.protocol === "https:" ? https : http;
  const host = parsed.hostname.startsWith("[")
    ? parsed.hostname.slice(1, -1)
    : parsed.hostname;
  return await new Promise<ExternalResultWebhookOutcome>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (outcome: ExternalResultWebhookOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };

    const req: ClientRequest = transport.request(
      {
        // The request connects BY HOSTNAME (SNI and https certificate
        // validation bind to the configured name); the socket itself is
        // pinned to this delivery's own resolution through `lookup`.
        hostname: host,
        port: parsed.port === "" ? undefined : Number(parsed.port),
        path: `${parsed.pathname}${parsed.search}`,
        method: "POST",
        headers: {
          "content-type": "application/jwt",
          "x-exam-delivery-id": input.deliveryId,
          "content-length": String(Buffer.byteLength(input.body, "utf8")),
        },
        family: resolution.pinned.family,
        lookup: pinnedLookup(resolution.pinned, input.allowedCidrs),
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;
        // Consume and discard the body — it is never parsed or stored
        // (D8.4 :1655).
        res.resume();
        res.on("close", () => {
          settle(classifyResponse(statusCode));
        });
      },
    );

    // The ONE bounded deadline covers connect, send and response (D8.4
    // :1656) — an unref'd timer so it can never hold the process open.
    timer = setTimeout(() => {
      req.destroy(DEADLINE_MARKER);
    }, remaining);
    timer.unref();

    req.on("error", (err) => {
      if (err === DEADLINE_MARKER) {
        settle({
          classification: "retry_wait",
          statusCode: null,
          errorCategory: "timeout",
        });
        return;
      }
      // Socket, handshake and transport failures are schedulable failures
      // (D8.4 :1650 网络错误 → retry_wait); the error text never escapes.
      settle({
        classification: "retry_wait",
        statusCode: null,
        errorCategory: "network_error",
      });
    });

    req.end(input.body);
  });
}
