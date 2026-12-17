import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * ADR-031 D14 (ROSTER_ADMISSION envelope row, :2092, #587).
 *
 * ROSTER_ADMISSION is a regression-comparison row only: the ADR does not
 * re-freeze its numbers. What the envelope table does pin is the
 * password-envelope split (ADR-030: roster credentials are high-entropy
 * tokens digested with SHA-256, so the Argon2 CPU envelope belongs to
 * ACCOUNT_LOGIN alone) — the roster admission chain (issue → redeem →
 * session write path and its repositories) must never touch the
 * Argon2/password mechanism.
 *
 * Like the Mode C envelope, the p50/p95 regression comparison is a real
 * PostgreSQL exercise recorded outside CI; this file only makes the
 * deterministic source-scan assertion. The scan tolerates prose mentions:
 * the WHY comment in admissionCredentialRepo names the split without
 * importing or calling the mechanism.
 */

const CHAIN_FILES = [
  "../admissionRoster.ts",
  "../admissionRedemption.ts",
  "../../../../../packages/db/src/repository/admissionCredentialRepo.ts",
  "../../../../../packages/db/src/repository/admissionSessionRepo.ts",
  "../../../../../packages/db/src/repository/examRosterRepo.ts",
  "../../../../../packages/db/src/repository/candidateRepo.ts",
  "../../../../../packages/db/src/repository/enrollmentRepo.ts",
];

describe("ROSTER_ADMISSION envelope (ADR-031 D14 :2092, #587)", () => {
  it("keeps the roster admission chain off the Argon2/password path", () => {
    for (const relative of CHAIN_FILES) {
      const file = fileURLToPath(new URL(relative, import.meta.url));
      expect(
        existsSync(file),
        `${relative} must exist — the roster admission chain files are the envelope's subject`,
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
