import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { APIRequestContext } from "@playwright/test";
import { classifyRosterPilotDeployment, rosterPilotEnabled } from "./flow";

/**
 * The roster pilot capability probe is FAIL-CLOSED (W5-b, audit W3):
 *
 * The default Standard lane may skip the pilot specs ONLY after a successful
 * 200 public-config response that matches the contract and explicitly shows
 * BOTH pilot capabilities disabled. A failed request, non-2xx, invalid JSON,
 * out-of-contract projection or a half-enabled pair must THROW (the spec then
 * fails instead of skipping). The pilot lane runs with the append pair, so
 * the probe returns true there and the guard reporter forbids skips.
 *
 * These are lowest-sufficient-level Node unit tests over the EXACT functions
 * the specs call (`classifyRosterPilotDeployment` + `rosterPilotEnabled` from
 * lib/flow). The server-side resolver tests do not substitute for this
 * caller-side error handling. The Playwright spec that used to carry these
 * cases is gone; the transport here is a fetch adapter over a local
 * `node:http` server — the probe logic itself is the code under test.
 */

interface ConfigServer {
  baseUrl: string;
  close: () => Promise<void>;
}

type ConfigMode = "enabled" | "disabled" | "half-pair" | "not-json" | "error";

async function startConfigServer(mode: ConfigMode): Promise<ConfigServer> {
  const server = createServer((req, res) => {
    if (req.url !== "/api/system/public-config") {
      res.writeHead(404);
      res.end();
      return;
    }
    if (mode === "error") {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "INTERNAL_ERROR" } }));
      return;
    }
    if (mode === "not-json") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("this is not json");
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    if (mode === "enabled") {
      res.end(
        JSON.stringify({
          product: {
            revision: 1,
            presentation: "standard",
            enabled: [
              "admission.roster",
              "attempt.single_device",
              "question.true_false",
            ],
          },
        }),
      );
      return;
    }
    if (mode === "disabled") {
      res.end(
        JSON.stringify({
          product: {
            revision: 1,
            presentation: "standard",
            enabled: ["question.true_false", "admission.account"],
          },
        }),
      );
      return;
    }
    // half-pair: a corrupted projection the resolver can never produce.
    res.end(
      JSON.stringify({
        product: {
          revision: 1,
          presentation: "standard",
          enabled: ["admission.roster"],
        },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}

/**
 * Test-boundary narrowing of Playwright's `APIRequestContext` to the slice
 * the probe actually consumes (`get` → an `{ok, status, text, json}`
 * response). The probe logic in lib/flow is the code under test; only the
 * transport is adapted.
 */
function fetchRequestContext(): APIRequestContext {
  return {
    async get(url: string) {
      const response = await fetch(url);
      return {
        ok: () => response.ok,
        status: () => response.status,
        text: () => response.text(),
        json: () => response.json(),
      };
    },
  } as unknown as APIRequestContext;
}

const servers: ConfigServer[] = [];

afterAll(async () => {
  await Promise.all(servers.map((server) => server.close()));
});

describe("roster pilot capability probe is fail-closed", () => {
  it("classifier accepts only the full on/off pair and rejects every invalid projection", () => {
    expect(
      classifyRosterPilotDeployment({
        product: {
          revision: 1,
          presentation: "standard",
          enabled: ["admission.roster", "attempt.single_device"],
        },
      }),
    ).toBe("enabled");
    expect(
      classifyRosterPilotDeployment({
        product: {
          revision: 1,
          presentation: "minimal",
          enabled: ["admission.account"],
        },
      }),
    ).toBe("disabled");

    expect(() =>
      classifyRosterPilotDeployment({
        product: {
          revision: 1,
          presentation: "standard",
          enabled: ["admission.roster"],
        },
      }),
    ).toThrow(/enabled together/);
    expect(() => classifyRosterPilotDeployment({})).toThrow(/product/);
    expect(() =>
      classifyRosterPilotDeployment({
        product: { revision: 2, presentation: "standard", enabled: [] },
      }),
    ).toThrow(/revision/);
    expect(() =>
      classifyRosterPilotDeployment({
        product: { revision: 1, presentation: "other", enabled: [] },
      }),
    ).toThrow(/presentation/);
    expect(() =>
      classifyRosterPilotDeployment({
        product: { revision: 1, presentation: "standard", enabled: "nope" },
      }),
    ).toThrow(/string array/);
  });

  it("probe throws on probe failure/non-2xx/invalid JSON/contract violations, and returns false only for a verified disabled pair", async () => {
    const request = fetchRequestContext();
    const enabled = await startConfigServer("enabled");
    const disabled = await startConfigServer("disabled");
    const halfPair = await startConfigServer("half-pair");
    const notJson = await startConfigServer("not-json");
    const failing = await startConfigServer("error");
    servers.push(enabled, disabled, halfPair, notJson, failing);

    await expect(rosterPilotEnabled(request, enabled.baseUrl)).resolves.toBe(
      true,
    );
    await expect(rosterPilotEnabled(request, disabled.baseUrl)).resolves.toBe(
      false,
    );

    await expect(rosterPilotEnabled(request, failing.baseUrl)).rejects.toThrow(
      /expected 200, got 503/,
    );
    await expect(rosterPilotEnabled(request, notJson.baseUrl)).rejects.toThrow(
      /invalid JSON/,
    );
    await expect(rosterPilotEnabled(request, halfPair.baseUrl)).rejects.toThrow(
      /enabled together/,
    );

    // Network failure: an unreachable loopback port must throw, not skip.
    await expect(
      rosterPilotEnabled(request, "http://127.0.0.1:1"),
    ).rejects.toThrow(/probe failed/);
  });
});
