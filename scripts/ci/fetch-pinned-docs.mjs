#!/usr/bin/env node
/**
 * Fetch the documentation pins declared by docs-site/shared/version.mjs.
 *
 * A shallow checkout silently drops a pin as master advances, which fails
 * docs:build for changes unrelated to the pins. This script fetches both
 * pins by SHA so the check never depends on the shallow boundary. The pins
 * are read from their single authority (docs-site/shared/version.mjs), not
 * duplicated in CI.
 *
 * The CI checkout uses `persist-credentials: false`, so this one fetch
 * authenticates with the job-scoped token from the environment instead of
 * persisting it in the git config. The token is never written to stdout or
 * stderr by this script; the runner masks it if git echoes the URL on error.
 *
 * Usage:
 *   GITHUB_REPOSITORY=owner/repo GITHUB_TOKEN=... \
 *     node scripts/ci/fetch-pinned-docs.mjs
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const PINS = ["PRODUCT_SHA", "DOCS_SHA"];
const versionFile = new URL(
  "../../docs-site/shared/version.mjs",
  import.meta.url,
);
const source = readFileSync(versionFile, "utf8");

const shas = PINS.map((name) => {
  const match = source.match(
    new RegExp(`^export const ${name} = "([0-9a-f]+)";$`, "m"),
  );
  if (!match) {
    throw new Error(`Missing ${name} in docs-site/shared/version.mjs`);
  }
  return match[1];
});

const repository = process.env.GITHUB_REPOSITORY;
const token = process.env.GITHUB_TOKEN;
if (!repository || !token) {
  throw new Error("Missing GITHUB_REPOSITORY or GITHUB_TOKEN");
}

try {
  execFileSync(
    "git",
    [
      "fetch",
      "--no-tags",
      "--depth=1",
      `https://x-access-token:${token}@github.com/${repository}.git`,
      ...shas,
    ],
    { stdio: "inherit" },
  );
} catch (error) {
  // Do not rethrow the execFile error: its message contains the command,
  // including the token URL. Git's own stderr is inherited and the runner
  // masks the token there.
  throw new Error(
    `git fetch for the pinned documentation commits failed (status ${
      error.status ?? "unknown"
    })`,
  );
}
