import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { hashToken } from "@exam/auth/tokens";
import { schema } from "@exam/db/schema/pg";
import { createAdmissionCredentialRepo } from "@exam/db/repository/admissionCredentialRepo";
import { resetRuntimeConfigForTest } from "../../config/runtimeConfig.js";
import { resetResolvedProductConfigurationForTest } from "../../product/compositionRoot.js";
import type { TestContext } from "../testHelpers.js";
import { buildTestApp } from "../testHelpers.js";
import admissionRedemptionRoutes from "../admissionRedemption.js";

/**
 * ADR-031 D14 (PROVISIONAL_ADMISSION envelope) and D0/I3 (#645, C3.2d).
 *
 * The redemption transaction writes EXACTLY five row classes:
 *   1. the credential CAS consumption (UPDATE),
 *   2. one positive `candidate_profiles` row (source='provisional'),
 *   3. one `exam_enrollments` row (ensureAssigned),
 *   4. one `admission_sessions` row,
 *   5. one `admission.credential.redeem` audit row.
 * Nothing else in the candidate-request path may be written: no roster row,
 * no queue admission, no attempt/lease, no notification/email, no user row.
 *
 * The envelope explicitly excludes Argon2 (passwords are never part of an
 * admission redemption). This file is a deterministic CI assertion; the
 * p50/p95 and statement-count measurement is a real-PostgreSQL exercise
 * recorded in this slice's commit message, not a CI wall-clock threshold.
 */

const ORIGINAL_PRESET = process.env.PRODUCT_PRESET;
const ORIGINAL_APPEND = process.env.PRODUCT_CAPABILITIES_APPEND;

let ctx: TestContext;
let courseId: string;
let examId: string;

async function countRows(
  table:
    | typeof schema.candidateProfiles
    | typeof schema.examEnrollments
    | typeof schema.admissionSessions
    | typeof schema.auditLogs
    | typeof schema.examRosterEntries
    | typeof schema.examAdmissions
    | typeof schema.examAttempts
    | typeof schema.users
    | typeof schema.notifications
    | typeof schema.emailOutbox
    | typeof schema.attemptLeases,
): Promise<number> {
  const rows = await ctx.db.select().from(table);
  return rows.length;
}

beforeAll(async () => {
  // Provisional admission must be independently appendable: NO roster pair.
  process.env.PRODUCT_CAPABILITIES_APPEND = "admission.provisional";
  resetRuntimeConfigForTest();
  resetResolvedProductConfigurationForTest();
  ctx = await buildTestApp(async (fastify) => {
    await fastify.register(admissionRedemptionRoutes);
  });

  const now = new Date();
  courseId = randomUUID();
  await ctx.db.insert(schema.courses).values({
    id: courseId,
    organizationId: ctx.org.id,
    name: "Envelope Course",
    code: `EN-${courseId.slice(0, 4)}`,
    description: "",
    createdAt: now,
    updatedAt: now,
  });
  examId = randomUUID();
  await ctx.db.insert(schema.exams).values({
    id: examId,
    organizationId: ctx.org.id,
    title: "Envelope Exam",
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
      requireRosterAdmission: false,
      requireSingleActiveDevice: false,
    },
    retakePolicy: "unlimited",
    scoreStrategy: "highest",
    maxAttempts: 1,
    resultPublicationMode: "immediate",
    createdAt: now,
    updatedAt: now,
  } as never);
}, 120_000);

afterAll(async () => {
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

describe("PROVISIONAL_ADMISSION redemption envelope (ADR-031 D14)", () => {
  it("writes exactly the five admitted row classes and nothing else", async () => {
    const now = new Date();
    const rawToken = randomUUID().replace(/-/g, "").repeat(2);
    const { row: credential } = await createAdmissionCredentialRepo(
      ctx.db,
    ).issue(
      { organizationId: ctx.org.id },
      {
        examId,
        rosterEntryId: null,
        tokenDigest: hashToken(rawToken),
        issuedAt: now,
        expiresAt: new Date(now.getTime() + 3_600_000),
        issuedBy: ctx.admin.id,
        operationId: `op-${randomUUID()}`,
      },
    );

    const before = {
      profiles: await countRows(schema.candidateProfiles),
      enrollments: await countRows(schema.examEnrollments),
      sessions: await countRows(schema.admissionSessions),
      audits: await countRows(schema.auditLogs),
      rosterEntries: await countRows(schema.examRosterEntries),
      admissions: await countRows(schema.examAdmissions),
      attempts: await countRows(schema.examAttempts),
      users: await countRows(schema.users),
      notifications: await countRows(schema.notifications),
      email: await countRows(schema.emailOutbox),
      leases: await countRows(schema.attemptLeases),
    };

    const redeem = await ctx.app.inject({
      method: "POST",
      url: "/api/admission-sessions/redeem",
      payload: { token: rawToken },
    });
    expect(redeem.statusCode, redeem.body).toBe(200);

    // 1. CAS consumption.
    const credentials = await ctx.db
      .select()
      .from(schema.admissionCredentials)
      .where(eq(schema.admissionCredentials.id, credential.id));
    expect(credentials).toHaveLength(1);
    expect(credentials[0]!.consumedAt).not.toBeNull();

    // 2-4. Exactly one profile, enrollment and session.
    const sessions = await ctx.db
      .select()
      .from(schema.admissionSessions)
      .where(eq(schema.admissionSessions.examId, examId));
    expect(sessions).toHaveLength(1);
    const session = sessions[0]!;
    expect(session.rosterEntryId).toBeNull();
    expect(session.createdByCredentialId).toBe(credential.id);

    const profiles = await ctx.db
      .select()
      .from(schema.candidateProfiles)
      .where(eq(schema.candidateProfiles.id, session.candidateProfileId));
    expect(profiles).toHaveLength(1);
    expect(profiles[0]!.source).toBe("provisional");
    expect(profiles[0]!.userId).toBeNull();

    const enrollments = await ctx.db
      .select()
      .from(schema.examEnrollments)
      .where(eq(schema.examEnrollments.examId, examId));
    expect(enrollments).toHaveLength(1);
    expect(enrollments[0]!.candidateId).toBe(session.candidateProfileId);

    // 5. One atomic audit row.
    const audits = await ctx.db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.action, "admission.credential.redeem"));
    expect(audits).toHaveLength(1);
    expect(audits[0]!.metadata).toMatchObject({
      credentialId: credential.id,
      examId,
      sessionId: session.id,
      credentialKind: "provisional",
    });

    // Counts: exactly +1 in each admitted class, unchanged everywhere else.
    expect(await countRows(schema.candidateProfiles)).toBe(before.profiles + 1);
    expect(await countRows(schema.examEnrollments)).toBe(
      before.enrollments + 1,
    );
    expect(await countRows(schema.admissionSessions)).toBe(before.sessions + 1);
    expect(await countRows(schema.auditLogs)).toBe(before.audits + 1);

    expect(await countRows(schema.examRosterEntries)).toBe(
      before.rosterEntries,
    );
    expect(await countRows(schema.examAdmissions)).toBe(before.admissions);
    expect(await countRows(schema.examAttempts)).toBe(before.attempts);
    expect(await countRows(schema.users)).toBe(before.users);
    expect(await countRows(schema.notifications)).toBe(before.notifications);
    expect(await countRows(schema.emailOutbox)).toBe(before.email);
    expect(await countRows(schema.attemptLeases)).toBe(before.leases);
  });

  it("does not import or call Argon2 anywhere on the redemption write path (I3/D14)", () => {
    const sources = [
      "../admissionRedemption.ts",
      "../../../../../packages/auth/src/tokens.ts",
      "../../../../../packages/db/src/repository/admissionCredentialRepo.ts",
      "../../../../../packages/db/src/repository/admissionSessionRepo.ts",
      "../../../../../packages/db/src/repository/candidateRepo.ts",
      "../../../../../packages/db/src/repository/enrollmentRepo.ts",
      "../../../../../packages/db/src/repository/examRepo.ts",
    ];

    for (const relative of sources) {
      const source = readFileSync(
        fileURLToPath(new URL(relative, import.meta.url)),
        "utf8",
      );
      expect(
        source,
        `${relative} must not import the argon2 package`,
      ).not.toMatch(/from\s+["'][^"']*argon2[^"']*["']/i);
      expect(
        source,
        `${relative} must not require the argon2 package`,
      ).not.toMatch(/require\(\s*["'][^"']*argon2[^"']*["']\s*\)/i);
      expect(source, `${relative} must not call argon2`).not.toMatch(
        /\bargon2\s*[.(]/i,
      );
    }
  });
});
