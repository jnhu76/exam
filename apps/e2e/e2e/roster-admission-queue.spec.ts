import { test, expect, type APIRequestContext } from "@playwright/test";
import { seedExam } from "../lib/seed";
import {
  adminApiToken,
  adminPost,
  answerTrueFalse,
  rosterPilotEnabled,
  submitExam,
  waitForSaveSaved,
} from "../lib/flow";

/**
 * #645 S5 — roster admission on a PUBLISHED QUEUE exam, browser-level (L4).
 *
 * Deployment shape: the PILOT lane launches the API with
 * PRODUCT_CAPABILITIES_APPEND=admission.roster,attempt.single_device
 * (scripts/e2e/run.sh is the E2E env authority), the Standard preset, and no
 * per-spec server env. The default/CI Standard lane (no append) SKIPS this
 * spec after checking the deployed public-config.
 *
 * Journey:
 *   1. staff enables roster admission on the seeded PUBLISHED paper (the
 *      reverse order command; the frozen snapshot is attachment-free) and
 *      registers two roster entries + credentials through the admin API —
 *      the staff console has no roster UI yet (documented UI gap);
 *   2. R1 redeems over the API and joins the queue FIRST (the deterministic
 *      batch-1 anchor);
 *   3. R2 redeems INSIDE the browser context (context.request → the HttpOnly
 *      admission-session cookie lands in that context's cookie jar — there
 *      is no redemption page, documented UI gap) and then runs the real
 *      candidate pages: start page → queue panel WAITING (batch 2) →
 *      released → take → answer a question and wait for the save ack →
 *      submit → result page shows the truthful no-self-service
 *      confirmation (Q8-a: roster candidates have no self-service result).
 *
 * All waiting is product polling / waitForURL — no sleeps. Terminal facts
 * are asserted through the persisted projections: the operator admissions
 * view (exam_admissions), the score list (graded attempt) and the audit log
 * (roster/credential facts). Cross-organization isolation needs a second
 * organization, which the single-tenant deployment does not provision; that
 * dimension is covered by the L2 API tests (roster/credential/binding
 * foreign-org 404s).
 */

const BASE_URL = process.env.E2E_BASE_URL ?? "http://localhost:3000";
const QUEUE_WAITING_TEXT = "排队等待入场中";

interface RosterEntryResponse {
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
): Promise<RosterEntryResponse> {
  const res = await adminPost(
    request,
    adminToken,
    `/api/exams/${examId}/roster`,
    {
      registrationKey: key,
      snapshot: { name },
    },
  );
  expect(res.status()).toBe(201);
  return (await res.json()) as RosterEntryResponse;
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
      operationId: `e2e-op-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      ttlSeconds: 3600,
    },
  );
  expect(res.status()).toBe(201);
  const body = (await res.json()) as {
    token: string | null;
    newlyIssued: boolean;
  };
  expect(body.newlyIssued).toBe(true);
  expect(typeof body.token).toBe("string");
  return body.token!;
}

test.describe("roster admission queue journey (#645)", () => {
  test("staff registers → candidate redeems → waits → released → takes, saves, submits", async ({
    browser,
    request,
  }) => {
    if (!(await rosterPilotEnabled(request))) {
      test.skip(
        true,
        "verified: the deployment public config explicitly disables both admission.roster and attempt.single_device (default lane); the pilot lane runs with the append pair and skips nothing",
      );
    }
    const adminToken = await adminApiToken(request);
    const exam = await seedExam(request, "roster-q", {
      requireQueue: { batchSize: 1, batchInterval: 10 },
      objectiveQuestionCount: 2,
      questionScore: 10,
      passingScore: 0,
      totalScore: 20,
    });

    // ── 1. Enable roster admission on the published paper (staff command).
    const enable = await adminPost(
      request,
      adminToken,
      `/api/exams/${exam.examId}/roster-admission/enable`,
    );
    expect(enable.status()).toBe(200);

    const r1 = await registerRosterEntry(
      request,
      adminToken,
      exam.examId,
      "e2e-roster-r1",
      "Roster R1",
    );
    const r2 = await registerRosterEntry(
      request,
      adminToken,
      exam.examId,
      "e2e-roster-r2",
      "Roster R2",
    );
    // Materialization is part of registration (single roster write path).
    expect(r1.status).toBe("claimed");
    expect(r2.status).toBe("claimed");
    expect(r1.candidateProfileId).not.toBeNull();
    expect(r2.candidateProfileId).not.toBeNull();

    const c1 = await issueCredential(request, adminToken, exam.examId, r1.id);
    const c2 = await issueCredential(request, adminToken, exam.examId, r2.id);

    // Staff enrolls the materialized roster profiles. This is the documented
    // non-queue entry path (root-cause note F-05): the candidate pages and
    // the exam list are enrollment-driven, while the queue join itself
    // remains the admission authority. (The staff console has no roster UI
    // yet — UI gap recorded in the slice notes.)
    const enroll = await adminPost(
      request,
      adminToken,
      `/api/exams/${exam.examId}/enrollments`,
      { candidateIds: [r1.candidateProfileId, r2.candidateProfileId] },
    );
    expect(enroll.status()).toBe(200);

    // ── 2. R1 anchors batch 1 over the API (deterministic release anchor).
    const redeem1 = await request.post(
      `${BASE_URL}/api/admission-sessions/redeem`,
      { data: { token: c1 } },
    );
    expect(redeem1.status()).toBe(200);
    const c1Session = (redeem1.headers()["set-cookie"] ?? "").match(
      /admission-session=([^;]+)/,
    )?.[1];
    expect(c1Session).toBeTruthy();
    const join1 = await request.post(
      `${BASE_URL}/api/attempts/${exam.examId}/queue`,
      { headers: { Cookie: `admission-session=${c1Session}` } },
    );
    expect(join1.status()).toBe(200);
    expect(((await join1.json()) as { status: string }).status).toBe("ready");

    // ── 3. R2 in the browser: redeem inside the context (cookie jar), then
    // the real candidate pages.
    const context = await browser.newContext();
    try {
      const redeem2 = await context.request.post(
        `${BASE_URL}/api/admission-sessions/redeem`,
        { data: { token: c2 } },
      );
      expect(redeem2.status()).toBe(200);
      const cookies = await context.cookies(BASE_URL);
      expect(
        cookies.some(
          (c) => c.name === "admission-session" && c.httpOnly === true,
        ),
      ).toBe(true);

      const page = await context.newPage();
      // No login: the session-restore probe (/auth/me) resolves the roster
      // principal via the admission-session cookie.
      await page.goto(`${BASE_URL}/exam/${exam.examId}/start`);
      await expect(page.getByTestId("exam-start-btn")).toBeVisible();
      await page.getByTestId("exam-start-btn").click();

      // Batch 2 → the waiting panel renders until the interval elapses.
      await expect(page.getByTestId("exam-queue-panel")).toBeVisible();
      await expect(page.getByTestId("exam-queue-panel")).toContainText(
        QUEUE_WAITING_TEXT,
      );
      // Demand-driven release: the page auto-enters the exam at the next
      // poll after the batch interval (product polling, no sleeps in the
      // spec).
      await page.waitForURL(/\/exam\/[^/]+\/take$/, { timeout: 30_000 });
      await page
        .getByTestId("take-question-section")
        .waitFor({ state: "visible" });

      // Answer one question and wait for the product save acknowledgement.
      await answerTrueFalse(page, true);
      await waitForSaveSaved(page);
      await submitExam(page);

      // Q8-a: the roster candidate's result page is the truthful submission
      // confirmation (no self-service score; staff deliver after publish).
      await expect(page.getByTestId("result-no-self-service")).toBeVisible();
      const segments = new URL(page.url()).pathname.split("/");
      const resultAttemptId = segments[segments.indexOf("exam") + 1]!;
      expect(resultAttemptId).toBeTruthy();
    } finally {
      await context.close();
    }

    // ── Terminal facts through the persisted projections ─────────────
    // Operator admissions view (exam_admissions): both roster candidates are
    // in the durable queue; R2's membership is consumed by the attempt.
    const admissionsRes = await request.get(
      `${BASE_URL}/api/admin/exams/${exam.examId}/admissions`,
      { headers: { Cookie: `auth-token=${adminToken}` } },
    );
    expect(admissionsRes.status()).toBe(200);
    const admissions = (await admissionsRes.json()) as {
      items: Array<{
        candidateId: string;
        status: string;
        consumedAttemptId: string | null;
      }>;
    };
    const r1Row = admissions.items.find(
      (i) => i.candidateId === r1.candidateProfileId,
    );
    const r2Row = admissions.items.find(
      (i) => i.candidateId === r2.candidateProfileId,
    );
    expect(r1Row?.status).toBe("admitted");
    expect(r2Row?.status).toBe("consumed");
    expect(r2Row?.consumedAttemptId).toBeTruthy();

    // Staff closes the exam (terminal wrap-up), then the management score
    // list is readable — it 409s while the exam window is still open
    // (EXAM_NOT_FINISHED), so closing is the honest operator step.
    const close = await adminPost(
      request,
      adminToken,
      `/api/exams/${exam.examId}/close`,
    );
    expect(close.status()).toBe(200);

    // Score list: the roster candidate's auto-graded attempt is present.
    const scoresRes = await request.get(
      `${BASE_URL}/api/exams/${exam.examId}/scores`,
      { headers: { Cookie: `auth-token=${adminToken}` } },
    );
    expect(scoresRes.status()).toBe(200);
    const scores = (await scoresRes.json()) as {
      items: Array<{
        candidateId: string;
        candidateName: string;
        score: number;
      }>;
    };
    const gradedRow = scores.items.find(
      (i) => i.candidateId === r2.candidateProfileId,
    );
    // Presence in the score list means the attempt is graded; the unbound
    // roster profile projects the established placeholder name.
    expect(gradedRow).toBeDefined();
    expect(gradedRow!.score).toBeGreaterThan(0);
    expect(gradedRow!.candidateName).toBe("-");

    // Audit: the staff-side admission facts landed (roster register ×2,
    // credential issue ×2, roster enable under exam.update).
    const auditRes = await request.get(
      `${BASE_URL}/api/admin/audit-logs?action=admission.roster.register&limit=50`,
      { headers: { Cookie: `auth-token=${adminToken}` } },
    );
    expect(auditRes.status()).toBe(200);
    const audit = (await auditRes.json()) as {
      items: Array<{ action: string }>;
    };
    expect(audit.items.length).toBeGreaterThanOrEqual(2);
    expect(
      audit.items.every((i) => i.action === "admission.roster.register"),
    ).toBe(true);
  });
});
