import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { SUPPORTED_PRODUCT_CAPABILITIES } from "@exam/domain";

/**
 * AGENTS.md §4 makes docs/status/implementation-status.md the authority for
 * "current implementation status". ADR-031 D11.1 registered
 * `integration.external_result` into the closed @exam/domain catalog, and the
 * capability table in that document is the human-facing mirror of
 * `SUPPORTED_PRODUCT_CAPABILITIES`. The mirror is exact: one backticked
 * capability id per data row, same rows, same order.
 *
 * INVARIANT: the document sequence equals the catalog sequence — not merely
 * the same set. Order equality is what turns "add a capability to the
 * catalog" and "reorder the catalog" into review-visible document edits in
 * the same commit; a set comparison would silently tolerate a stale row
 * order. This complements the catalog-to-production oracles in
 * capabilityEvidence.test.ts, which pin what a capability *means*; this file
 * pins that the status document *reports* the same catalog.
 */

const IMPLEMENTATION_STATUS_DOC = fileURLToPath(
  new URL("../../../../docs/status/implementation-status.md", import.meta.url),
);

function documentedCapabilityIds(markdown: string): string[] {
  const lines = markdown.split("\n");
  const headerIndex = lines.findIndex((line) =>
    line.startsWith("| Capability |"),
  );
  expect(
    headerIndex,
    "implementation-status.md must contain the capability table (a `| Capability |` header row)",
  ).toBeGreaterThanOrEqual(0);

  const ids: string[] = [];
  for (const line of lines.slice(headerIndex + 1)) {
    if (!line.startsWith("|")) break;
    // Data rows start with the backticked capability id; the separator row
    // (`| --- | ... |`) and any header text are not id rows.
    const firstCell = line.split("|")[1]?.trim() ?? "";
    if (firstCell.startsWith("`") && firstCell.endsWith("`")) {
      ids.push(firstCell.slice(1, -1));
    }
  }
  return ids;
}

describe("implementation-status capability table mirrors the product capability catalog", () => {
  it("lists exactly the supported capabilities, in catalog order", () => {
    expect(
      existsSync(IMPLEMENTATION_STATUS_DOC),
      "docs/status/implementation-status.md must exist — it is the current-implementation-status authority (AGENTS.md §4)",
    ).toBe(true);

    const markdown = readFileSync(IMPLEMENTATION_STATUS_DOC, "utf8");
    expect(documentedCapabilityIds(markdown)).toEqual([
      ...SUPPORTED_PRODUCT_CAPABILITIES,
    ]);
  });
});
