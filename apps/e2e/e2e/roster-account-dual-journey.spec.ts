import { test, expect, type BrowserContext } from "@playwright/test";
import { seedExam } from "../lib/seed";
import {
  adminApiToken,
  adminPost,
  answerTrueFalse,
  candidateLogin,
  rosterPilotEnabled,
  startExamFromList,
  submitExam,
  waitForSaveSaved,
} from "../lib/flow";
import {
  cookieFrom,
  issueRosterCredential,
  queueRosterViaApi,
  redeemRosterInContext,
  registerRosterEntry,
} from "../lib/roster";

/**
 * #645 W4-c — SAME exam, account + roster candidates, dual-browser journey.
 *
 * Deployment shape: `scripts/e2e/run.sh` is the only E2E env authority; the
 * PILOT lane passes PRODUCT_PRESET=standard and
 * PRODUCT_CAPABILITIES_APPEND=admission.roster,attempt.single_device. On the
 * default/CI Standard lane (no append) the spec SKIPS after checking the
 * deployed public-config, so the lane stays green without silently claiming
 * pilot coverage.
 *
 * Audit W3 scope — this spec is the ONE browser home for the candidate-class
 * CONTRAST on a single queue paper:
 *   - the ROSTER path: redeem inside the browser context (no login — the
 *     HttpOnly admission-session cookie in that context's jar is the whole
 *     principal), queue panel WAITING, product-polling release, take + save
 *     ack, submit, and the truthful no-self-service result (Q8-a);
 *   - the ACCOUNT path: real login → exam list → start → the SAME queue's
 *     later batch → take + save ack → submit → the self-service pending
 *     result.
 * The takeover/stop-state choreography (late accepted response, absence
 * watch) moved out as duplicates: the roster holder's browser takeover lives
 * in roster-device-takeover.spec.ts, the account holder's stop-state UI in
 * the TakeExamPage component suites, and the API lease mechanics in
 * attempts/lease-takeover.test.ts. Grading/CSV/audit tails are owned by the
 * L2 export and audit suites. No staff enrollment fixture call: redemption
 * converges the enrollment (audit finding 1) — the normal entries are the
 * acceptance carrier.
 *
 * All waiting is product polling / waitForURL — no sleeps.
 */

const BASE_URL = process.env.E2E_BASE_URL ?? "http://localhost:3000";
const QUEUE_WAITING_TEXT = "排队等待入场中";
const SUBMITTED_PENDING_TEXT = "已交卷，等待评分完成";

function takeAttemptId(url: string): string {
  const match = url.match(/\/exam\/([^/]+)\/(?:take|result)/);
  expect(match, `take/result URL shape: ${url}`).toBeTruthy();
  return match![1]!;
}

test.describe("roster + account dual-browser journey (#645 W4-c)", () => {
  test("same exam: the roster cookie path and the account login path both run the real queue paper", async ({
    page,
    request,
    browser,
  }) => {
    test.setTimeout(240_000);
    if (!(await rosterPilotEnabled(request))) {
      test.skip(
        true,
        "verified: the deployment public config explicitly disables both admission.roster and attempt.single_device (default lane); the pilot lane runs with the append pair and skips nothing",
      );
      return;
    }
    const adminToken = await adminApiToken(request);

    const seeded = await seedExam(request, "dual-journey", {
      questionAnswer: false,
      questionScore: 50,
      objectiveQuestionCount: 1,
      textResponseQuestions: [{ score: 50, rubric: "内容完整、逻辑清晰" }],
      resultPublicationMode: "manual",
      requireQueue: { batchSize: 1, batchInterval: 5 },
      requireSingleActiveDevice: true,
      passingScore: 0,
      totalScore: 100,
    });

    // ── 1. Staff-side roster setup on the published paper (admin API only:
    // the roster console has no UI yet — documented UI gap, R-29 precedent).
    const enable = await adminPost(
      request,
      adminToken,
      `/api/exams/${seeded.examId}/roster-admission/enable`,
    );
    expect(enable.status(), await enable.text()).toBe(200);

    const pacer = await registerRosterEntry(
      request,
      adminToken,
      seeded.examId,
      "e2e-dual-pacer",
      "Dual Pacer",
    );
    const roster = await registerRosterEntry(
      request,
      adminToken,
      seeded.examId,
      "e2e-dual-roster",
      "Dual Roster Candidate",
    );
    expect(roster.status).toBe("claimed");
    const pacerCredential = await issueRosterCredential(
      request,
      adminToken,
      seeded.examId,
      pacer.id,
    );
    const rosterCredential = await issueRosterCredential(
      request,
      adminToken,
      seeded.examId,
      roster.id,
    );

    // No staff enrollment call: redemption converges the enrollment row in
    // its own transaction (audit finding 1); the normal entries carry this.

    // ── 2. Pacer anchors batch 1 over the API; the roster candidate joins
    // batch 2 in the browser and must visibly WAIT, then be released.
    const pacerRedeem = await request.post(
      `${BASE_URL}/api/admission-sessions/redeem`,
      { data: { token: pacerCredential } },
    );
    expect(pacerRedeem.status()).toBe(200);
    const pacerSession = cookieFrom(pacerRedeem, "admission-session");
    await queueRosterViaApi(request, seeded.examId, pacerSession);

    const rosterContext: BrowserContext = await browser.newContext();
    const rosterPage = await rosterContext.newPage();
    await redeemRosterInContext(rosterContext, rosterCredential);
    await rosterPage.goto(`${BASE_URL}/exam/${seeded.examId}/start`);
    await rosterPage.getByTestId("exam-start-btn").click();
    await expect(rosterPage.getByTestId("exam-queue-panel")).toBeVisible();
    await expect(rosterPage.getByTestId("exam-queue-panel")).toContainText(
      QUEUE_WAITING_TEXT,
    );

    // ── 3. Account candidate: the established journey on the SAME exam in
    // the default page context (login → list → start → queue batch 3 →
    // take → save). The login + list + self-service surface is the
    // account-path contrast; its queue leg rides the same product polling.
    await candidateLogin(page, seeded.candidate);
    await startExamFromList(page, seeded.examId);
    const accountAttemptId = takeAttemptId(page.url());
    expect(accountAttemptId).toBeTruthy();
    await answerTrueFalse(page, true);
    await waitForSaveSaved(page);

    // The roster candidate is released by product polling while the account
    // journey proceeds (parallel contexts on the same exam).
    await rosterPage.waitForURL(/\/exam\/[^/]+\/take$/, { timeout: 45_000 });
    await rosterPage
      .getByTestId("take-question-section")
      .waitFor({ state: "visible" });
    await answerTrueFalse(rosterPage, false);
    await waitForSaveSaved(rosterPage);

    // ── 4. Both classes submit through the real pages. The ACCOUNT result is
    // the self-service pending state; the ROSTER result is the truthful
    // no-self-service confirmation (Q8-a) — the candidate-class contract
    // contrast this spec exists for.
    await submitExam(page);
    await expect(page.getByText(SUBMITTED_PENDING_TEXT)).toBeVisible({
      timeout: 15_000,
    });

    await submitExam(rosterPage);
    await expect(
      rosterPage.getByTestId("result-no-self-service"),
    ).toBeVisible();

    await rosterContext.close();
  });
});
