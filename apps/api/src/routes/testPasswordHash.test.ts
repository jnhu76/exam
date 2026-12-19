import { afterEach, describe, expect, it, vi } from "vitest";
import * as authPassword from "@exam/auth/password";
import { hashTestPasswordCached } from "./testHelpers.js";

const { verifyPassword } = authPassword;

describe("hashTestPasswordCached", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns the identical hash for the same plaintext, so one Argon2id computation serves every caller", async () => {
    const first = await hashTestPasswordCached("password123");
    const second = await hashTestPasswordCached("password123");
    // Argon2id draws a fresh random salt per computation, so two computations
    // can never yield the same string: identity proves reuse. The reused
    // value must still be a real hash, verified with the production
    // verifier — no mock anywhere in the reuse proof.
    expect(second).toBe(first);
    await expect(verifyPassword("password123", second)).resolves.toBe(true);
  });

  it("returns a real argon2id hash that verifies against its plaintext", async () => {
    const hash = await hashTestPasswordCached("candidate123");
    expect(hash).toMatch(/^\$argon2id\$/);
    await expect(verifyPassword("candidate123", hash)).resolves.toBe(true);
    await expect(verifyPassword("wrong-password", hash)).resolves.toBe(false);
  });

  it("keeps an independent valid hash per plaintext", async () => {
    const [admin, fixture] = await Promise.all([
      hashTestPasswordCached("admin123"),
      hashTestPasswordCached("fixture-role-user-password"),
    ]);
    expect(admin).not.toBe(fixture);
    await expect(verifyPassword("admin123", admin)).resolves.toBe(true);
    await expect(
      verifyPassword("fixture-role-user-password", fixture),
    ).resolves.toBe(true);
  });

  it("shares one computation between concurrent callers", async () => {
    const plaintext = "concurrent-fixture-password";
    const [first, second] = await Promise.all([
      hashTestPasswordCached(plaintext),
      hashTestPasswordCached(plaintext),
    ]);
    expect(second).toBe(first);
    await expect(verifyPassword(plaintext, first)).resolves.toBe(true);
  });

  it("evicts a rejected computation instead of serving the failure again", async () => {
    const plaintext = "fixture-password-after-failure";
    vi.spyOn(authPassword, "hashPassword").mockRejectedValueOnce(
      new Error("argon2 unavailable"),
    );
    await expect(hashTestPasswordCached(plaintext)).rejects.toThrow(
      "argon2 unavailable",
    );
    const hash = await hashTestPasswordCached(plaintext);
    await expect(verifyPassword(plaintext, hash)).resolves.toBe(true);
  });
});
