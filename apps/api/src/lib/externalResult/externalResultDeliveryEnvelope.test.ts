import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * ADR-031 D14 (EXTERNAL_RESULT_DELIVERY envelope row, :2095, #587).
 *
 * The delivery envelope is the background loop's batch convergence queries
 * plus one bounded-timeout outbound request per delivery; it explicitly
 * excludes ANY shared cost with the candidate request path — including the
 * Argon2/password mechanism, which belongs to ACCOUNT_LOGIN alone. The
 * module-boundary half of that exclusion (external-result code never
 * entering the candidate request path) is statically guarded by
 * EXTERNAL_RESULT_ISOLATION; this file pins only the Argon2 face over the
 * delivery chain: the Pull route, the externalResult lib's production
 * modules and the delivery loop plugin.
 *
 * Like the admission envelopes, this is a deterministic CI assertion; the
 * delivery latency measurement is recorded outside CI, not frozen as a
 * wall-clock threshold.
 */

const CHAIN_FILES = [
  "../../routes/integrationResults.ts",
  "./convergenceScan.ts",
  "./externalResultProjection.ts",
  "./externalResultWebhookClient.ts",
  "./integrationIssuerAuth.ts",
  "./webhookJws.ts",
  "../../plugins/externalResultLoop.ts",
];

describe("EXTERNAL_RESULT_DELIVERY envelope (ADR-031 D14 :2095, #587)", () => {
  it("keeps the external-result delivery chain off the Argon2/password path", () => {
    for (const relative of CHAIN_FILES) {
      const file = fileURLToPath(new URL(relative, import.meta.url));
      expect(
        existsSync(file),
        `${relative} must exist — the external-result delivery chain files are the envelope's subject`,
      ).toBe(true);
      const source = readFileSync(file, "utf8");
      expect(
        source,
        `${relative} must not import the argon2 package`,
      ).not.toMatch(/from\s+["'][^"']*argon2[^"']*["']/i);
      expect(
        source,
        `${relative} must not require the argon2 package`,
      ).not.toMatch(/require\(\s*["'][^"']*argon2[^"']*["']\s*\)/i);
      expect(source, `${relative} must not call argon2`).not.toMatch(
        /\bargon2\s*[.(]/i,
      );
      expect(
        source,
        `${relative} must not import the password mechanism`,
      ).not.toMatch(/@exam\/auth\/password/);
    }
  });
});
