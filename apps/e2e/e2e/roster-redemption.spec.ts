import { test, expect } from "@playwright/test";
import { seedExam } from "../lib/seed";
import {
  adminApiToken,
  adminPost,
  rosterPilotEnabled,
  submitExam,
  waitForSaveSaved,
} from "../lib/flow";
import { loginAsAdmin } from "../lib/login";
import { registerRosterEntry } from "../lib/roster";

/**
 * #645 C1.3 — the credential-session candidate enters through the PUBLIC
 * redemption PAGE.
 *
 * What only a real browser can prove here: staff issue the one-time code from
 * the real /admin/exams/:id/admission console, the code read off the console's
 * issue dialog is what the anonymous /admission/redeem page submits (the page
 * survives the session-restore 401 — it is an anonymous-legal surface), the
 * resulting HttpOnly admission-session cookie drives the full exam journey,
 * and the candidate's own logout lands on /admission/ended instead of the
 * account login form. Every candidate step after the code is entered —
 * redeem → start → answer → save → submit → logout — also runs through a real
 * page.
 *
 * Deployment shape: `scripts/e2e/run.sh` is the E2E env authority. The PILOT
 * lane passes PRODUCT_CAPABILITIES_APPEND=admission.roster,attempt.single_device,admission.provisional
 * and runs with E2E_PILOT_LANE=1, whose guard reporter fails the run on ANY
 * skipped test. The default/CI Standard lane (no append) SKIPS only after the
 * fail-closed public-config probe proves both capabilities are off.
 */

const BASE_URL = process.env.E2E_BASE_URL ?? "http://localhost:3000";

test.describe("roster credential redemption page (#645 C1.3)", () => {
  test("staff-issued credential redeems through /admission/redeem, takes, submits and logs out to /admission/ended", async ({
    page,
    request,
    browser,
  }) => {
    test.setTimeout(180_000);
    if (!(await rosterPilotEnabled(request))) {
      test.skip(
        true,
        "verified: the deployment public config explicitly disables both admission.roster and attempt.single_device (default lane); the pilot lane appends admission.roster, attempt.single_device and admission.provisional and skips nothing",
      );
      return;
    }

    const unique = `roster-redeem-${Date.now()}`;
    const seeded = await seedExam(request, unique, {
      questionScore: 100,
      objectiveQuestionCount: 1,
      passingScore: 0,
      totalScore: 100,
      resultPublicationMode: "manual",
      requireSingleActiveDevice: true,
    });
    const adminToken = await adminApiToken(request);
    const enable = await adminPost(
      request,
      adminToken,
      `/api/exams/${seeded.examId}/roster-admission/enable`,
    );
    expect(enable.status(), await enable.text()).toBe(200);

    const registrationKey = `${unique}-roster`;
    await registerRosterEntry(
      request,
      adminToken,
      seeded.examId,
      registrationKey,
      "Roster Redemption Candidate",
    );

    // The console has no roster-registration form and no control for the
    // roster-admission enable flag, so those prerequisites stay on the
    // production API helpers above; WHY issuance is NOT an API call: the
    // candidate must redeem the code the staff console UI itself produced, or
    // the console's one-time-token flow would have no browser evidence.
    await loginAsAdmin(page);
    await page.goto(`${BASE_URL}/admin/exams/${seeded.examId}/admission`);
    await page
      .getByTestId("admission-roster-section")
      .waitFor({ state: "visible" });
    const rosterRow = page
      .getByRole("row")
      .filter({ hasText: registrationKey });
    await rosterRow.getByRole("button", { name: "签发/重发凭证" }).click();
    const issuedCode = page.getByTestId("admission-issued-token");
    await expect(issuedCode).toBeVisible();
    const credential = (await issuedCode.textContent())?.trim() ?? "";
    expect(credential.length).toBeGreaterThan(0);

    const context = await browser.newContext();
    try {
      const candidatePage = await context.newPage();

      // 1. Public redemption page: no account session, no login bounce.
      await candidatePage.goto(`${BASE_URL}/admission/redeem`);
      await expect(
        candidatePage.getByRole("heading", { name: "准考凭证兑换" }),
      ).toBeVisible();
      await candidatePage.getByLabel("准考凭证码").fill(credential);
      await candidatePage.getByRole("button", { name: "兑换并入场" }).click();

      // 2. The page lands the candidate on THIS exam's start page.
      await candidatePage.waitForURL(
        new RegExp(`/exam/${seeded.examId}/start$`),
        { timeout: 20_000 },
      );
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
