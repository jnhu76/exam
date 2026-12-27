import { describe, expect, it } from "vitest";
import { runTestDbCleanupCli } from "./testDbCleanupCli.js";

/**
 * Exit-code contract of the guarded sweep projection (#1119 R3, INV-06):
 * the shell script is a thin `exec` of this CLI, so these codes ARE the
 * script's contract.
 *
 *   0 success (including nothing to drop)
 *   2 refusal  (unauthorized target / active run / active backends; nothing
 *              changed)
 *   1 failure  (e.g. unreachable database or failed DROP; fail closed —
 *              cleanup failure is never reported as success)
 *
 * Pure unit tests (captured sinks, no real database): the real-database
 * behavior lives in testDbCleanup.test.ts.
 */

function runWith(
  env: NodeJS.ProcessEnv,
): Promise<{ exit: number; out: string; err: string }> {
  let out = "";
  let err = "";
  return runTestDbCleanupCli(
    env,
    { write: (c) => (out += c) },
    { write: (c) => (err += c) },
  ).then((exit) => ({ exit, out, err }));
}

describe("testDbCleanupCli exit-code contract (INV-06)", () => {
  it("a refusal (non-test target) exits 2 and writes REFUSED to stderr", async () => {
    const run = await runWith({
      PATH: process.env.PATH,
      TEST_DATABASE_URL: "postgresql://exam:exam@127.0.0.1:5432/exam",
    });
    expect(run.exit).toBe(2);
    expect(run.err).toContain("REFUSED:");
    expect(run.out).toBe("");
  });

  it("an unreachable target (operational failure, not a refusal) exits 1 — never 0", async () => {
    const run = await runWith({
      PATH: process.env.PATH,
      TEST_DATABASE_URL: "postgresql://exam:exam@127.0.0.1:1/exam_test",
    });
    expect(run.exit).toBe(1);
    expect(run.err.length).toBeGreaterThan(0);
    expect(run.out).toBe("");
  });
});
