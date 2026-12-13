import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { RequestContext } from "@exam/domain";
import { schema } from "@exam/db/schema/pg";
import { createAdmissionCredentialRepo } from "@exam/db/repository/admissionCredentialRepo";
import { createAdmissionSessionRepo } from "@exam/db/repository/admissionSessionRepo";
import { resetRuntimeConfigForTest } from "../../config/runtimeConfig.js";
import { resetResolvedProductConfigurationForTest } from "../../product/compositionRoot.js";
import type { TestContext } from "../testHelpers.js";
import { buildTestApp } from "../testHelpers.js";
import admissionRosterRoutes from "../admissionRoster.js";

/**
 * ADR-031 D2.3/D11.1/D12 (#645, C3.2a): provisional (unrostered) admission
 * tickets are issued and revoked through the SAME exam-scoped command
 * surface as roster tickets.
 *
 * Level justification: the deployment-ceiling gate, exam-state/flag/entry-
 * window judgments and the audit provenance are API-level contracts; the
 * storage invariants are pinned in the repository tests.
 *
 * The deployment appends ONLY `admission.provisional` (no roster pair):
 * registering the capability is what makes a provisional commitment legal,
 * and provisional issuance must not depend on the roster capability (D11.1,
 * Acceptance 12/18).
 */

const ORIGINAL_PRESET = process.env.PRODUCT_PRESET;
const ORIGINAL_APPEND = process.env.PRODUCT_CAPABILITIES_APPEND;

const FIXED_NOW = new Date("2026-06-01T09:00:00.000Z");
const HOUR_MS = 60 * 60 * 1_000;

let ctx: TestContext;
let courseId: string;

function useProvisionalAppended(): void {
  process.env.PRODUCT_CAPABILITIES_APPEND = "admission.provisional";
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
}

function useDefaultCeiling(): void {
  delete process.env.PRODUCT_CAPABILITIES_APPEND;
  delete process.env.PRODUCT_PRESET;
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
}

async function seedExam(
  overrides: {
    status?: string;
    requireRosterAdmission?: boolean;
    closeAt?: Date;
  } = {},
): Promise<string> {
  const id = randomUUID();
  await ctx.db.insert(schema.exams).values({
    id,
    organizationId: ctx.org.id,
    title: `Provisional Exam ${id.slice(0, 4)}`,
    description: "",
    courseId,
    status: overrides.status ?? "published",
    timingMode: "timed_window",
    durationMinutes: 60,
    openAt: FIXED_NOW,
    closeAt: overrides.closeAt ?? new Date(FIXED_NOW.getTime() + 24 * HOUR_MS),
    passingScore: 60,
    totalScore: 100,
    questionSelectionMode: "manual",
    questionIds: [],
    questionSnapshot: [],
    controlFlags: {
      shuffleQuestions: false,
      shuffleOptions: false,
      detectTabSwitch: false,
      disableCopyPaste: false,
      requireQueue: false,
      batchSize: 10,
      batchInterval: 3,
      restrictIp: false,
      requireLockdown: false,
      showResultImmediately: true,
      ...(overrides.requireRosterAdmission === undefined
        ? {}
        : { requireRosterAdmission: overrides.requireRosterAdmission }),
    },
    retakePolicy: "unlimited",
    scoreStrategy: "highest",
    maxAttempts: 1,
    latestStartOffsetMinutes: null,
    minSubmitAfterStartMinutes: null,
    resultPublicationMode: "immediate",
    resultsPublishedAt: null,
    interruptionTimePolicy: "strict",
    interruptionGracePerIncidentSeconds: null,
    interruptionGracePerAttemptSeconds: null,
    syncStartedAt: null,
    createdAt: FIXED_NOW,
    updatedAt: FIXED_NOW,
  } as never);
  return id;
}

function adminCookies() {
  return { cookies: { "auth-token": ctx.adminToken } };
}

function tenantContext(): RequestContext {
  return {
    actorId: ctx.admin.id,
    organizationId: ctx.org.id,
    role: "Admin",
    permissions: [],
    sessionId: "seed",
    targetOrganizationId: ctx.org.id,
  };
}

function issueProvisional(
  examId: string,
  payload: { operationId: string; ttlSeconds: number },
) {
  return ctx.app.inject({
    method: "POST",
    url: `/api/exams/${examId}/admission-credentials`,
    payload: { kind: "provisional", ...payload },
    ...adminCookies(),
  });
}

function randomDigest(): string {
  return randomUUID().replace(/-/g, "").repeat(2);
}

beforeAll(async () => {
  useProvisionalAppended();
  ctx = await buildTestApp(async (fastify) => {
    await fastify.register(admissionRosterRoutes);
  });
  ctx.setNow(FIXED_NOW);
  courseId = randomUUID();
  await ctx.db.insert(schema.courses).values({
    id: courseId,
    organizationId: ctx.org.id,
    name: "Provisional Course",
    code: `PC-${courseId.slice(0, 4)}`,
    description: "",
    createdAt: FIXED_NOW,
    updatedAt: FIXED_NOW,
  });
}, 120_000);

afterAll(async () => {
  ctx.setNow(null);
  await ctx.cleanup();
  if (ORIGINAL_PRESET === undefined) {
    delete process.env.PRODUCT_PRESET;
  } else {
    process.env.PRODUCT_PRESET = ORIGINAL_PRESET;
  }
  if (ORIGINAL_APPEND === undefined) {
    delete process.env.PRODUCT_CAPABILITIES_APPEND;
  } else {
    process.env.PRODUCT_CAPABILITIES_APPEND = ORIGINAL_APPEND;
  }
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
}, 60_000);

describe("provisional credential issue (ADR-031 D2.3)", () => {
  it("issues a provisional ticket exactly once on a provisional-only deployment", async () => {
    const examId = await seedExam();
    const operationId = `op-${randomUUID()}`;

    const first = await issueProvisional(examId, {
      operationId,
      ttlSeconds: 3_600,
    });
    expect(first.statusCode, first.body).toBe(201);
    const body = first.json();
    expect(body.examId).toBe(examId);
    expect(body.rosterEntryId).toBeNull();
    expect(body.newlyIssued).toBe(true);
    expect(typeof body.token).toBe("string");
    expect((body.token as string).length).toBeGreaterThanOrEqual(32);

    // The row is provisional (no roster locator) and stores only the digest.
    const stored = await ctx.db
      .select()
      .from(schema.admissionCredentials)
      .where(eq(schema.admissionCredentials.id, body.credentialId));
    expect(stored).toHaveLength(1);
    expect(stored[0]!.examId).toBe(examId);
    expect(stored[0]!.rosterEntryId).toBeNull();
    expect(stored[0]!.operationId).toBe(operationId);
    expect(stored[0]!.tokenDigest).toHaveLength(64);
    expect(stored[0]!.tokenDigest).not.toBe(body.token);
    expect(stored[0]!.consumedAt).toBeNull();
    expect(stored[0]!.revokedAt).toBeNull();

    // A same-operation retry re-reveals nothing.
    const replay = await issueProvisional(examId, {
      operationId,
      ttlSeconds: 3_600,
    });
    expect(replay.statusCode, replay.body).toBe(201);
    expect(replay.json().credentialId).toBe(body.credentialId);
    expect(replay.json().rosterEntryId).toBeNull();
    expect(replay.json().token).toBeNull();
    expect(replay.json().newlyIssued).toBe(false);

    // Audit provenance: the command row says provisional and carries a null
    // roster locator, with no token material of any kind.
    await ctx.drainAuditWritesStrict();
    const audit = await ctx.db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.action, "admission.credential.issue"));
    const mine = audit.filter(
      (row) =>
        (row.metadata as Record<string, unknown>).operationId === operationId,
    );
    expect(mine).toHaveLength(2);
    for (const row of mine) {
      expect(row.metadata).toMatchObject({
        examId,
        rosterEntryId: null,
        credentialKind: "provisional",
      });
      const keys = Object.keys(row.metadata as Record<string, unknown>);
      expect(keys).not.toContain("token");
      expect(keys).not.toContain("tokenDigest");
    }
  });

  it.each(["draft", "closed", "canceled"] as const)(
    "rejects provisional issuance on a %s exam with the same 409",
    async (status) => {
      const examId = await seedExam({ status });
      const res = await issueProvisional(examId, {
        operationId: `op-${randomUUID()}`,
        ttlSeconds: 3_600,
      });

      expect(res.statusCode, res.body).toBe(409);
      expect(res.json().error.code).toBe("RESOURCE_CONFLICT");
      const rows = await ctx.db
        .select()
        .from(schema.admissionCredentials)
        .where(eq(schema.admissionCredentials.examId, examId));
      expect(rows).toHaveLength(0);
    },
  );

  it("rejects provisional issuance on an exam that requires roster admission", async () => {
    const examId = await seedExam({ requireRosterAdmission: true });
    const res = await issueProvisional(examId, {
      operationId: `op-${randomUUID()}`,
      ttlSeconds: 3_600,
    });

    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().error.code).toBe("RESOURCE_CONFLICT");
  });

  it("rejects a ticket that outlives the admission-session entry window", async () => {
    // closeAt + the 30-minute late-entry buffer is the latest a session may
    // start; a ticket expiring after that would outlive its own redemption
    // window (ADR-031 D2.3).
    const examId = await seedExam({
      closeAt: new Date(FIXED_NOW.getTime() + 10 * 60_000),
    });
    const res = await issueProvisional(examId, {
      operationId: `op-${randomUUID()}`,
      ttlSeconds: 3_600,
    });

    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().error.code).toBe("RESOURCE_CONFLICT");
  });

  it("rejects provisional issuance when the deployment ceiling omits the capability", async () => {
    const examId = await seedExam();
    useDefaultCeiling();
    try {
      const res = await issueProvisional(examId, {
        operationId: `op-${randomUUID()}`,
        ttlSeconds: 3_600,
      });

      expect(res.statusCode, res.body).toBe(400);
      expect(res.json().error.code).toBe("VALIDATION_ERROR");
      expect(res.json().error.details).toMatchObject({
        capability: "admission.provisional",
      });
    } finally {
      useProvisionalAppended();
    }
  });

  it("rejects the same operationId reused on another exam with a same-shape 409", async () => {
    const examA = await seedExam();
    const examB = await seedExam();
    const operationId = `op-${randomUUID()}`;

    const first = await issueProvisional(examA, {
      operationId,
      ttlSeconds: 3_600,
    });
    expect(first.statusCode, first.body).toBe(201);
    const credentialId = first.json().credentialId as string;

    const second = await issueProvisional(examB, {
      operationId,
      ttlSeconds: 3_600,
    });
    expect(second.statusCode, second.body).toBe(409);
    expect(second.json().error.code).toBe("RESOURCE_CONFLICT");
    // The conflict response never reveals the winner's identity or token.
    expect(second.json()).not.toHaveProperty("credentialId");
    expect(second.json()).not.toHaveProperty("token");
    expect(second.body).not.toContain(credentialId);

    const rows = await ctx.db
      .select()
      .from(schema.admissionCredentials)
      .where(eq(schema.admissionCredentials.operationId, operationId));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.examId).toBe(examA);
  });
});

describe("provisional credential and session revocation (ADR-031 D2.2/D12)", () => {
  it("audits a provisional ticket revoke with a nullable locator and row kind", async () => {
    const examId = await seedExam();
    const { row } = await createAdmissionCredentialRepo(ctx.db).issue(
      tenantContext(),
      {
        examId,
        rosterEntryId: null,
        tokenDigest: randomDigest(),
        issuedAt: FIXED_NOW,
        expiresAt: new Date(FIXED_NOW.getTime() + HOUR_MS),
        issuedBy: ctx.admin.id,
        operationId: `op-${randomUUID()}`,
      },
    );

    const revoked = await ctx.app.inject({
      method: "DELETE",
      url: `/api/exams/${examId}/admission-credentials/${row.id}`,
      ...adminCookies(),
    });
    expect(revoked.statusCode, revoked.body).toBe(200);
    expect(revoked.json()).toEqual({ revoked: true, id: row.id });

    await ctx.drainAuditWritesStrict();
    const audit = await ctx.db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.action, "admission.credential.revoke"));
    expect(audit).toHaveLength(1);
    expect(audit[0]!.metadata).toMatchObject({
      examId,
      rosterEntryId: null,
      credentialId: row.id,
      credentialKind: "provisional",
    });
  });

  it("audits a provisional session revoke with the derived credential kind", async () => {
    const examId = await seedExam();
    const profileId = randomUUID();
    await ctx.db.insert(schema.candidateProfiles).values({
      id: profileId,
      organizationId: ctx.org.id,
      userId: null,
      fields: {},
      source: "provisional",
      createdAt: FIXED_NOW,
      updatedAt: FIXED_NOW,
    });
    const { row: credential } = await createAdmissionCredentialRepo(
      ctx.db,
    ).issue(tenantContext(), {
      examId,
      rosterEntryId: null,
      tokenDigest: randomDigest(),
      issuedAt: FIXED_NOW,
      expiresAt: new Date(FIXED_NOW.getTime() + HOUR_MS),
      issuedBy: ctx.admin.id,
      operationId: `op-${randomUUID()}`,
    });
    const session = await createAdmissionSessionRepo(ctx.db).create(
      tenantContext(),
      {
        examId,
        rosterEntryId: null,
        candidateProfileId: profileId,
        tokenDigest: randomDigest(),
        issuedAt: FIXED_NOW,
        expiresAt: new Date(FIXED_NOW.getTime() + 24 * HOUR_MS),
        createdByCredentialId: credential.id,
      },
    );

    const revoked = await ctx.app.inject({
      method: "DELETE",
      url: `/api/exams/${examId}/admission-sessions/${session.id}`,
      ...adminCookies(),
    });
    expect(revoked.statusCode, revoked.body).toBe(200);

    await ctx.drainAuditWritesStrict();
    const audit = await ctx.db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.action, "admission.session.revoke"));
    expect(audit).toHaveLength(1);
    expect(audit[0]!.metadata).toMatchObject({
      examId,
      sessionId: session.id,
      credentialKind: "provisional",
    });
  });
});
