import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
// #794: governed resolution contexts — the fixture children import
// @exam/db test-infrastructure entries, so they route through the same
// fail-closed source authority as every other Vitest project.
import { workspaceSourceResolutionPlugin } from "../../../../config/workspace-resolution.mjs";
import {
  TEST_RUNTIME_ENV,
  loadSupportedTestEnvFiles,
  seedProcessEnvFromFiles,
} from "../../../../config/vitest.shared.js";

/**
 * Dedicated config for the bootstrap-lifetime CHILD vitest run (spawned by
 * bootstrap-lifetime.test.ts). Mirrors ../slotReuse/vitest.child.config.ts:
 *
 * - NO globalSetup: the child is the parent's fixture, not an independent
 *   invocation, and never acquires the run lease (in worker-database mode the
 *   OUTER run holds it).
 * - Load-time guard: throws unless BOOTSTRAP_LIFETIME_HANDOFF is non-empty
 *   AND TEST_WORKER_ID is set (only the parent orchestrator sets both), so
 *   this config can never run ordinary API tests.
 * - `test.root` + `test.include` are pinned to EXACTLY the two lifetime
 *   fixtures.
 *
 * The lifetime property under proof requires BOTH fixture files to execute
 * sequentially against the SAME worker slot: `maxWorkers: 1` gives exactly
 * that — one pool slot, one VITEST_POOL_ID, one resolved slot database.
 * With the forks pool's `isolate: true`, each file still runs in its OWN
 * worker process, which is precisely the condition the worker-slot bootstrap
 * fact must survive (it lives server-side — see @exam/db testWorkerDatabase).
 */
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const workspaceRoot = path.resolve(__dirname, "../../../..");
const apiRoot = path.resolve(__dirname, "../..");

const handoff = process.env.BOOTSTRAP_LIFETIME_HANDOFF ?? "";
const workerId = process.env.TEST_WORKER_ID ?? "";
if (handoff.trim() === "" || workerId.trim() === "") {
  throw new Error(
    "[vitest.bootstrap-lifetime.child.config] fixture-only config: it exists solely " +
      "for the bootstrap-lifetime fixtures spawned by bootstrap-lifetime.test.ts and " +
      "requires a non-empty BOOTSTRAP_LIFETIME_HANDOFF plus a dedicated TEST_WORKER_ID. " +
      "It deliberately has NO globalSetup (it never acquires the run lease), so it must " +
      "never run ordinary API tests — use the default ../../vitest.config.ts for real runs.",
  );
}

// Seed process.env from the SUPPORTED test env files so the child runner
// inherits them the same way the parent config does (only keys still
// undefined — shell exports win; #741 exact-path reads).
const fileEnv = loadSupportedTestEnvFiles(workspaceRoot);
seedProcessEnvFromFiles(fileEnv);

export default defineConfig(() => ({
  // #741: per-package implicit envDir admission is OFF (pinned by
  // scripts/check-env-surface.mjs). `as const` keeps the literal `false`
  // (vite envDir: string | false) from widening to `boolean`.
  envDir: false as const,
  plugins: [workspaceSourceResolutionPlugin()],
  test: {
    root: apiRoot,
    include: [
      "tests/bootstrapLifetime/bootstrap-lifetime.one.fixture.test.ts",
      "tests/bootstrapLifetime/bootstrap-lifetime.two.fixture.test.ts",
    ],
    exclude: ["dist/**", "node_modules/**"],
    env: {
      ...fileEnv,
      ...TEST_RUNTIME_ENV,
    },
    // The lifetime proof: both fixture files execute sequentially in ONE pool
    // slot / VITEST_POOL_ID. With forks + isolate:true they may still run in
    // distinct worker processes, so only the slot/database identity is shared.
    maxWorkers: 1,
  },
}));
