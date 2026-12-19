/**
 * Observability-contract anchor guard (#1109 D2 + closeout).
 *
 * The contract's auth-surface sections anchor behavior to SYMBOL NAMES and
 * EXACT LOG MESSAGE TEXT, never to source line numbers (the #1109 audit cost
 * half of its effort to line anchors that had drifted after #1032). This
 * test pins both drift directions:
 *
 *   doc ↔ source: every log message the contract cites must exist verbatim
 *                 in the named source file AND stay cited verbatim in the
 *                 contract — a source rename breaks THIS test instead of
 *                 silently orphaning the contract, and a doc edit cannot
 *                 silently drop or ellipsize a citation;
 *   doc shape:     auth.ts must never be cited with a line-number anchor
 *                 anywhere in the document, and the DB timeout budget
 *                 section must keep citing the live env leaf names.
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { errorMessages } from "@exam/contracts";

const REPO_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../..",
);
const DOC_PATH = join(REPO_ROOT, "docs/contracts/observability.md");

/** Contract-cited log messages and the source files that own them. */
const ANCHORED_LOG_MESSAGES: ReadonlyArray<{
  file: string;
  messages: readonly string[];
}> = [
  {
    file: "apps/api/src/plugins/auth.ts",
    messages: [
      "Database error during authentication",
      "authenticate: assignment authority loader threw — fail closed",
      "authenticate: assignment authority resolution failed — fail closed",
      "authenticate: no active assignment authority — deny login",
      "Database error during admission-session authentication",
      "Database error during admission-session continuity resolution",
      "Database error during candidate profile resolution",
    ],
  },
  {
    file: "apps/api/src/routes/auth.ts",
    messages: [
      "Database error during login credential resolution",
      "logout: epoch revocation failed — failing closed with 503",
      "logout: admission-session revocation failed — failing closed with 503",
    ],
  },
];

/** Contract-cited error codes: they must exist in the machine registry. */
const ANCHORED_ERROR_CODES = [
  "AUTH_REQUIRED",
  "AUTH_INVALID_CREDENTIALS",
  "PERMISSION_DENIED",
  "AUTH_REGISTER_DISABLED",
  "CSRF_ORIGIN_REJECTED",
  "RATE_LIMITED",
  "INTERNAL_ERROR",
  "AUTHZ_UNAVAILABLE",
] as const;

/** Contract-cited DB budget env leaves: they must exist in the settings authority. */
const ANCHORED_DB_BUDGET_LEAVES = [
  "DB_CONNECT_TIMEOUT_MS",
  "DB_STATEMENT_TIMEOUT_MS",
  "DB_QUERY_DEADLINE_MS",
] as const;

function readDoc(): string {
  return readFileSync(DOC_PATH, "utf8");
}

describe("observability contract anchors (#1109)", () => {
  it("anchors every cited auth log message to a live source string (doc ↔ source)", () => {
    const doc = readDoc();
    for (const { file, messages } of ANCHORED_LOG_MESSAGES) {
      const source = readFileSync(join(REPO_ROOT, file), "utf8");
      for (const message of messages) {
        expect(
          source.includes(message),
          `${file} no longer contains the contract-anchored log message: ${message}`,
        ).toBe(true);
        expect(
          doc.includes(message),
          `observability.md no longer cites the anchored log message verbatim: ${message}`,
        ).toBe(true);
      }
    }
  });

  it("cites only error codes that exist in the machine registry", () => {
    const doc = readDoc();
    for (const code of ANCHORED_ERROR_CODES) {
      expect(
        Object.hasOwn(errorMessages, code),
        `contract cites code ${code} but the registry does not define it`,
      ).toBe(true);
      expect(
        doc.includes(code),
        `contract must cite ${code}; it is absent from observability.md`,
      ).toBe(true);
    }
  });

  it("never cites auth.ts with a fragile line-number anchor", () => {
    const doc = readDoc();
    // The #1032 four-boundary refactor orphaned every auth.ts:<line> anchor
    // in the document (D2). Line anchors for auth.ts are banned outright;
    // other files keep their references (out of #1109's scope).
    const matches = doc.match(/auth\.ts:\d/g) ?? [];
    expect(
      matches,
      `fragile auth.ts line anchors found: ${matches.join(", ")}`,
    ).toEqual([]);
  });

  it("cites the DB timeout budget leaves that exist in the settings authority", () => {
    const doc = readDoc();
    const settings = readFileSync(
      join(REPO_ROOT, "apps/api/src/config/settings.ts"),
      "utf8",
    );
    for (const leaf of ANCHORED_DB_BUDGET_LEAVES) {
      expect(
        settings.includes(leaf),
        `settings.ts does not define the contract-cited budget leaf ${leaf}`,
      ).toBe(true);
      expect(
        doc.includes(leaf),
        `observability.md must document the budget leaf ${leaf}`,
      ).toBe(true);
    }
  });
});
