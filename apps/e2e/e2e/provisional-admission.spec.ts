import { test, expect } from "@playwright/test";
import {
  provisionalPilotEnabled,
  submitExam,
  waitForSaveSaved,
} from "../lib/flow";
import { loginAsAdmin } from "../lib/login";
import { seedProvisionalExam } from "../lib/provisional";

/**
 * #645 C3.3 — Mode C provisional admission, MAIN PATH only (ADR-031 D2.3,
 * D2.4, D14; R4 keeps the browser recovery leg out of this PR).
 *
 * What only a real browser can prove here: staff issue the one-time
 * provisional ticket from the real /admin/exams/:id/admission console, the
 * anonymous /admission/redeem page prefills from `#code=` and wipes the
 * fragment from the address bar, redemption performs a FULL-PAGE navigation
 * into the exam (not an in-SPA route change), and the resulting session
 * drives start → answer → save → submit → the no-self-service result, then
 * the candidate's own logout lands on /admission/ended instead of the
 * account login form.
 *
 * Deployment shape: `scripts/e2e/run.sh` is the E2E env authority. The pilot
 * lane appends admission.roster,attempt.single_device,admission.provisional
 * and runs with E2E_PILOT_LANE=1 (any skip fails). The default/CI Standard
 * lane (no append) SKIPS only after the fail-closed public-config probe
 * proves `admission.provisional` is off.
 *
 * NOT covered here (API/PostgreSQL evidence only, by R4): the consumed-ticket
 * recovery request, staff approval and claim.
 */

const BASE_URL = process.env.E2E_BASE_URL ?? "http://localhost:3000";

type MarkerWindow = Window & { __provisionalRedeemMarker?: boolean };

test.describe("provisional admission main path (#645 C3.3)", () => {
  test("staff-issued provisional ticket redeems through /admission/redeem, takes, submits and logs out to /admission/ended", async ({
    page,
    request,
    browser,
  }) => {
    test.setTimeout(180_000);
    if (!(await provisionalPilotEnabled(request))) {
      test.skip(
        true,
        "verified: the deployment public config explicitly disables admission.provisional (default lane); the pilot lane appends it and skips nothing",
      );
      return;
    }

    const unique = `provisional-${Date.now()}`;
    // Non-UI preparation: a published exam without requireRosterAdmission
    // (D2.3). The ticket itself is issued through the console UI below.
    const seeded = await seedProvisionalExam(request, unique);

    await loginAsAdmin(page);
    await page.goto(`${BASE_URL}/admin/exams/${seeded.examId}/admission`);
    const issueSection = page.getByTestId("admission-provisional-section");
    await issueSection.waitFor({ state: "visible" });
    await issueSection.getByRole("button", { name: "签发临时票据" }).click();

    const issuedCode = page.getByTestId("admission-issued-token");
    await expect(issuedCode).toBeVisible();
    const credential = (await issuedCode.textContent())?.trim() ?? "";
    expect(credential.length).toBeGreaterThan(0);
    await page.getByRole("button", { name: "完成" }).click();

    const context = await browser.newContext();
    try {
      const candidatePage = await context.newPage();

      // 1. Fragment entry: the credential-bearing URL is never sent to the
      // server and is wiped from the address bar immediately after prefill.
      await candidatePage.goto(
        `${BASE_URL}/admission/redeem#code=${encodeURIComponent(credential)}`,
      );
      const codeInput = candidatePage.getByLabel("准考凭证码");
      await expect(codeInput).toHaveValue(credential);
      await expect.poll(() => new URL(candidatePage.url()).hash).toBe("");
      await expect
        .poll(() => new URL(candidatePage.url()).searchParams.get("code"))
        .toBeNull();

      // Proves the redemption's navigation is a FULL document load, not an
      // in-SPA route change that would keep the anonymous shell's user:null.
      await candidatePage.evaluate(() => {
        (window as MarkerWindow).__provisionalRedeemMarker = true;
      });
      await candidatePage.getByRole("button", { name: "兑换并入场" }).click();

      // 2. The public page lands on THIS exam's start page.
      await candidatePage.waitForURL(
        new RegExp(`/exam/${seeded.examId}/start$`),
        { timeout: 20_000 },
      );
      expect(
        await candidatePage.evaluate(
          () => (window as MarkerWindow).__provisionalRedeemMarker ?? false,
        ),
      ).toBe(false);
      await expect(
        candidatePage.getByRole("heading", { name: seeded.examTitle }),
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

      // 5. Logout from the exam shell ends the credential session on the
      // dedicated end state, never the account login form.
      await candidatePage.getByRole("button", { name: "账号菜单" }).click();
      await candidatePage.getByRole("menuitem", { name: "退出登录" }).click();
      await candidatePage.waitForURL("**/admission/ended", {
        timeout: 20_000,
      });
      await expect(
        candidatePage.getByRole("heading", { name: "考试会话已结束" }),
      ).toBeVisible();
    } finally {
      await context.close();
    }
  });
});
