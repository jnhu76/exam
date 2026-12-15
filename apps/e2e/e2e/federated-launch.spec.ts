import { test, expect } from "@playwright/test";
import {
  federatedPilotEnabled,
  submitExam,
  waitForSaveSaved,
} from "../lib/flow";
import {
  seedFederatedLaunchFixture,
  signFixtureLaunchGrant,
} from "../lib/federated";

/**
 * #645 C4.10 — Mode D federated launch, MAIN PATH only (ADR-031 D7
 * :1247-1252, D14; P10).
 *
 * What only a real browser can prove here: the upstream-style entry URL
 * `/launch#grant=<grant>` is consumed and the credential-bearing fragment is
 * wiped from the address bar BEFORE the network outcome, the launch performs
 * a FULL-PAGE navigation into THIS exam's start page (the response `examId`
 * is the only navigation anchor), the resulting session drives start →
 * answer → save → submit → the no-self-service result, the candidate's
 * logout lands on /admission/ended, and after submission (no in-flight
 * attempt) a freshly minted grant for the same (issuer, subject, exam)
 * re-launches into a new session, while replaying that same consumed grant
 * renders the ONE opaque failure copy without navigating (D4.2 :1026-1030).
 *
 * Deployment shape: `scripts/e2e/run.sh` is the E2E env authority. The pilot
 * lane appends admission.roster,attempt.single_device,admission.provisional,admission.federated
 * (plus E2E_FEDERATION_AUDIENCE, D3.1 :868-869) and runs with
 * E2E_PILOT_LANE=1 (any skip fails). The default/CI Standard lane (no
 * append) SKIPS only after the fail-closed public-config probe proves
 * `admission.federated` is off.
 *
 * NOT covered here (API/PostgreSQL evidence only, by P10): the in-flight
 * attempt re-launch 401 and the D7.1 offline recovery handoff.
 */

const BASE_URL = process.env.E2E_BASE_URL ?? "http://localhost:3000";

/** zh-CN auth.federatedLaunch.grantInvalid — the ONE opaque 401 copy (D4.2). */
const LAUNCH_GRANT_INVALID_COPY =
  "启动链接无效或已过期，请回到发起系统重新进入";

type MarkerWindow = Window & { __federatedLaunchMarker?: boolean };

test.describe("federated launch main path (#645 C4.10)", () => {
  test("upstream grant launches through /launch#grant=, takes, submits, logs out, and re-launches after submission", async ({
    page,
    request,
    browser,
  }) => {
    test.setTimeout(240_000);
    if (!(await federatedPilotEnabled(request))) {
      test.skip(
        true,
        "verified: the deployment public config explicitly disables admission.federated (default lane); the pilot lane appends it and skips nothing",
      );
      return;
    }

    const unique = `federated-${Date.now()}`;
    // Non-UI preparation: exam + issuer + binding + E0 identity + enrollment,
    // all through the real admin commands. The grants themselves are signed
    // test-side with the fixture's private key (D4.1 wire format).
    const fixture = await seedFederatedLaunchFixture(request, unique);

    const context = await browser.newContext();
    try {
      const candidatePage = await context.newPage();

      // Hold the marker until the launch request is ON the wire, then prove
      // the post-launch navigation is a FULL document load (the session
      // arrived as a cookie; the exam shell's AuthProvider restores it on a
      // fresh document load, not an in-SPA route change).
      await candidatePage.route("**/api/federation/launch", async (route) => {
        await candidatePage.evaluate(() => {
          (window as MarkerWindow).__federatedLaunchMarker = true;
        });
        await route.continue();
      });

      // 1. Fragment entry: the grant-bearing URL is never sent to the server
      // and is wiped from the address bar before the network outcome.
      const grant = signFixtureLaunchGrant(fixture);
      await candidatePage.goto(
        `${BASE_URL}/launch#grant=${encodeURIComponent(grant)}`,
      );
      await expect.poll(() => new URL(candidatePage.url()).hash).toBe("");
      await expect
        .poll(() => new URL(candidatePage.url()).searchParams.get("grant"))
        .toBeNull();

      // 2. The public page lands on THIS exam's start page.
      await candidatePage.waitForURL(
        new RegExp(`/exam/${fixture.examId}/start$`),
        { timeout: 20_000 },
      );
      expect(
        await candidatePage.evaluate(
          () => (window as MarkerWindow).__federatedLaunchMarker ?? false,
        ),
      ).toBe(false);
      await expect(
        candidatePage.getByRole("heading", { name: fixture.examTitle }),
      ).toBeVisible();

      // 3. Start, answer, save.
      await candidatePage.getByTestId("exam-start-btn").click();
      await candidatePage.waitForURL(/\/exam\/[^/]+\/take$/, {
        timeout: 45_000,
      });
      await candidatePage.getByTestId("take-question-section").waitFor({
        state: "visible",
      });
      await candidatePage.getByTestId("true-false-true").check();
      await waitForSaveSaved(candidatePage);

      // 4. Submit — an account-less candidate sees the Q8-a confirmation.
      await submitExam(candidatePage);
      await expect(
        candidatePage.getByTestId("result-no-self-service"),
      ).toBeVisible({ timeout: 20_000 });

      // 5. Logout from the exam shell ends the federated session on the
      // dedicated end state, never the account login form.
      await candidatePage.getByRole("button", { name: "账号菜单" }).click();
      await candidatePage.getByRole("menuitem", { name: "退出登录" }).click();
      await candidatePage.waitForURL("**/admission/ended", {
        timeout: 20_000,
      });
      await expect(
        candidatePage.getByRole("heading", { name: "考试会话已结束" }),
      ).toBeVisible();

      // 6. Re-launch leg: the submitted attempt is no longer in flight, so a
      // fresh grant for the same (issuer, subject, exam) mints a NEW session
      // and re-enters the exam (D7 gate row 1 supersedes; D7.1 recovery is
      // only for in-flight attempts). Replaying the SAME grant afterwards
      // stays inside the browser: the consumed jti arbitrates to the ONE
      // opaque 401 failure copy even with the fresh session cookie present
      // (never the cookie-conflict 409), so no second session exists.
      const reLaunchGrant = signFixtureLaunchGrant(fixture);
      const reLaunchContext = await browser.newContext();
      try {
        const reLaunchPage = await reLaunchContext.newPage();
        await reLaunchPage.goto(
          `${BASE_URL}/launch#grant=${encodeURIComponent(reLaunchGrant)}`,
        );
        await expect.poll(() => new URL(reLaunchPage.url()).hash).toBe("");
        await reLaunchPage.waitForURL(
          new RegExp(`/exam/${fixture.examId}/start$`),
          { timeout: 20_000 },
        );
        await expect(
          reLaunchPage.getByRole("heading", { name: fixture.examTitle }),
        ).toBeVisible();

        // Same grant, second time: the controlled error page shows exactly
        // the pinned copy (D4.2 :1026-1030) — the fragment is still wiped,
        // the page never navigates, and the exact match proves no replay
        // detail leaks into the wire copy.
        await reLaunchPage.goto(
          `${BASE_URL}/launch#grant=${encodeURIComponent(reLaunchGrant)}`,
        );
        await expect.poll(() => new URL(reLaunchPage.url()).hash).toBe("");
        await expect(reLaunchPage.getByRole("alert")).toHaveText(
          LAUNCH_GRANT_INVALID_COPY,
        );
        await expect(reLaunchPage).toHaveURL(/\/launch$/);
      } finally {
        await reLaunchContext.close();
      }
    } finally {
      await context.close();
    }
  });
});
