import { defineConfig } from "vitest/config";
import { workspaceSourceResolutionPlugin } from "../../config/workspace-resolution.mjs";

/**
 * Node unit tests for the E2E infrastructure itself (the roster and
 * provisional-admission pilot capability probes — lib/*.test.ts). Playwright
 * specs (e2e/*.spec.ts) are NOT part of this Vitest project: the include
 * pattern excludes them by design so `pnpm --filter @exam/e2e test` runs only
 * the probe suite while `playwright test` owns the browser lane. No DB, no
 * browser, no server boot.
 */
export default defineConfig({
  // #741: per-package implicit envDir admission is OFF — package-local .env*
  // files can never reach this Vitest project's process; values come from
  // the shell/CI environment only. Pinned by scripts/check-env-surface.mjs.
  envDir: false,
  // #794: workspace packages (@exam/domain, …) resolve to sources in tests,
  // same as every other Vitest project — no silent stale-dist execution.
  plugins: [workspaceSourceResolutionPlugin()],
  test: {
    environment: "node",
    include: ["lib/**/*.test.ts"],
  },
});
