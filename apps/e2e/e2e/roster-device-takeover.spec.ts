import { randomUUID } from "node:crypto";
import {
  test,
  expect,
  type APIRequestContext,
  type BrowserContext,
  type Page,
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
import { withE2eDb } from "../lib/e2eDb";

/**
 * #645 W5-c / E-02 — an ACCOUNT-LESS roster candidate actually takes over on a
 * second browser device (browser-level identity credential + page behavior).
 *
 * Decision A (Owner-appointed, 2026-11-29): the takeover leg uses a SECOND
 * staff-issued credential for the same claimed roster entry. This keeps the
 * old admission session alive, so the old end genuinely reaches the answer
 * lease guard and observes the 200 `LEASE_REVOKED` stop state. The
 * recovery-request/approve/claim delivery is verified as its own independent
 * leg (approve revokes ALL active admission sessions — that is C2/D3 — so it
 * cannot be chained before the old-end save).
 *
 * Takeover leg: pacer anchors batch 1; the roster candidate waits in the queue
 * on the old device, takes the paper and saves a unique marker answer. The new
 * device (fresh context, no cookies) redeems the second credential, requests a
 * takeover, the scoped Admin executes it, the new device claims and takes the
 * SAME attempt — marker answer and original deadline intact. The old end's
 * next save is rejected on the 200 reason channel, the persistent
 * "continued on another device" prompt appears with no retry action, a
 * delayed ACCEPTED response from before the takeover is ignored, and no
 * further saves are emitted. The new end submits; the roster result is the
 * Q8-a no-self-service confirmation. Terminal facts are asserted from the
 * persisted database state (four categories + audit).
 *
 * Recovery leg: a fresh context uses recovery-request (same-shape response for
 * a real and an unknown selector, HttpOnly recovery-device cookie), Admin
 * approve (old session 401), recovery-claim (new admission-session cookie,
 * recovery cookie cleared, `admission.session.reissue` audit rows).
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
  rosterProfileId: string;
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

  const enroll = await adminPost(
    request,
    adminToken,
    `/api/exams/${seeded.examId}/enrollments`,
    { candidateIds: [pacer.candidateProfileId, roster.candidateProfileId] },
  );
  expect(enroll.status(), await enroll.text()).toBe(200);

  // Pacer anchors batch 1 over the API; the roster candidate joins batch 2.
  const pacerRedeem = await request.post(
    `${BASE_URL}/api/admission-sessions/redeem`,
    { data: { token: pacerCredential } },
  );
  expect(pacerRedeem.status()).toBe(200);
  const pacerSession = cookieFrom(pacerRedeem, "admission-session");
  await queueRosterViaApi(request, seeded.examId, pacerSession);

  return {
    examId: seeded.examId,
    registrationKey,
    rosterProfileId: roster.candidateProfileId!,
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
      await submitExam(newPage);
      await expect(newPage.getByTestId("result-no-self-service")).toBeVisible({
        timeout: 15_000,
      });
      expect(takeAttemptId(newPage.url())).toBe(old.attemptId);

      // ── 5. Persisted terminal facts (four categories + audit).
      await withE2eDb(async (sql) => {
        const attempts = await sql`
          select status, submission_reason, submitted_at, submitted_answers,
                 deadline_at, lease_generation
            from exam_attempts where id = ${old.attemptId}
        `;
        expect(attempts).toHaveLength(1);
        const attempt = attempts[0]!;
        expect(attempt.status).toBe("submitted");
        expect(attempt.submission_reason).toBe("manual");
        expect(attempt.submitted_at).not.toBeNull();
        expect(new Date(attempt.deadline_at).toISOString()).toBe(
          originalDeadline,
        );
        expect(attempt.lease_generation).toBe(1);
        expect(JSON.stringify(attempt.submitted_answers)).toContain(markerB);
        expect(JSON.stringify(attempt.submitted_answers)).not.toContain(
          markerC,
        );

        const saveReceipts = await sql`
          select question_id, client_seq, accepted_version
            from exam_answer_save_receipts
           where attempt_id = ${old.attemptId}
           order by client_seq
        `;
        expect(saveReceipts.map((row) => row.client_seq)).toEqual([1, 2]);
        expect(
          saveReceipts.every((row) => row.question_id === questionOne),
        ).toBe(true);

        const grading = await sql`
          select question_id, status, candidate_answer
            from attempt_grading_entries
           where attempt_id = ${old.attemptId}
           order by question_id
        `;
        expect(grading).toHaveLength(2);
        const firstEntry = grading.find(
          (row) => row.question_id === questionOne,
        );
        const secondEntry = grading.find(
          (row) => row.question_id === questionTwo,
        );
        expect(firstEntry?.status).toBe("pending_manual");
        expect(JSON.stringify(firstEntry?.candidate_answer)).toContain(markerB);
        expect(secondEntry?.status).toBe("pending_manual");
        expect(secondEntry?.candidate_answer).toBeNull();

        const commandReceipts = await sql`
          select outcome, result_payload
            from attempt_command_receipts
           where attempt_id = ${old.attemptId}
             and command_type = 'lease_takeover'
        `;
        expect(commandReceipts).toHaveLength(1);
        expect(commandReceipts[0]!.outcome).toBe("applied");
        expect(commandReceipts[0]!.result_payload.previousGeneration).toBe(0);
        expect(commandReceipts[0]!.result_payload.generation).toBe(1);
        expect(commandReceipts[0]!.result_payload.handoffId).toBeTruthy();

        const leases = await sql`
          select generation, revoked_at, superseded_at
            from attempt_leases
           where attempt_id = ${old.attemptId}
           order by generation
        `;
        expect(leases).toHaveLength(2);
        expect(leases[0]!.generation).toBe(0);
        expect(leases[0]!.superseded_at).not.toBeNull();
        expect(leases[1]!.generation).toBe(1);
        expect(leases[1]!.revoked_at).toBeNull();
        expect(leases[1]!.superseded_at).toBeNull();

        const handoffs = await sql`
          select id, generation, operation_id, consumed_at
            from attempt_lease_handoffs
           where attempt_id = ${old.attemptId}
        `;
        expect(handoffs).toHaveLength(1);
        expect(handoffs[0]!.generation).toBe(1);
        expect(handoffs[0]!.consumed_at).not.toBeNull();

        const audits = await sql`
          select action, target_id, metadata
            from audit_logs
           where target_id = ${old.attemptId}
             and action = 'attempt.lease.takeover'
        `;
        expect(audits).toHaveLength(1);
        expect(audits[0]!.metadata.previousGeneration).toBe(0);
        expect(audits[0]!.metadata.generation).toBe(1);
        expect(audits[0]!.metadata.handoffId).toBe(handoffs[0]!.id);
      });
    } finally {
      await oldContext.close();
      await newContext.close();
    }
  });

  test("recovery delivery: same-shape request, HttpOnly device cookie, approve revokes old session, claim reissues and audits", async ({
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
    // The candidate exam list is enrollment-driven (F-05: staff enrollment is
    // the non-queue roster entry path; no attempt is needed for this leg).
    const enroll = await adminPost(
      request,
      adminToken,
      `/api/exams/${seeded.examId}/enrollments`,
      { candidateIds: [roster.candidateProfileId] },
    );
    expect(enroll.status(), await enroll.text()).toBe(200);

    const oldContext = await browser.newContext();
    const newContext = await browser.newContext();
    const unknownContext = await browser.newContext();
    try {
      await redeemRosterInContext(oldContext, credential);

      // ── Same-shape recovery-request for a real and an unknown selector.
      const realRequest = await newContext.request.post(
        `${BASE_URL}/api/admission-sessions/recovery-request`,
        { data: { examId: seeded.examId, registrationKey } },
      );
      expect(realRequest.status(), await realRequest.text()).toBe(200);
      const realBody = (await realRequest.json()) as {
        requestId: string;
        expiresAt: string;
      };
      expect(realBody.requestId).toBeTruthy();
      expect(cookieFrom(realRequest, "recovery-device")).toBeTruthy();
      // The recovery-device cookie is path-scoped to /api/admission-sessions;
      // read the whole jar so path filtering cannot hide it.
      const cookiesAfterRequest = await newContext.cookies();
      expect(
        cookiesAfterRequest.some(
          (cookie) =>
            cookie.name === "recovery-device" && cookie.httpOnly === true,
        ),
      ).toBe(true);

      const unknownRequest = await unknownContext.request.post(
        `${BASE_URL}/api/admission-sessions/recovery-request`,
        {
          data: {
            examId: seeded.examId,
            registrationKey: `${unique}-unknown-selector`,
          },
        },
      );
      expect(unknownRequest.status(), await unknownRequest.text()).toBe(200);
      const unknownBody = (await unknownRequest.json()) as {
        requestId: string;
        expiresAt: string;
      };
      expect(Object.keys(unknownBody).sort()).toEqual(
        Object.keys(realBody).sort(),
      );
      expect(unknownBody.requestId).not.toBe(realBody.requestId);

      const requestRows = await withE2eDb(
        async (sql) =>
          await sql`
            select id, approved_at, consumed_at, new_session_id
              from admission_session_recovery_requests
             where exam_id = ${seeded.examId}
          `,
      );
      expect(requestRows).toHaveLength(1);
      expect(requestRows[0]!.id).toBe(realBody.requestId);

      // ── Admin approves: the old session is revoked in the same transaction.
      const approve = await adminPost(
        request,
        adminToken,
        `/api/exams/${seeded.examId}/admission-sessions/recovery-requests/${realBody.requestId}/approve`,
      );
      expect(approve.status(), await approve.text()).toBe(200);
      const oldAfter = await oldContext.request.get(
        `${BASE_URL}/api/candidate/exams`,
      );
      expect(oldAfter.status()).toBe(401);

      // ── New device claims: admission-session cookie issued, recovery cookie
      // cleared, no token in the response.
      const claim = await newContext.request.post(
        `${BASE_URL}/api/admission-sessions/recovery-claim`,
        { data: { requestId: realBody.requestId } },
      );
      expect(claim.status(), await claim.text()).toBe(200);
      const claimBody = (await claim.json()) as {
        reissued: boolean;
        examId: string;
      };
      expect(claimBody).toMatchObject({
        reissued: true,
        examId: seeded.examId,
      });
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
      const list = await newContext.request.get(
        `${BASE_URL}/api/candidate/exams`,
      );
      expect(list.status(), await list.text()).toBe(200);
      expect((await list.json()) as Array<{ examId: string }>).toContainEqual(
        expect.objectContaining({ examId: seeded.examId }),
      );

      // ── Persisted credential/audit facts.
      await withE2eDb(async (sql) => {
        const sessions = await sql`
          select id, revoked_at
            from admission_sessions
           where exam_id = ${seeded.examId}
           order by created_at
        `;
        expect(sessions).toHaveLength(2);
        expect(sessions[0]!.revoked_at).not.toBeNull();
        expect(sessions[1]!.revoked_at).toBeNull();

        const requestRow = (
          await sql`
            select approved_at, consumed_at, new_session_id
              from admission_session_recovery_requests
             where id = ${realBody.requestId}
          `
        )[0]!;
        expect(requestRow.approved_at).not.toBeNull();
        expect(requestRow.consumed_at).not.toBeNull();
        expect(requestRow.new_session_id).toBe(sessions[1]!.id);

        const audits = await sql`
          select action, target_id, metadata
            from audit_logs
           where action = 'admission.session.reissue'
             and metadata->>'examId' = ${seeded.examId}
        `;
        expect(audits).toHaveLength(2);
        expect(audits.some((row) => row.target_id === sessions[0]!.id)).toBe(
          true,
        );
        expect(audits.some((row) => row.target_id === sessions[1]!.id)).toBe(
          true,
        );
        for (const row of audits) {
          expect(JSON.stringify(row.metadata)).not.toMatch(/token|digest/i);
        }
      });
    } finally {
      await oldContext.close();
      await newContext.close();
      await unknownContext.close();
    }
  });
});
