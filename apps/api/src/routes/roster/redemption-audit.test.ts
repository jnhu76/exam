import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { schema } from "@exam/db/schema/pg";
import { generateToken, hashToken } from "@exam/auth/tokens";
import { createExamRosterRepo } from "@exam/db/repository/examRosterRepo";
import { createAdmissionCredentialRepo } from "@exam/db/repository/admissionCredentialRepo";
import { resetRuntimeConfigForTest } from "../../config/runtimeConfig.js";
import { resetResolvedProductConfigurationForTest } from "../../product/compositionRoot.js";
import type { TestContext } from "../testHelpers.js";
import { buildTestApp } from "../testHelpers.js";
import admissionRedemptionRoutes from "../admissionRedemption.js";

/**
 * ADR-030 D4/D5 (#645) — redemption audit atomicity over real PostgreSQL.
 *
 * The success-path audit shape is asserted in admission-journey.test.ts. This
 * file owns the FAILURE contract: the audit row is written inside the SAME
 * transaction as the credential CAS, profile materialization, enrollment and
 * session creation, so an audit write failure rolls the whole redemption
 * back — no consumed credential, no session, no partially materialized row.
 *
 * Failure injection sits at the audit-writer boundary (the transaction's
 * external collaborator), not inside the route.
 */

const ORIGINAL_APPEND = process.env.PRODUCT_CAPABILITIES_APPEND;
const auditControl = vi.hoisted(() => ({ fail: false }));

vi.mock("../../audit/auditWriter.js", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    recordAtomicHttpAudit: async () => {
      if (auditControl.fail) {
        throw new Error("injected atomic audit failure");
      }
    },
  };
});

let ctx: TestContext;
let examId: string;
let rosterEntryId: string;
let credentialId: string;
let token: string;

beforeAll(async () => {
  process.env.PRODUCT_CAPABILITIES_APPEND =
    "admission.roster,attempt.single_device";
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
  ctx = await buildTestApp(async (fastify) => {
    await fastify.register(admissionRedemptionRoutes);
  });

  const now = new Date();
  const courseId = randomUUID();
  await ctx.db.insert(schema.courses).values({
    id: courseId,
    organizationId: ctx.org.id,
    name: "Redemption Audit Course",
    code: `RA-${courseId.slice(0, 4)}`,
    description: "",
    createdAt: now,
    updatedAt: now,
  });
  examId = randomUUID();
  await ctx.db.insert(schema.exams).values({
    id: examId,
    organizationId: ctx.org.id,
    title: "Redemption Audit Exam",
    description: "",
    courseId,
    status: "published",
    timingMode: "timed_window",
    durationMinutes: 60,
    openAt: now,
    closeAt: new Date(now.getTime() + 86_400_000),
    passingScore: 0,
    totalScore: 100,
    questionSelectionMode: "manual",
    questionIds: [],
    questionSnapshot: [],
    controlFlags: {
      requireQueue: false,
      requireRosterAdmission: true,
      requireSingleActiveDevice: false,
    },
    retakePolicy: "unlimited",
    scoreStrategy: "highest",
    maxAttempts: 1,
    resultPublicationMode: "immediate",
    createdAt: now,
    updatedAt: now,
  } as never);

  const tenant = { organizationId: ctx.org.id };
  const entry = await createExamRosterRepo(ctx.db).registerEntry(tenant, {
    examId,
    registrationKey: `redemption-audit-${randomUUID().slice(0, 8)}`,
    snapshot: { name: "审计回滚考生" },
    now,
  });
  rosterEntryId = entry.id;

  token = generateToken();
  const issued = await createAdmissionCredentialRepo(ctx.db).issue(tenant, {
    examId,
    rosterEntryId,
    tokenDigest: hashToken(token),
    issuedAt: now,
    expiresAt: new Date(now.getTime() + 3_600_000),
    issuedBy: ctx.admin.id,
    operationId: `op-${randomUUID()}`,
  });
  credentialId = issued.row.id;
}, 120_000);

afterAll(async () => {
  await ctx.cleanup();
  if (ORIGINAL_APPEND === undefined) {
    delete process.env.PRODUCT_CAPABILITIES_APPEND;
  } else {
    process.env.PRODUCT_CAPABILITIES_APPEND = ORIGINAL_APPEND;
  }
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
}, 60_000);

describe("admission credential redemption audit atomicity", () => {
  it("rolls back consumption, materialization and session when the audit write fails", async () => {
    auditControl.fail = true;
    try {
      const failed = await ctx.app.inject({
        method: "POST",
        url: "/api/admission-sessions/redeem",
        payload: { token },
      });
      expect(failed.statusCode, failed.body).toBe(500);
    } finally {
      auditControl.fail = false;
    }

    const credentials = await ctx.db
      .select()
      .from(schema.admissionCredentials)
      .where(eq(schema.admissionCredentials.id, credentialId));
    expect(credentials[0]!.consumedAt).toBeNull();

    const sessions = await ctx.db
      .select()
      .from(schema.admissionSessions)
      .where(eq(schema.admissionSessions.examId, examId));
    expect(sessions).toHaveLength(0);

    const audits = await ctx.db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.action, "admission.credential.redeem"));
    expect(audits).toHaveLength(0);

    const entries = await ctx.db
      .select()
      .from(schema.examRosterEntries)
      .where(eq(schema.examRosterEntries.id, rosterEntryId));
    expect(entries[0]!.status).toBe("registered");
    expect(entries[0]!.candidateProfileId).toBeNull();

    // The rollback left the credential fully usable: the SAME token redeems.
    const retried = await ctx.app.inject({
      method: "POST",
      url: "/api/admission-sessions/redeem",
      payload: { token },
    });
    expect(retried.statusCode, retried.body).toBe(200);
  });
});
