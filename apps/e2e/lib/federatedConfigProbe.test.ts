import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, describe, expect, it } from "vitest";
import type { APIRequestContext } from "@playwright/test";
import { classifyFederatedDeployment, federatedPilotEnabled } from "./flow";

/**
 * The federated-launch pilot probe is FAIL-CLOSED (#645 C4.10, ADR-031
 * D11.1 / D14, P10):
 *
 * The default Standard lane may skip the federated-launch spec ONLY after a
 * successful 200 public-config response that matches the contract and
 * explicitly shows `admission.federated` disabled. A failed request, non-2xx,
 * invalid JSON or out-of-contract projection must THROW (the spec then fails
 * instead of skipping). The pilot lane appends all FOUR capabilities, so the
 * probe returns true there and the guard reporter forbids skips.
 *
 * `admission.federated` is independently appendable (ADR-031 D11.1), so its
 * classifier is NOT coupled to the roster pair or to the provisional
 * capability: a valid projection with the first three pilot capabilities but
 * without federated is a real "disabled" deployment (the default lane), not
 * an error.
 */

interface ConfigServer {
  baseUrl: string;
  close: () => Promise<void>;
}

type ConfigMode = "enabled" | "disabled" | "not-json" | "error";

function projectionResponse(enabled: string[]): string {
  return JSON.stringify({
    product: {
      revision: 1,
      presentation: "standard",
      enabled,
    },
  });
}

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
      // Pilot lane after C4.10: all four pilot capabilities appended.
      res.end(
        projectionResponse([
          "admission.roster",
          "attempt.single_device",
          "admission.provisional",
          "admission.federated",
        ]),
      );
      return;
    }
    // Default lane after C4.10: the first three pilot capabilities without
    // the federated commitment — a verified negative, the ONLY skip state.
    res.end(
      projectionResponse([
        "admission.roster",
        "attempt.single_device",
        "admission.provisional",
      ]),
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
 * the probe consumes (`get` → `{ok, status, text, json}`); only the
 * transport is adapted, the probe logic in lib/flow is the code under test.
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

describe("federated pilot capability probe is fail-closed", () => {
  it("classifier accepts a valid federated projection and rejects invalid contract shapes", () => {
    expect(
      classifyFederatedDeployment({
        product: {
          revision: 1,
          presentation: "standard",
          enabled: [
            "admission.roster",
            "attempt.single_device",
            "admission.provisional",
            "admission.federated",
          ],
        },
      }),
    ).toBe("enabled");

    // A valid deployment without the federated commitment: disabled, and
    // NOT an error (federated is independent of the roster pair and of the
    // provisional capability).
    expect(
      classifyFederatedDeployment({
        product: {
          revision: 1,
          presentation: "standard",
          enabled: [
            "admission.roster",
            "attempt.single_device",
            "admission.provisional",
          ],
        },
      }),
    ).toBe("disabled");

    expect(() => classifyFederatedDeployment({})).toThrow(/product/);
    expect(() =>
      classifyFederatedDeployment({
        product: { revision: 2, presentation: "standard", enabled: [] },
      }),
    ).toThrow(/revision/);
    expect(() =>
      classifyFederatedDeployment({
        product: { revision: 1, presentation: "other", enabled: [] },
      }),
    ).toThrow(/presentation/);
    expect(() =>
      classifyFederatedDeployment({
        product: { revision: 1, presentation: "standard", enabled: "nope" },
      }),
    ).toThrow(/string array/);
  });

  it("probe throws on probe failure/non-2xx/invalid JSON and returns false only for a verified disabled projection", async () => {
    const request = fetchRequestContext();
    const enabled = await startConfigServer("enabled");
    const disabled = await startConfigServer("disabled");
    const notJson = await startConfigServer("not-json");
    const failing = await startConfigServer("error");
    servers.push(enabled, disabled, notJson, failing);

    await expect(federatedPilotEnabled(request, enabled.baseUrl)).resolves.toBe(
      true,
    );
    await expect(
      federatedPilotEnabled(request, disabled.baseUrl),
    ).resolves.toBe(false);

    await expect(
      federatedPilotEnabled(request, failing.baseUrl),
    ).rejects.toThrow(/expected 200, got 503/);
    await expect(
      federatedPilotEnabled(request, notJson.baseUrl),
    ).rejects.toThrow(/invalid JSON/);
    await expect(
      federatedPilotEnabled(request, "http://127.0.0.1:1"),
    ).rejects.toThrow(/probe failed/);
  });
});
