import { randomUUID } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setupIsolatedTestDb } from "@exam/db/testIsolation";
import { resolveTestDbUrl } from "@exam/db/testDb";
import { schema } from "@exam/db/schema/pg";
import { resetRuntimeConfigForTest } from "../config/runtimeConfig.js";
import {
  getResolvedProductConfiguration,
  resetResolvedProductConfigurationForTest,
} from "../product/compositionRoot.js";
import { buildTestApp, publishResultsViaApi } from "./testHelpers.js";
import type { TestContext } from "./testHelpers.js";
import courseRoutes from "./course.js";
import questionRoutes from "./question.js";
import examRoutes from "./exam.js";
import attemptRoutes from "./attempts.js";
import admissionRosterRoutes from "./admissionRoster.js";
import admissionRedemptionRoutes from "./admissionRedemption.js";
import { exportRoutes } from "./export.js";
import {
  DEFAULT_CONTROL_FLAGS,
  buildExamPayload,
  ensureCandidateProfile,
  enrollCandidateForExam,
} from "./attempts/__tests__/attempts.testHelpers.js";

/**
 * Publication gate for the staff score-DELIVERY export — scoped to ROSTER
 * exams (Owner ruling 2026-11-29 rework order; ADR-030 D6 + the corrected
 * ADR-005 2026-11-29 amendment).
 *
 *   a) a mixed account+roster exam with every ADR-005 export condition
 *      satisfied but `resultsPublishedAt IS NULL` → 409
 *      `EXAM_RESULTS_NOT_PUBLISHED`, JSON (not CSV), no `export_scores`
 *      audit row; the shared ADR-005 verdict (canceled > unresolved >
 *      not-ended) keeps its precedence over the publication gate;
 *   b) while STILL unpublished, the trial capability append is withdrawn and
 *      a second app is rebuilt on the same database: the gate is judged by
 *      the frozen exam-row `controlFlags.requireRosterAdmission`, not the
 *      deployment capability switch, so the same Admin gets the same 409;
 *   c) after `publish-results`, the same Admin exports BOTH candidate
 *      classes — account candidate real name + score, roster candidate
 *      formula-escaped `"-"` placeholder + score — in one CSV with exactly
 *      one `export_scores` audit row;
 *   d) an ordinary account-only exam (roster NOT enabled) keeps the
 *      ADR-005 export conditions alone: ended + graded + unpublished → 200
 *      (the export.test.ts baseline).
 *
 * Real PostgreSQL (isolated schema). The publication check is in the export
 * ROUTE, not in the shared `resolveAdminResultsAccess`: the admin score list
 * and pre-publication management surfaces stay available.
 */

const ORIGINAL_PRESET = process.env.PRODUCT_PRESET;
const ORIGINAL_APPEND = process.env.PRODUCT_CAPABILITIES_APPEND;

let iso: Awaited<ReturnType<typeof setupIsolatedTestDb>>;
let appA: TestContext;
let appB: TestContext | null = null;
let courseId: string;
let questionId: string;
let candidateProfileId: string;

let mixedExamId: string;

const routePlugin: FastifyPluginAsync = async (fastify) => {
  await fastify.register(courseRoutes);
  await fastify.register(questionRoutes);
  await fastify.register(examRoutes, { prefix: "" });
  await fastify.register(attemptRoutes);
  await fastify.register(admissionRosterRoutes);
  await fastify.register(admissionRedemptionRoutes);
  await fastify.register(exportRoutes);
};

function usePairAppended(): void {
  process.env.PRODUCT_PRESET = "standard";
  process.env.PRODUCT_CAPABILITIES_APPEND =
    "admission.roster,attempt.single_device";
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
}

function adminCookies(app: TestContext) {
  return { cookies: { "auth-token": app.adminToken } };
}

function cookieFrom(
  response: { headers: Record<string, unknown> },
  name: string,
): string {
  const value = maybeCookieFrom(response, name);
  if (value === null) throw new Error(`${name} cookie missing from response`);
  return value;
}

function maybeCookieFrom(
  response: { headers: Record<string, unknown> },
  name: string,
): string | null {
  const setCookie = response.headers["set-cookie"] as unknown;
  const lines = Array.isArray(setCookie) ? setCookie : [setCookie];
  const line = lines.find((entry) => String(entry).startsWith(`${name}=`)) as
    | string
    | undefined;
  if (!line) return null;
  return line.split(";")[0]!.split("=").slice(1).join("=");
}

async function createPublishedExam(
  app: TestContext,
  title: string,
  controlFlags: Record<string, unknown> = {
    ...DEFAULT_CONTROL_FLAGS,
    requireSingleActiveDevice: true,
  },
): Promise<string> {
  const created = await app.app.inject({
    method: "POST",
    url: "/api/exams",
    payload: buildExamPayload({
      title,
      courseId,
      questionIds: [questionId],
      totalScore: 100,
      passingScore: 60,
      controlFlags,
    }),
    ...adminCookies(app),
  });
  expect(created.statusCode, created.body).toBe(201);
  const examId = created.json().id as string;
  const publish = await app.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/publish`,
    ...adminCookies(app),
  });
  expect(publish.statusCode, publish.body).toBe(200);
  return examId;
}

async function startAttempt(
  app: TestContext,
  examId: string,
  session: { cookieName: string; cookieValue: string },
): Promise<{ attemptId: string; leaseToken: string | null }> {
  const start = await app.app.inject({
    method: "POST",
    url: `/api/attempts/${examId}/start`,
    cookies: { [session.cookieName]: session.cookieValue },
  });
  expect(start.statusCode, start.body).toBe(201);
  const attemptId = start.json().id as string;
  return {
    attemptId,
    leaseToken: maybeCookieFrom(start, `attempt-lease.${attemptId}`),
  };
}

async function saveAnswer(
  app: TestContext,
  attemptId: string,
  session: { cookieName: string; cookieValue: string },
  leaseToken: string | null,
  answer: unknown,
): Promise<void> {
  const save = await app.app.inject({
    method: "POST",
    url: `/api/attempts/${attemptId}/answers/${questionId}`,
    payload: {
      attemptId,
      questionId,
      answer,
      clientSeq: 1,
      clientSavedAt: new Date().toISOString(),
      baseVersion: 0,
    },
    cookies: {
      [session.cookieName]: session.cookieValue,
      ...(leaseToken === null
        ? {}
        : { [`attempt-lease.${attemptId}`]: leaseToken }),
    },
  });
  expect(save.statusCode, save.body).toBe(200);
  expect(save.json().accepted).toBe(true);
}

async function submitAttempt(
  app: TestContext,
  attemptId: string,
  session: { cookieName: string; cookieValue: string },
  leaseToken: string | null,
): Promise<void> {
  const submit = await app.app.inject({
    method: "POST",
    url: `/api/attempts/${attemptId}/submit`,
    cookies: {
      [session.cookieName]: session.cookieValue,
      ...(leaseToken === null
        ? {}
        : { [`attempt-lease.${attemptId}`]: leaseToken }),
    },
  });
  expect(submit.statusCode, submit.body).toBe(200);
  expect(submit.json().status).toBe("graded");
}

async function closeExam(app: TestContext, examId: string): Promise<void> {
  const close = await app.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/close`,
    payload: {},
    ...adminCookies(app),
  });
  expect(close.statusCode, close.body).toBe(200);
}

async function exportAudits(app: TestContext, examId: string) {
  const rows = await app.db
    .select()
    .from(schema.auditLogs)
    .where(
      and(
        eq(schema.auditLogs.action, "export_scores"),
        eq(schema.auditLogs.targetId, examId),
      ),
    );
  return rows;
}

beforeAll(async () => {
  usePairAppended();
  iso = await setupIsolatedTestDb({
    namespace: "export-pub-gate",
    databaseUrl: resolveTestDbUrl(),
  });
  appA = await buildTestApp(routePlugin, {
    databaseUrl: iso.databaseUrl,
    schemaName: iso.schemaName,
  });

  const now = new Date();
  courseId = randomUUID();
  await appA.db.insert(schema.courses).values({
    id: courseId,
    organizationId: appA.org.id,
    name: "Export Publication Gate Course",
    code: `EPG-${courseId.slice(0, 4)}`,
    description: "",
    createdAt: now,
    updatedAt: now,
  });
  questionId = randomUUID();
  await appA.db.insert(schema.questions).values({
    id: questionId,
    organizationId: appA.org.id,
    courseId,
    type: "true_false",
    content: "1+1=2",
    contentDocument: null,
    answerMode: null,
    options: [],
    standardAnswer: true,
    attachments: [],
    score: 100,
    difficulty: 1,
    tags: [],
    gradingRule: {
      multiSelectScoring: "all_correct_full",
      fillBlankMatchMode: "exact",
    },
    rubric: null,
    createdAt: now,
    updatedAt: now,
  } as never);
  candidateProfileId = await ensureCandidateProfile(appA);
}, 180_000);

afterAll(async () => {
  appB?.setNow(null);
  appA.setNow(null);
  if (appB) await appB.cleanup();
  await appA.cleanup();
  await iso.cleanup();
  if (ORIGINAL_PRESET === undefined) delete process.env.PRODUCT_PRESET;
  else process.env.PRODUCT_PRESET = ORIGINAL_PRESET;
  if (ORIGINAL_APPEND === undefined) {
    delete process.env.PRODUCT_CAPABILITIES_APPEND;
  } else {
    process.env.PRODUCT_CAPABILITIES_APPEND = ORIGINAL_APPEND;
  }
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
}, 30_000);

describe("staff score-delivery export publication gate (roster exams)", () => {
  it("a) mixed roster exam: shared-verdict precedence, then 409 pre-publication with zero export audits", async () => {
    mixedExamId = await createPublishedExam(
      appA,
      `Mixed Delivery ${randomUUID().slice(0, 6)}`,
    );
    const enable = await appA.app.inject({
      method: "POST",
      url: `/api/exams/${mixedExamId}/roster-admission/enable`,
      ...adminCookies(appA),
    });
    expect(enable.statusCode, enable.body).toBe(200);

    // Account candidate: enroll + the established start/save/submit flow.
    await enrollCandidateForExam(appA, candidateProfileId, mixedExamId);
    const accountSession = {
      cookieName: "auth-token",
      cookieValue: appA.candidateToken,
    };
    const account = await startAttempt(appA, mixedExamId, accountSession);
    await saveAnswer(
      appA,
      account.attemptId,
      accountSession,
      account.leaseToken,
      true,
    );
    await submitAttempt(
      appA,
      account.attemptId,
      accountSession,
      account.leaseToken,
    );

    // Roster candidate: register + issue + redeem + enroll + start/save/submit.
    const register = await appA.app.inject({
      method: "POST",
      url: `/api/exams/${mixedExamId}/roster`,
      payload: {
        registrationKey: "export-gate-roster",
        snapshot: { name: "Roster Delivery Candidate" },
      },
      ...adminCookies(appA),
    });
    expect(register.statusCode, register.body).toBe(201);
    const issue = await appA.app.inject({
      method: "POST",
      url: `/api/exams/${mixedExamId}/admission-credentials`,
      payload: {
        rosterEntryId: register.json().id,
        operationId: `export-gate-${randomUUID()}`,
        ttlSeconds: 3600,
      },
      ...adminCookies(appA),
    });
    expect(issue.statusCode, issue.body).toBe(201);
    const redeem = await appA.app.inject({
      method: "POST",
      url: "/api/admission-sessions/redeem",
      payload: { token: issue.json().token },
    });
    expect(redeem.statusCode, redeem.body).toBe(200);
    const admissionSession = cookieFrom(redeem, "admission-session");
    const enrollRoster = await appA.app.inject({
      method: "POST",
      url: `/api/exams/${mixedExamId}/enrollments`,
      payload: { candidateIds: [register.json().candidateProfileId] },
      ...adminCookies(appA),
    });
    expect(enrollRoster.statusCode, enrollRoster.body).toBe(200);
    const rosterSession = {
      cookieName: "admission-session",
      cookieValue: admissionSession,
    };
    const roster = await startAttempt(appA, mixedExamId, rosterSession);
    // The roster candidate answers wrong to give a distinct score.
    await saveAnswer(
      appA,
      roster.attemptId,
      rosterSession,
      roster.leaseToken,
      false,
    );
    await submitAttempt(
      appA,
      roster.attemptId,
      rosterSession,
      roster.leaseToken,
    );

    // Shared-verdict precedence: graded-but-open is rejected as NOT-ENDED by
    // resolveAdminResultsAccess, not as unpublished by the publication gate.
    const notEnded = await appA.app.inject({
      method: "GET",
      url: `/api/exams/${mixedExamId}/export/scores`,
      ...adminCookies(appA),
    });
    expect(notEnded.statusCode).toBe(409);
    expect(notEnded.json().error.code).toBe("RESOURCE_CONFLICT");
    expect(notEnded.json().error.details?.reason).toBe("EXAM_NOT_FINISHED");

    // ADR-005 conditions are ALL satisfied (ended, no unresolved attempts,
    // graded data) except publication.
    await closeExam(appA, mixedExamId);
    expect(await exportAudits(appA, mixedExamId)).toHaveLength(0);

    const rejected = await appA.app.inject({
      method: "GET",
      url: `/api/exams/${mixedExamId}/export/scores`,
      ...adminCookies(appA),
    });
    expect(rejected.statusCode).toBe(409);
    expect(rejected.headers["content-type"]).toContain("application/json");
    expect(rejected.json().error.code).toBe("EXAM_RESULTS_NOT_PUBLISHED");
    expect(rejected.body).not.toContain("考生姓名");
    // The rejection path must not write the successful-export audit fact.
    expect(await exportAudits(appA, mixedExamId)).toHaveLength(0);
  }, 60_000);

  it("b) withdrawn trial append: a rebuilt app on the same DB still rejects the unpublished roster exam", async () => {
    // Still unpublished. Withdraw the deployment trial config and rebuild the
    // app on the SAME database (W4-b same-DB rebuild paradigm).
    delete process.env.PRODUCT_CAPABILITIES_APPEND;
    resetRuntimeConfigForTest();
    resetResolvedProductConfigurationForTest();
    appB = await buildTestApp(routePlugin, {
      databaseUrl: iso.databaseUrl,
      schemaName: iso.schemaName,
    });
    expect(getResolvedProductConfiguration().allows("admission.roster")).toBe(
      false,
    );
    expect(
      getResolvedProductConfiguration().allows("attempt.single_device"),
    ).toBe(false);

    // The idempotent seed upserts by username, so the rebuilt app mints its
    // token for the SAME admin identity that was rejected in (a).
    expect(appB.admin.id).toBe(appA.admin.id);

    const rejected = await appB.app.inject({
      method: "GET",
      url: `/api/exams/${mixedExamId}/export/scores`,
      ...adminCookies(appB),
    });
    expect(rejected.statusCode).toBe(409);
    expect(rejected.headers["content-type"]).toContain("application/json");
    expect(rejected.json().error.code).toBe("EXAM_RESULTS_NOT_PUBLISHED");
    expect(rejected.body).not.toContain("考生姓名");
    expect(await exportAudits(appB, mixedExamId)).toHaveLength(0);
  }, 60_000);

  it("c) after publish-results: the same Admin exports both candidate classes with one audit", async () => {
    const app = appB!;
    await publishResultsViaApi(app.app, app.adminToken, mixedExamId);

    const exported = await app.app.inject({
      method: "GET",
      url: `/api/exams/${mixedExamId}/export/scores`,
      ...adminCookies(app),
    });
    expect(exported.statusCode, exported.body).toBe(200);
    expect(exported.headers["content-type"]).toContain("text/csv");
    const lines: string[] = String(exported.body)
      .replace(/^\uFEFF/, "")
      .split(/\r?\n/)
      .filter((line: string) => line.length > 0);
    const header = lines[0]!.split(",");
    const nameIndex = header.indexOf("考生姓名");
    const scoreIndex = header.indexOf("成绩");
    const passedIndex = header.indexOf("及格状态");
    expect(nameIndex).toBeGreaterThanOrEqual(0);
    expect(scoreIndex).toBeGreaterThanOrEqual(0);
    const rows = lines.slice(1).map((line: string) => line.split(","));
    expect(rows).toHaveLength(2);

    // Account candidate: bound real name + full score + pass.
    const accountRow = rows.find(
      (row) => row[nameIndex] === appA.candidate.name,
    );
    expect(accountRow, `account row for ${appA.candidate.name}`).toBeDefined();
    expect(accountRow?.[scoreIndex]).toBe("100");
    expect(accountRow?.[passedIndex]).toBe("及格");

    // Roster candidate: the frozen enrollment snapshot name (ADR-030 D6),
    // zero score + fail.
    const rosterRow = rows.find(
      (row) => row[nameIndex] === "Roster Delivery Candidate",
    );
    expect(rosterRow).toBeDefined();
    expect(rosterRow?.[scoreIndex]).toBe("0");
    expect(rosterRow?.[passedIndex]).toBe("不及格");

    const audits = await exportAudits(app, mixedExamId);
    expect(audits).toHaveLength(1);
    expect(audits[0]!.actorId).toBe(appA.admin.id);
    expect(audits[0]!.targetType).toBe("exam");
    expect(audits[0]!.metadata).toMatchObject({ format: "csv", rowCount: 2 });
    // No signing/receipt vocabulary in the fact ("exported", not "delivered").
    expect(JSON.stringify(audits[0]!.metadata)).not.toMatch(
      /signed|received|delivered/i,
    );
  }, 60_000);

  it("d) ordinary account exam (roster not enabled): ended + graded + unpublished → 200", async () => {
    const app = appB!;
    const ordinaryExamId = await createPublishedExam(
      app,
      `Ordinary Delivery ${randomUUID().slice(0, 6)}`,
      { ...DEFAULT_CONTROL_FLAGS, requireSingleActiveDevice: false },
    );

    await enrollCandidateForExam(app, candidateProfileId, ordinaryExamId);
    const accountSession = {
      cookieName: "auth-token",
      cookieValue: appA.candidateToken,
    };
    const attempt = await startAttempt(app, ordinaryExamId, accountSession);
    await saveAnswer(
      app,
      attempt.attemptId,
      accountSession,
      attempt.leaseToken,
      true,
    );
    await submitAttempt(
      app,
      attempt.attemptId,
      accountSession,
      attempt.leaseToken,
    );
    await closeExam(app, ordinaryExamId);

    // Unpublished results do NOT block an ordinary exam's export: ADR-005's
    // conditions alone decide (the restored export.test.ts baseline).
    const exported = await app.app.inject({
      method: "GET",
      url: `/api/exams/${ordinaryExamId}/export/scores`,
      ...adminCookies(app),
    });
    expect(exported.statusCode, exported.body).toBe(200);
    const dataRows: string[] = exported.body
      .replace(/^\uFEFF/, "")
      .split(/\r?\n/)
      .filter((line: string) => line.length > 0)
      .slice(1);
    expect(dataRows).toHaveLength(1);
    expect(exported.body).toContain(appA.candidate.name);
    expect(await exportAudits(app, ordinaryExamId)).toHaveLength(1);
  }, 60_000);
});
