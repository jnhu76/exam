import type { Reporter, TestCase, TestResult } from "@playwright/test/reporter";

/**
 * Admission pilot lane guard (roster + single-device + provisional + federated).
 *
 * The pilot lane runs with `PRODUCT_CAPABILITIES_APPEND=admission.roster,attempt.single_device,admission.provisional,admission.federated`
 * and names the pilot specs explicitly. A skipped pilot test means the lane
 * did not actually exercise what it claims (e.g. the public-config probe
 * returned "disabled", or a spec opted out) — that must FAIL the lane, never
 * pass as a skip. This reporter collects skipped tests and terminates the
 * Playwright process with status 1 in `onEnd` (the last hook, after the list
 * reporter has printed). A thrown reporter exception is only logged by
 * Playwright and does NOT change the exit code, so the explicit exit is the
 * lane gate.
 */
export default class PilotLaneGuardReporter implements Reporter {
  private readonly skipped: string[] = [];

  onTestEnd(test: TestCase, result: TestResult): void {
    if (result.status === "skipped") {
      this.skipped.push(test.titlePath().join(" › "));
    }
  }

  onEnd(): void {
    if (this.skipped.length === 0) return;
    process.stderr.write(
      `admission pilot lane: ${this.skipped.length} expected test(s) were skipped; ` +
        "the lane must run every named pilot spec:\n" +
        this.skipped.map((title) => `  - ${title}`).join("\n") +
        "\n",
    );
    process.exit(1);
  }
}
