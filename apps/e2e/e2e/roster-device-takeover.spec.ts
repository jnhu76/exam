import { randomUUID } from "node:crypto";
import {
  test,
  expect,
  type APIRequestContext,
  type BrowserContext,
  type Page,
  request as playwrightRequest,
} from "@playwright/test";
import { seedExam } from "../lib/seed";
import {
  adminApiToken,
  adminPost,
  rosterPilotEnabled,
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
 * #645 W5-c / E-02 — an ACCOUNT-LESS roster candidate actually takes over on a
 * second browser device (browser-level identity credential + page behavior).
 *
 * Deployment shape: `scripts/e2e/run.sh` is the E2E env authority; the PILOT
 * lane passes PRODUCT_CAPABILITIES_APPEND=admission.roster,attempt.single_device.
 * On the default/CI Standard lane (no append) the spec SKIPS after checking
 * the deployed public-config (fail-closed probe; the pilot lane skips
 * nothing).
 *
 * Takeover leg (Decision A, Owner-appointed 2026-11-29): the takeover uses a
 * SECOND staff-issued credential for the same claimed roster entry, keeping
 * the old admission session alive so the old end genuinely reaches the answer
 * lease guard. Pacer anchors batch 1; the roster candidate waits in the queue
 * on the old device, takes the paper and saves a unique marker answer. The
 * new device (fresh context, no cookies) redeems the second credential,
 * requests a takeover, the scoped Admin executes it, the new device claims and
 * takes the SAME attempt — marker answer and original deadline intact. The
 * old end's next save is rejected on the 200 reason channel, the persistent
 * "continued on another device" prompt appears with no retry action, a delayed
 * ACCEPTED response from before the takeover is ignored, and no further saves
 * are emitted. The new end submits; the roster result is the Q8-a
 * no-self-service confirmation.
 *
 * Audit W3 scope — what this BROWSER spec keeps vs the real PG/API suites:
 * only behavior a real browser context can prove (two isolated cookie jars,
 * on-page lockout UX, route-held late response, save-stop absence). The
 * persisted terminal facts (attempt/save-receipt/grading/command-receipt/
 * lease/handoff/audit shapes) moved down: the API takeover suite
 * (attempts/lease-takeover.test.ts) and the db lease/receipt repos own them.
 *
 * Recovery leg: ONLY the cookie-jar delivery facts survive the audit W3 cut —
 * the recovery-device cookie the request lands in the jar (HttpOnly,
 * path-scoped), and the claim replacing it with a fresh admission-session
 * cookie while clearing the recovery cookie from the jar. Same-shape
 * responses, approve-revokes-old-session, claim body/audit and the persisted
 * session/request rows are owned by roster/reissue.test.ts (L2).
 */

const BASE_URL = process.env.E2E_BASE_URL ?? "http://localhost:3000";
const QUEUE_WAITING_TEXT = "排队等待入场中";
const LEASE_REVOKED_TITLE = "本次作答已在另一设备继续";

function takeAttemptId(url: string): string {
  const match = url.match(/\/exam\/([^/]+)\/(?:take|result)/);
  expect(match, `take/result URL shape: ${url}`).toBeTruthy();
  return match![1]!;
}

async function takeDeadline(
  request: APIRequestContext,
  attemptId: string,
): Promise<string> {
  const response = await request.get(
    `${BASE_URL}/api/candidate/attempts/${attemptId}/take`,
  );
  expect(response.status(), await response.text()).toBe(200);
  return ((await response.json()) as { effectiveDeadline: string })
    .effectiveDeadline;
}

function fillTextAnswer(page: Page, value: string) {
  return page
    .getByTestId("take-question-section")
    .getByRole("textbox")
    .fill(value);
}

async function startRosterAttempt(
  context: BrowserContext,
  examId: string,
): Promise<{ page: Page; attemptId: string }> {
  const page = await context.newPage();
  await page.goto(`${BASE_URL}/exam/${examId}/start`);
  await page.getByTestId("exam-start-btn").click();
  await expect(page.getByTestId("exam-queue-panel")).toBeVisible();
  await expect(page.getByTestId("exam-queue-panel")).toContainText(
    QUEUE_WAITING_TEXT,
  );
  await page.waitForURL(/\/exam\/[^/]+\/take$/, { timeout: 45_000 });
  await page.getByTestId("take-question-section").waitFor({ state: "visible" });
  return { page, attemptId: takeAttemptId(page.url()) };
}

/**
 * Holds the NEXT save's ACCEPTED response on the wire: the server commits the
 * answer before the takeover, but the old page receives the response only
 * after it has been locked (the "late old response" case).
 */
async function holdNextAcceptedSave(page: Page) {
  let markAccepted!: () => void;
  const acceptedSeen = new Promise<void>((resolve) => {
    markAccepted = resolve;
  });
  let release!: () => void;
  const lateReleased = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markFulfilled!: () => void;
  const fulfilled = new Promise<void>((resolve) => {
    markFulfilled = resolve;
  });
  await page.route(
    "**/api/attempts/*/answers/*",
    async (route) => {
      const response = await route.fetch();
      markAccepted();
      await lateReleased;
      await route.fulfill({ response });
      markFulfilled();
    },
    { times: 1 },
  );
  return {
    acceptedSeen,
    release: () => release(),
    fulfilled,
  };
}

interface TakeoverFixture {
  examId: string;
  registrationKey: string;
  questionIds: string[];
  oldCredential: string;
  newCredential: string;
  adminToken: string;
}

async function seedTakeoverFixture(
  request: APIRequestContext,
  unique: string,
): Promise<TakeoverFixture> {
  const seeded = await seedExam(request, unique, {
    questionScore: 50,
    objectiveQuestionCount: 0,
    textResponseQuestions: [
      { score: 50, rubric: "takeover marker question" },
      { score: 50, rubric: "takeover rejected-question marker" },
    ],
    resultPublicationMode: "manual",
    requireQueue: { batchSize: 1, batchInterval: 5 },
    requireSingleActiveDevice: true,
    passingScore: 0,
    totalScore: 100,
  });
  const adminToken = await adminApiToken(request);
  const enable = await adminPost(
    request,
    adminToken,
    `/api/exams/${seeded.examId}/roster-admission/enable`,
  );
  expect(enable.status(), await enable.text()).toBe(200);

  const registrationKey = `${unique}-roster`;
  const pacer = await registerRosterEntry(
    request,
    adminToken,
    seeded.examId,
    `${unique}-pacer`,
    "Roster Pacer",
  );
  const roster = await registerRosterEntry(
    request,
    adminToken,
    seeded.examId,
    registrationKey,
    "Roster Device Candidate",
  );
  expect(roster.status).toBe("claimed");
  expect(roster.candidateProfileId).not.toBeNull();

  const pacerCredential = await issueRosterCredential(
    request,
    adminToken,
    seeded.examId,
    pacer.id,
  );
  const oldCredential = await issueRosterCredential(
    request,
    adminToken,
    seeded.examId,
    roster.id,
  );
  const newCredential = await issueRosterCredential(
    request,
    adminToken,
    seeded.examId,
    roster.id,
  );

  // No staff enrollment call: redemption converges the enrollment row inside
  // its own transaction (audit finding 1) — the fixture must NOT stand in for
  // it (the normal entry is the acceptance carrier).

  // Pacer anchors batch 1 over the API; the roster candidate joins batch 2.
  // ADR-030 D3 dual-principal exclusion: the admin-cookie API context cannot
  // redeem a roster credential. Use an anonymous context for candidate calls.
  const pacerApi = await playwrightRequest.newContext({ baseURL: BASE_URL });
  const pacerRedeem = await pacerApi.post(
    `${BASE_URL}/api/admission-sessions/redeem`,
    { data: { token: pacerCredential } },
  );
  expect(pacerRedeem.status()).toBe(200);
  const pacerSession = cookieFrom(pacerRedeem, "admission-session");
  await queueRosterViaApi(pacerApi, seeded.examId, pacerSession);
  await pacerApi.dispose();

  return {
    examId: seeded.examId,
    registrationKey,
    questionIds: seeded.textResponseQuestionIds,
    oldCredential,
    newCredential,
    adminToken,
  };
}

test.describe("roster candidate browser-level device takeover (#645 W5-c)", () => {
  test("second-credential takeover: old end stops, new end keeps answer/deadline and submits", async ({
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
    const unique = `roster-takeover-${Date.now()}`;
    const fixture = await seedTakeoverFixture(request, unique);
    const [questionOne, questionTwo] = fixture.questionIds;
    expect(questionOne).toBeTruthy();
    expect(questionTwo).toBeTruthy();

    const oldContext = await browser.newContext();
    const newContext = await browser.newContext();
    try {
      // ── 1. Old end: queue → take → marker answer saved.
      await redeemRosterInContext(oldContext, fixture.oldCredential);
      const old = await startRosterAttempt(oldContext, fixture.examId);
      const originalDeadline = await takeDeadline(
        oldContext.request,
        old.attemptId,
      );
      const markerA = `${unique}-old-a`;
      await fillTextAnswer(old.page, markerA);
      await waitForSaveSaved(old.page);

      // Hold the next (accepted) save response, then make the answer the one
      // the new device must recover.
      const late = await holdNextAcceptedSave(old.page);
      const markerB = `${unique}-recovered-b`;
      await fillTextAnswer(old.page, markerB);
      await late.acceptedSeen;

      // ── 2. New device: fresh context (no cookies) redeems the SECOND
      // staff-issued credential; old admission session stays valid.
      await redeemRosterInContext(newContext, fixture.newCredential);
      const takeoverRequest = await newContext.request.post(
        `${BASE_URL}/api/attempts/${old.attemptId}/lease/takeover-request`,
      );
      expect(takeoverRequest.status(), await takeoverRequest.text()).toBe(200);
      const requestId = (
        (await takeoverRequest.json()) as { requestId: string }
      ).requestId;

      const takeover = await adminPost(
        request,
        fixture.adminToken,
        `/api/attempts/${old.attemptId}/lease/takeover`,
        {
          operationId: randomUUID(),
          mode: "handoff",
          expectedGeneration: 0,
          requestId,
          basis: "browser roster device replacement",
        },
      );
      expect(takeover.status(), await takeover.text()).toBe(200);
      expect(
        ((await takeover.json()) as { disposition: string }).disposition,
      ).toBe("applied");

      const claim = await newContext.request.post(
        `${BASE_URL}/api/attempts/${old.attemptId}/lease/claim`,
        { data: { requestId } },
      );
      expect(claim.status(), await claim.text()).toBe(200);

      const newPage = await newContext.newPage();
      await newPage.goto(`${BASE_URL}/exam/${old.attemptId}/take`);
      await newPage
        .getByTestId("take-question-section")
        .waitFor({ state: "visible" });
      expect(takeAttemptId(newPage.url())).toBe(old.attemptId);
      await expect(
        newPage.getByTestId("take-question-section").getByRole("textbox"),
      ).toHaveValue(markerB);
      expect(await takeDeadline(newContext.request, old.attemptId)).toBe(
        originalDeadline,
      );

      // ── 3. Old end: navigate to the second question and save again. The
      // rejection rides the 200 reason channel; the page stops retrying.
      await old.page.getByRole("button", { name: /第 2 题/ }).click();
      const rejectedSave = old.page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          response.url().includes(`/answers/${questionTwo}`),
      );
      const markerC = `${unique}-old-c`;
      await fillTextAnswer(old.page, markerC);
      const rejected = await rejectedSave;
      expect(rejected.status()).toBe(200);
      const rejectedBody = (await rejected.json()) as {
        accepted: boolean;
        reason: string;
      };
      expect(rejectedBody.accepted).toBe(false);
      expect(rejectedBody.reason).toBe("LEASE_REVOKED");

      await expect(old.page.getByTestId("lease-revoked-alert")).toBeVisible();
      await expect(old.page.getByTestId("lease-revoked-alert")).toContainText(
        LEASE_REVOKED_TITLE,
      );
      await expect(
        old.page.getByRole("button", { name: "重试保存" }),
      ).toHaveCount(0);

      // Deliver the accepted response committed BEFORE the takeover; the lock
      // must survive it and the stopped page must not emit another save.
      late.release();
      await late.fulfilled;
      await expect(old.page.getByTestId("lease-revoked-alert")).toBeVisible();

      let emittedSave = false;
      const absenceWatch = old.page
        .waitForRequest(
          (req) => req.method() === "POST" && /\/answers\//.test(req.url()),
          { timeout: 2_000 },
        )
        .then(
          () => {
            emittedSave = true;
          },
          () => undefined,
        );
      await fillTextAnswer(old.page, `${unique}-post-lock-edit`);
      await absenceWatch;
      expect(emittedSave, "stopped old end must not emit new saves").toBe(
        false,
      );
      await expect(old.page.getByTestId("lease-revoked-alert")).toBeVisible();

      // ── 4. New end submits; the roster result is the Q8-a confirmation.
      // The persisted terminal facts (attempt/save receipts/grading/lease/
      // handoff/audit shapes) are owned by the L2 API + db suites.
      await submitExam(newPage);
      await expect(newPage.getByTestId("result-no-self-service")).toBeVisible({
        timeout: 15_000,
      });
      expect(takeAttemptId(newPage.url())).toBe(old.attemptId);
    } finally {
      await oldContext.close();
      await newContext.close();
    }
  });

  test("recovery delivery: the device cookie lands in the jar and the claim swaps it for the session cookie", async ({
    request,
    browser,
  }) => {
    test.setTimeout(180_000);
    if (!(await rosterPilotEnabled(request))) {
      test.skip(
        true,
        "verified: the deployment public config explicitly disables both admission.roster and attempt.single_device (default lane); the pilot lane runs with the append pair and skips nothing",
      );
      return;
    }
    const unique = `roster-recovery-${Date.now()}`;
    const seeded = await seedExam(request, unique, {
      questionScore: 100,
      objectiveQuestionCount: 1,
      passingScore: 0,
      totalScore: 100,
    });
    const adminToken = await adminApiToken(request);
    const enable = await adminPost(
      request,
      adminToken,
      `/api/exams/${seeded.examId}/roster-admission/enable`,
    );
    expect(enable.status(), await enable.text()).toBe(200);
    const registrationKey = `${unique}-roster`;
    const roster = await registerRosterEntry(
      request,
      adminToken,
      seeded.examId,
      registrationKey,
      "Roster Recovery Candidate",
    );
    const credential = await issueRosterCredential(
      request,
      adminToken,
      seeded.examId,
      roster.id,
    );

    const oldContext = await browser.newContext();
    const newContext = await browser.newContext();
    try {
      // The recovery request anchors to the candidate's latest session.
      await redeemRosterInContext(oldContext, credential);

      // ── New device requests recovery: the HttpOnly recovery-device cookie
      // must actually LAND IN THE CONTEXT'S JAR. The cookie is path-scoped to
      // /api/admission-sessions, so read the whole jar — a path-filtered read
      // could not distinguish "stored" from "filtered out". Set-Cookie shape,
      // same-shape unknown-selector responses and the persisted request row
      // are owned by roster/reissue.test.ts (L2).
      const recoveryRequest = await newContext.request.post(
        `${BASE_URL}/api/admission-sessions/recovery-request`,
        { data: { examId: seeded.examId, registrationKey } },
      );
      expect(recoveryRequest.status(), await recoveryRequest.text()).toBe(200);
      const requestId = (
        (await recoveryRequest.json()) as { requestId: string }
      ).requestId;
      const cookiesAfterRequest = await newContext.cookies();
      expect(
        cookiesAfterRequest.some(
          (cookie) =>
            cookie.name === "recovery-device" && cookie.httpOnly === true,
        ),
      ).toBe(true);

      // ── Staff approval (flow step; the approve/claim protocol semantics —
      // same-shape responses, old-session revocation, claim CAS, audit rows —
      // are asserted in roster/reissue.test.ts).
      const approve = await adminPost(
        request,
        adminToken,
        `/api/exams/${seeded.examId}/admission-sessions/recovery-requests/${requestId}/approve`,
      );
      expect(approve.status(), await approve.text()).toBe(200);

      // ── Claim: the fresh admission-session cookie lands in the jar AND the
      // recovery-device cookie is actually CLEARED from it — the only facts a
      // real browser context can prove that a Set-Cookie header read cannot.
      const claim = await newContext.request.post(
        `${BASE_URL}/api/admission-sessions/recovery-claim`,
        { data: { requestId } },
      );
      expect(claim.status(), await claim.text()).toBe(200);
      const cookiesAfterClaim = await newContext.cookies();
      expect(
        cookiesAfterClaim.some(
          (cookie) =>
            cookie.name === "admission-session" && cookie.httpOnly === true,
        ),
      ).toBe(true);
      expect(
        cookiesAfterClaim.some((cookie) => cookie.name === "recovery-device"),
      ).toBe(false);
    } finally {
      await oldContext.close();
      await newContext.close();
    }
  });
});
