import { randomUUID } from "node:crypto";
import {
  test,
  expect,
  type APIRequestContext,
  type APIResponse,
  type BrowserContext,
} from "@playwright/test";
import { seedExam } from "../lib/seed";
import {
  adminApiToken,
  adminGet,
  adminPost,
  answerTrueFalse,
  candidateLogin,
  rosterPilotEnabled,
  startExamFromList,
  submitExam,
  waitForSaveSaved,
} from "../lib/flow";

/**
 * #645 W4-c — SAME exam, account + roster candidates, dual-browser journey.
 *
 * Deployment shape: `scripts/e2e/run.sh` is the only E2E env authority; the
 * PILOT lane passes PRODUCT_PRESET=standard and
 * PRODUCT_CAPABILITIES_APPEND=admission.roster,attempt.single_device. The spec
 * sets NO server env of its own. On the default/CI Standard lane (no append)
 * the spec SKIPS after checking the deployed public-config, so the lane stays
 * green without silently claiming pilot coverage.
 *
 * Journey (one published queue paper, `requireSingleActiveDevice=true` frozen
 * at publish, roster admission enabled on the published paper):
 *   1. staff registers a roster entry and issues a credential through the
 *      admin API (no roster UI yet — documented UI gap, R-29 precedent); a
 *      pacing roster entry anchors batch 1 over the API;
 *   2. the roster candidate redeems INSIDE its browser context (no redemption
 *      page — context.request keeps the HttpOnly admission-session cookie in
 *      that context's jar, the S5 paradigm), sees the queue panel, is released
 *      by product polling, takes the paper and waits for its save ack;
 *   3. the account candidate runs the established full journey in another
 *      context (login → list → start → take → save) on the SAME exam;
 *   4. authorized device takeover for the account attempt: the old page stays
 *      open; the new context requests the takeover, the Admin executes the
 *      staff command over the admin API (no takeover console UI yet — UI gap),
 *      the new device claims and sees the old end's last saved answer and the
 *      SAME deadline;
 *   5. the old end saves again → 200 {accepted:false, reason:LEASE_REVOKED} →
 *      the browser shows the persistent "本次作答已在另一设备继续" stop state,
 *      removes the retry action, and keeps the lock when a DELAYED accepted
 *      response from before the takeover arrives late (route-held response);
 *   6. the new end submits; the roster candidate submits; staff grades the
 *      manual question, closes the exam (the as-built close guard rejects
 *      `submitted` attempts as unresolved, so grading finalizes first),
 *      publishes results and exports the score CSV containing BOTH candidate
 *      classes.
 *
 * All waiting is product polling / waitForResponse / waitForURL. The only
 * timed assertion is the bounded NEGATIVE network check proving the stopped
 * old end no longer emits save requests (it waits for an absence, it never
 * creates ordering).
 */

const BASE_URL = process.env.E2E_BASE_URL ?? "http://localhost:3000";
const QUEUE_WAITING_TEXT = "排队等待入场中";
const SUBMITTED_PENDING_TEXT = "已交卷，等待评分完成";
const LEASE_REVOKED_TITLE = "本次作答已在另一设备继续";

async function expectStatus(
  response: APIResponse,
  expected: number,
  label: string,
): Promise<void> {
  if (response.status() !== expected) {
    throw new Error(
      `${label}: expected ${expected}, got ${response.status()} ${await response.text()}`,
    );
  }
}

async function takeDeadline(
  request: APIRequestContext,
  attemptId: string,
): Promise<string> {
  const response = await request.get(
    `${BASE_URL}/api/candidate/attempts/${attemptId}/take`,
  );
  await expectStatus(response, 200, "take read");
  return ((await response.json()) as { effectiveDeadline: string })
    .effectiveDeadline;
}

interface RosterEntry {
  id: string;
  status: string;
  candidateProfileId: string | null;
}

async function registerRosterEntry(
  request: APIRequestContext,
  adminToken: string,
  examId: string,
  key: string,
  name: string,
): Promise<RosterEntry> {
  const res = await adminPost(
    request,
    adminToken,
    `/api/exams/${examId}/roster`,
    {
      registrationKey: key,
      snapshot: { name },
    },
  );
  await expectStatus(res, 201, "roster register");
  return (await res.json()) as RosterEntry;
}

async function issueCredential(
  request: APIRequestContext,
  adminToken: string,
  examId: string,
  rosterEntryId: string,
): Promise<string> {
  const res = await adminPost(
    request,
    adminToken,
    `/api/exams/${examId}/admission-credentials`,
    {
      rosterEntryId,
      operationId: `e2e-dual-${randomUUID()}`,
      ttlSeconds: 3600,
    },
  );
  await expectStatus(res, 201, "credential issue");
  const body = (await res.json()) as {
    token: string | null;
    newlyIssued: boolean;
  };
  expect(body.newlyIssued).toBe(true);
  expect(typeof body.token).toBe("string");
  return body.token!;
}

async function redeemInContext(
  context: BrowserContext,
  token: string,
): Promise<void> {
  const res = await context.request.post(
    `${BASE_URL}/api/admission-sessions/redeem`,
    { data: { token } },
  );
  await expectStatus(res, 200, "roster redeem");
  const cookies = await context.cookies(BASE_URL);
  expect(
    cookies.some(
      (cookie) => cookie.name === "admission-session" && cookie.httpOnly,
    ),
  ).toBe(true);
}

async function queueViaApi(
  request: APIRequestContext,
  examId: string,
  sessionCookie: string,
): Promise<void> {
  const res = await request.post(`${BASE_URL}/api/attempts/${examId}/queue`, {
    headers: { Cookie: `admission-session=${sessionCookie}` },
  });
  await expectStatus(res, 200, "queue join");
  expect(((await res.json()) as { status: string }).status).toBe("ready");
}

function takeAttemptId(url: string): string {
  const match = url.match(/\/exam\/([^/]+)\/take/);
  expect(match, `take URL shape: ${url}`).toBeTruthy();
  return match![1]!;
}

test.describe("roster + account dual-browser journey (#645 W4-c)", () => {
  test("same exam: roster queue release, account journey, takeover stop state, grading and export", async ({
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
    await expectStatus(enable, 200, "roster admission enable");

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
    expect(roster.candidateProfileId).not.toBeNull();
    const pacerCredential = await issueCredential(
      request,
      adminToken,
      seeded.examId,
      pacer.id,
    );
    const rosterCredential = await issueCredential(
      request,
      adminToken,
      seeded.examId,
      roster.id,
    );

    // Enrollment is the established candidate-page entry path (root-cause
    // note F-05); the queue join remains the admission authority.
    const enroll = await adminPost(
      request,
      adminToken,
      `/api/exams/${seeded.examId}/enrollments`,
      { candidateIds: [pacer.candidateProfileId, roster.candidateProfileId] },
    );
    await expectStatus(enroll, 200, "roster enrollment");

    // ── 2. Pacer anchors batch 1 over the API; the roster candidate joins
    // batch 2 in the browser and must visibly WAIT, then be released.
    const pacerRedeem = await request.post(
      `${BASE_URL}/api/admission-sessions/redeem`,
      { data: { token: pacerCredential } },
    );
    expect(pacerRedeem.status()).toBe(200);
    const pacerSession = (pacerRedeem.headers()["set-cookie"] ?? "").match(
      /admission-session=([^;]+)/,
    )?.[1];
    expect(pacerSession).toBeTruthy();
    await queueViaApi(request, seeded.examId, pacerSession!);

    const rosterContext = await browser.newContext();
    const rosterPage = await rosterContext.newPage();
    await redeemInContext(rosterContext, rosterCredential);
    await rosterPage.goto(`${BASE_URL}/exam/${seeded.examId}/start`);
    await rosterPage.getByTestId("exam-start-btn").click();
    await expect(rosterPage.getByTestId("exam-queue-panel")).toBeVisible();
    await expect(rosterPage.getByTestId("exam-queue-panel")).toContainText(
      QUEUE_WAITING_TEXT,
    );

    // ── 3. Account candidate: the established full journey on the SAME exam
    // in its own browser context (login → list → start → take → save).
    await candidateLogin(page, seeded.candidate);
    await startExamFromList(page, seeded.examId);
    const accountAttemptId = takeAttemptId(page.url());
    const accountDeadline = await takeDeadline(
      page.context().request,
      accountAttemptId,
    );
    expect(accountDeadline).toBeTruthy();

    await answerTrueFalse(page, true);
    await waitForSaveSaved(page);

    // Hold the NEXT save's ACCEPTED response on the wire: the server commits
    // the answer BEFORE the takeover, but the old page receives the response
    // only after it has been locked — the "late old response" case.
    let markAccepted!: () => void;
    const acceptedSeen = new Promise<void>((resolve) => {
      markAccepted = resolve;
    });
    let releaseLate!: () => void;
    const lateReleased = new Promise<void>((resolve) => {
      releaseLate = resolve;
    });
    let markFulfilled!: () => void;
    const lateFulfilled = new Promise<void>((resolve) => {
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
    await page.getByTestId("true-false-false").check();
    await acceptedSeen;

    // The roster candidate is released by product polling while the account
    // journey proceeds (parallel contexts on the same exam).
    await rosterPage.waitForURL(/\/exam\/[^/]+\/take$/, { timeout: 45_000 });
    await rosterPage
      .getByTestId("take-question-section")
      .waitFor({ state: "visible" });

    // ── 4. Authorized takeover while the old page stays open. The new device
    // is a second login session of the SAME account in a fresh context.
    const newContext = await browser.newContext();
    const newPage = await newContext.newPage();
    await candidateLogin(newPage, seeded.candidate);
    const takeoverRequest = await newContext.request.post(
      `${BASE_URL}/api/attempts/${accountAttemptId}/lease/takeover-request`,
    );
    await expectStatus(takeoverRequest, 200, "takeover request");
    const requestId = ((await takeoverRequest.json()) as { requestId: string })
      .requestId;
    const operationId = randomUUID();
    const takeover = await adminPost(
      request,
      adminToken,
      `/api/attempts/${accountAttemptId}/lease/takeover`,
      {
        operationId,
        mode: "handoff",
        expectedGeneration: 0,
        requestId,
        basis: "E2E dual-context device replacement",
      },
    );
    await expectStatus(takeover, 200, "staff takeover");
    expect(
      ((await takeover.json()) as { disposition: string }).disposition,
    ).toBe("applied");

    const leaseClaim = await newContext.request.post(
      `${BASE_URL}/api/attempts/${accountAttemptId}/lease/claim`,
      { data: { requestId } },
    );
    await expectStatus(leaseClaim, 200, "lease claim");

    await newPage.goto(`${BASE_URL}/exam/${accountAttemptId}/take`);
    await newPage
      .getByTestId("take-question-section")
      .waitFor({ state: "visible" });
    // The new holder sees the old end's LAST SAVED answer (the held-response
    // save committed before the takeover) and the ORIGINAL deadline.
    await expect(newPage.getByTestId("true-false-false")).toBeChecked();
    await expect(
      newPage.getByRole("timer", { name: "剩余时间" }),
    ).toBeVisible();
    const newDeadline = await takeDeadline(
      newContext.request,
      accountAttemptId,
    );
    expect(newDeadline).toBe(accountDeadline);

    // ── 5. Old end: the next save is rejected on the Q7-a reason channel; the
    // page enters the persistent stop state with no retry action.
    await page.getByRole("button", { name: /第 2 题/ }).click();
    const textQuestionId = seeded.textResponseQuestionIds[0]!;
    const rejectedSave = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().includes(`/answers/${textQuestionId}`),
    );
    await page
      .getByTestId("take-question-section")
      .getByRole("textbox")
      .fill("old device edit after takeover");
    const rejected = await rejectedSave;
    expect(rejected.status()).toBe(200);
    const rejectedBody = (await rejected.json()) as {
      accepted: boolean;
      reason: string;
    };
    expect(rejectedBody.accepted).toBe(false);
    expect(rejectedBody.reason).toBe("LEASE_REVOKED");

    await expect(page.getByTestId("lease-revoked-alert")).toBeVisible();
    await expect(page.getByTestId("lease-revoked-alert")).toContainText(
      LEASE_REVOKED_TITLE,
    );
    await expect(page.getByRole("button", { name: "重试保存" })).toHaveCount(0);

    // Deliver the accepted response that was committed BEFORE the takeover.
    // The lock must survive it: the alert stays and the stopped page emits no
    // new save for a further edit (bounded NEGATIVE network check; it waits
    // for an absence, it does not create ordering).
    releaseLate();
    await lateFulfilled;
    await expect(page.getByTestId("lease-revoked-alert")).toBeVisible();

    let emittedSave = false;
    const absenceWatch = page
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
    await page
      .getByTestId("take-question-section")
      .getByRole("textbox")
      .fill("post-lock edit must not save");
    await absenceWatch;
    expect(emittedSave, "stopped old end must not emit new saves").toBe(false);
    await expect(page.getByTestId("lease-revoked-alert")).toBeVisible();

    // ── 6. New end submits; the roster candidate saves its own answers and
    // submits (product pages only, no second UI path).
    await submitExam(newPage);
    await expect(newPage.getByText(SUBMITTED_PENDING_TEXT)).toBeVisible({
      timeout: 15_000,
    });

    await answerTrueFalse(rosterPage, false);
    await waitForSaveSaved(rosterPage);
    await rosterPage.getByRole("button", { name: "下一题" }).click();
    await rosterPage
      .getByTestId("take-question-section")
      .getByRole("textbox")
      .fill("roster candidate answer");
    await waitForSaveSaved(rosterPage);
    await submitExam(rosterPage);
    await expect(
      rosterPage.getByTestId("result-no-self-service"),
    ).toBeVisible();
    const rosterAttemptId = takeAttemptIdFromResult(rosterPage.url());

    // ── 7. Terminal wrap-up: grade the manual work FIRST (close rejects
    // `submitted` attempts as unresolved — the close guard requires finalized
    // grading), then close, publish and export BOTH candidate classes.
    const gradingQueue = await adminGet(
      request,
      adminToken,
      `/api/admin/grading-queue?examId=${seeded.examId}`,
    );
    expect(gradingQueue.status()).toBe(200);
    const queueBody = (await gradingQueue.json()) as {
      items: Array<{ attemptId: string; pendingQuestionCount: number }>;
      total: number;
    };
    expect(queueBody.total).toBe(2);
    expect(queueBody.items.map((item) => item.attemptId).sort()).toEqual(
      [rosterAttemptId, accountAttemptId].sort(),
    );

    for (const [attemptId, score] of [
      [accountAttemptId, 10],
      [rosterAttemptId, 30],
    ] as const) {
      const graded = await adminPost(
        request,
        adminToken,
        `/api/admin/attempts/${attemptId}/grade-question`,
        { questionId: textQuestionId, score, comment: "E2E dual journey" },
      );
      await expectStatus(graded, 200, "manual grade");
      expect(
        ((await graded.json()) as { fullyGraded: boolean }).fullyGraded,
      ).toBe(true);
    }

    const close = await adminPost(
      request,
      adminToken,
      `/api/exams/${seeded.examId}/close`,
    );
    await expectStatus(close, 200, "exam close");

    const scoresRes = await adminGet(
      request,
      adminToken,
      `/api/exams/${seeded.examId}/scores`,
    );
    expect(scoresRes.status()).toBe(200);
    const scores = (await scoresRes.json()) as {
      items: Array<{
        candidateId: string;
        candidateName: string;
        score: number;
      }>;
    };
    const accountScore = scores.items.find(
      (item) => item.candidateId === seeded.candidate.profileId,
    );
    const rosterScore = scores.items.find(
      (item) => item.candidateId === roster.candidateProfileId,
    );
    expect(accountScore?.score).toBe(60);
    expect(rosterScore?.score).toBe(80);
    expect(accountScore?.candidateName).toBe(seeded.candidate.name);
    expect(rosterScore?.candidateName).toBe("-");

    const publish = await adminPost(
      request,
      adminToken,
      `/api/exams/${seeded.examId}/publish-results`,
    );
    await expectStatus(publish, 200, "publish results");
    expect(((await publish.json()) as { ok: boolean }).ok).toBe(true);

    const exportRes = await adminGet(
      request,
      adminToken,
      `/api/exams/${seeded.examId}/export/scores`,
    );
    expect(exportRes.status()).toBe(200);
    const csvLines = (await exportRes.text())
      .replace(/^\uFEFF/, "")
      .split(/\r?\n/)
      .filter((line) => line.length > 0);
    const header = csvLines[0]!.split(",");
    const nameIndex = header.indexOf("考生姓名");
    const scoreIndex = header.indexOf("成绩");
    expect(nameIndex).toBeGreaterThanOrEqual(0);
    expect(scoreIndex).toBeGreaterThanOrEqual(0);
    const rows = csvLines.slice(1).map((line) => line.split(","));
    expect(rows).toHaveLength(2);
    const accountRow = rows.find(
      (row) => row[nameIndex] === seeded.candidate.name,
    );
    expect(accountRow).toBeDefined();
    const otherRows = rows.filter((row) => row !== accountRow);
    expect(otherRows).toHaveLength(1);
    const rosterRow = otherRows[0]!;
    // The unbound roster profile has no account name; the shared CSV escaper
    // prefixes the formula-injection character "-" with a single quote.
    expect(rosterRow[nameIndex]).toBe("'-");
    expect(accountRow![scoreIndex]).toBe("60");
    expect(rosterRow[scoreIndex]).toBe("80");

    // ── 8. Terminal facts through persisted projections (including audit).
    const admissionsRes = await adminGet(
      request,
      adminToken,
      `/api/admin/exams/${seeded.examId}/admissions`,
    );
    expect(admissionsRes.status()).toBe(200);
    const admissions = (await admissionsRes.json()) as {
      items: Array<{
        candidateId: string;
        status: string;
        consumedAttemptId: string | null;
      }>;
    };
    const accountAdmission = admissions.items.find(
      (item) => item.candidateId === seeded.candidate.profileId,
    );
    const rosterAdmission = admissions.items.find(
      (item) => item.candidateId === roster.candidateProfileId,
    );
    expect(accountAdmission?.status).toBe("consumed");
    expect(accountAdmission?.consumedAttemptId).toBe(accountAttemptId);
    expect(rosterAdmission?.status).toBe("consumed");
    expect(rosterAdmission?.consumedAttemptId).toBe(rosterAttemptId);

    const registerAudit = await adminGet(
      request,
      adminToken,
      `/api/admin/audit-logs?action=admission.roster.register&limit=50`,
    );
    expect(registerAudit.status()).toBe(200);
    const registerItems = (
      (await registerAudit.json()) as {
        items: Array<{ action: string }>;
      }
    ).items;
    expect(registerItems.length).toBeGreaterThanOrEqual(2);
    expect(
      registerItems.every(
        (item) => item.action === "admission.roster.register",
      ),
    ).toBe(true);

    const takeoverAudit = await adminGet(
      request,
      adminToken,
      `/api/admin/audit-logs?action=attempt.lease.takeover&limit=50`,
    );
    expect(takeoverAudit.status()).toBe(200);
    const takeoverItems = (
      (await takeoverAudit.json()) as {
        items: Array<{
          action: string;
          targetId: string;
          metadata: Record<string, unknown>;
        }>;
      }
    ).items;
    const takeoverRow = takeoverItems.find(
      (item) => item.targetId === accountAttemptId,
    );
    expect(takeoverRow).toBeDefined();
    expect(takeoverRow!.metadata).toMatchObject({
      previousGeneration: 0,
      generation: 1,
    });

    await rosterContext.close();
    await newContext.close();
  });
});

function takeAttemptIdFromResult(url: string): string {
  const match = url.match(/\/exam\/([^/]+)\/result/);
  expect(match, `result URL shape: ${url}`).toBeTruthy();
  return match![1]!;
}
