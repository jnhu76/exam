import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, describe, expect, it } from "vitest";
import type { APIRequestContext } from "@playwright/test";

/**
 * The provisional-admission pilot probe is FAIL-CLOSED (C3.3, ADR-031 D11.1):
 *
 * The default Standard lane may skip the provisional spec ONLY after a
 * successful 200 public-config response that matches the contract and
 * explicitly shows `admission.provisional` disabled. A failed request,
 * non-2xx, invalid JSON or out-of-contract projection must THROW (the spec
 * then fails instead of skipping). The pilot lane appends all three
 * capabilities, so the probe returns true there and the guard reporter
 * forbids skips.
 *
 * `admission.provisional` is independently appendable (ADR-031 D11.1), so its
 * classifier is NOT coupled to the roster pair: a valid projection with the
 * roster pair but without provisional is a real "disabled" deployment.
 *
 * RED-PHASE NOTE: `flow.ts` does not export these functions yet. The module
 * is imported as a namespace and the missing export is asserted, so the red
 * run fails with a missing-contract assertion rather than an export-binding
 * error.
 */
type ProvisionalDeploymentState = "enabled" | "disabled";
type ClassifyProvisionalDeployment = (
  body: unknown,
) => ProvisionalDeploymentState;
type ProvisionalPilotEnabled = (
  request: APIRequestContext,
  baseUrl?: string,
) => Promise<boolean>;

async function requireProvisionalProbe(): Promise<{
  classifyProvisionalDeployment: ClassifyProvisionalDeployment;
  provisionalPilotEnabled: ProvisionalPilotEnabled;
}> {
  const flow = (await import("./flow")) as Record<string, unknown>;
  expect(
    flow.classifyProvisionalDeployment,
    "lib/flow.ts must export classifyProvisionalDeployment",
  ).toBeTypeOf("function");
  expect(
    flow.provisionalPilotEnabled,
    "lib/flow.ts must export provisionalPilotEnabled",
  ).toBeTypeOf("function");
  return flow as unknown as {
    classifyProvisionalDeployment: ClassifyProvisionalDeployment;
    provisionalPilotEnabled: ProvisionalPilotEnabled;
  };
}

interface ConfigServer {
  baseUrl: string;
  close: () => Promise<void>;
}

type ConfigMode =
  | "enabled"
  | "disabled"
  | "half-roster-pair"
  | "not-json"
  | "error";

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
              "admission.provisional",
              "question.true_false",
            ],
          },
        }),
      );
      return;
    }
    if (mode === "half-roster-pair") {
      // An impossible projection from the real resolver, used only to prove
      // the provisional classifier judges its OWN capability (the roster
      // pair is not this probe's concern).
      res.end(
        JSON.stringify({
          product: {
            revision: 1,
            presentation: "standard",
            enabled: ["admission.roster"],
          },
        }),
      );
      return;
    }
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

describe("provisional pilot capability probe is fail-closed", () => {
  it("classifier accepts a valid provisional projection and rejects invalid contract shapes", async () => {
    const { classifyProvisionalDeployment } = await requireProvisionalProbe();

    expect(
      classifyProvisionalDeployment({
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
    ).toBe("enabled");

    // A valid deployment without the provisional commitment: disabled, and
    // NOT an error (provisional is independent of the roster pair).
    expect(
      classifyProvisionalDeployment({
        product: {
          revision: 1,
          presentation: "minimal",
          enabled: ["admission.account"],
        },
      }),
    ).toBe("disabled");

    expect(() => classifyProvisionalDeployment({})).toThrow(/product/);
    expect(() =>
      classifyProvisionalDeployment({
        product: { revision: 2, presentation: "standard", enabled: [] },
      }),
    ).toThrow(/revision/);
    expect(() =>
      classifyProvisionalDeployment({
        product: { revision: 1, presentation: "other", enabled: [] },
      }),
    ).toThrow(/presentation/);
    expect(() =>
      classifyProvisionalDeployment({
        product: { revision: 1, presentation: "standard", enabled: "nope" },
      }),
    ).toThrow(/string array/);
  });

  it("probe throws on probe failure/non-2xx/invalid JSON and returns false only for a verified disabled projection", async () => {
    const { provisionalPilotEnabled } = await requireProvisionalProbe();
    const request = fetchRequestContext();
    const enabled = await startConfigServer("enabled");
    const disabled = await startConfigServer("disabled");
    const halfPair = await startConfigServer("half-roster-pair");
    const notJson = await startConfigServer("not-json");
    const failing = await startConfigServer("error");
    servers.push(enabled, disabled, halfPair, notJson, failing);

    await expect(
      provisionalPilotEnabled(request, enabled.baseUrl),
    ).resolves.toBe(true);
    await expect(
      provisionalPilotEnabled(request, disabled.baseUrl),
    ).resolves.toBe(false);
    // The probe judges only the provisional capability; a half roster pair
    // is the roster probe's contract violation, not a skip reason here.
    await expect(
      provisionalPilotEnabled(request, halfPair.baseUrl),
    ).resolves.toBe(false);

    await expect(
      provisionalPilotEnabled(request, failing.baseUrl),
    ).rejects.toThrow(/expected 200, got 503/);
    await expect(
      provisionalPilotEnabled(request, notJson.baseUrl),
    ).rejects.toThrow(/invalid JSON/);
    await expect(
      provisionalPilotEnabled(request, "http://127.0.0.1:1"),
    ).rejects.toThrow(/probe failed/);
  });
});
