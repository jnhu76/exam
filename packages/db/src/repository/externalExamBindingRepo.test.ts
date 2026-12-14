import { randomUUID } from "node:crypto";
import type { RequestContext } from "@exam/domain";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createExternalExamBindingRepo } from "./externalExamBindingRepo.js";
import { schema } from "../schema/pg.js";
import { getWorkerScopedTestDb } from "../testDb.js";
import type { Database } from "../types.js";

/**
 * External exam bindings (ADR-031 D5.2, #645, migration 0056) in the REAL
 * PostgreSQL store.
 *
 * The binding only SELECTS the exam; it never redefines the exam's lifecycle,
 * policy, snapshot, timing or grading. Two active partial UNIQUE indexes:
 * one (issuer, external_exam_key) maps to at most one exam and one
 * (issuer, exam) carries at most one active external key. `listActiveByExamId`
 * is the data face of the roster-enable clearance's "no active federated exam
 * binding" predicate; the launch transaction re-reads the binding under the
 * issuer/exam lock instead of trusting a pre-read.
 */

function createContext(orgId: string): RequestContext {
  return {
    actorId: randomUUID(),
    organizationId: orgId,
    role: "Admin",
    permissions: [],
    sessionId: randomUUID(),
    targetOrganizationId: orgId,
  };
}

function pgCode(err: unknown): string | undefined {
  let current: unknown = err;
  while (current && typeof current === "object") {
    const code = (current as { code?: string }).code;
    if (code) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

function pgConstraint(err: unknown): string | undefined {
  // postgres-js surfaces the constraint as `constraint_name` on the cause;
  // read both spellings like the command orchestrators do.
  let current: unknown = err;
  while (current && typeof current === "object") {
    const candidate = current as {
      constraint?: string;
      constraint_name?: string;
    };
    const constraint = candidate.constraint ?? candidate.constraint_name;
    if (constraint) return constraint;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

let db: Database;
let cleanup: (() => Promise<void>) | undefined;
let orgId: string;
let staffId: string;
let ctx: RequestContext;

const repo = () => createExternalExamBindingRepo(db);

async function createIssuer(issuerKey: string): Promise<string> {
  const id = randomUUID();
  const now = new Date();
  await db.insert(schema.externalIssuers).values({
    id,
    organizationId: orgId,
    issuerKey,
    displayName: `Exam binding issuer ${issuerKey}`,
    algorithm: "RS256",
    publicKey: `-----BEGIN PUBLIC KEY-----\n${issuerKey}\n-----END PUBLIC KEY-----`,
    keyFingerprint: randomUUID().replace(/-/g, "").repeat(2),
    status: "enabled",
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

async function createExam(title: string): Promise<string> {
  const now = new Date();
  const courseId = randomUUID();
  await db.insert(schema.courses).values({
    id: courseId,
    organizationId: orgId,
    name: `${title} course`,
    code: `eb-${courseId.slice(0, 4)}`,
    description: "",
    createdAt: now,
    updatedAt: now,
  });
  const id = randomUUID();
  await db.insert(schema.exams).values({
    id,
    organizationId: orgId,
    title,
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
  return id;
}

async function createBinding(input: {
  issuerId: string;
  externalExamKey: string;
  examId: string;
  allowJitEnrollment?: boolean;
}): Promise<string> {
  const row = await repo().create(ctx, {
    issuerId: input.issuerId,
    externalExamKey: input.externalExamKey,
    examId: input.examId,
    allowJitEnrollment: input.allowJitEnrollment ?? false,
    createdBy: staffId,
  });
  return row.id;
}

async function revokeBindingById(bindingId: string): Promise<void> {
  await db
    .update(schema.externalExamBindings)
    .set({ status: "revoked", revokedAt: new Date(), revokedBy: staffId })
    .where(eq(schema.externalExamBindings.id, bindingId));
}

beforeAll(async () => {
  const isolated = await getWorkerScopedTestDb();
  db = isolated.db;
  cleanup = isolated.cleanup;

  const now = new Date();
  orgId = randomUUID();
  staffId = randomUUID();
  await db.insert(schema.organizations).values({
    id: orgId,
    name: "Exam Binding Org",
    displayName: "Exam Binding Org",
    slug: `eb-${orgId.slice(0, 8)}`,
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(schema.users).values({
    id: staffId,
    organizationId: orgId,
    username: `eb-${staffId.slice(0, 8)}`,
    passwordHash: "x",
    name: "Binding operator",
    role: "Admin",
    isActive: true,
    createdAt: now,
    updatedAt: now,
  });
  ctx = createContext(orgId);
}, 120_000);

afterAll(async () => {
  await cleanup?.();
}, 30_000);

describe("externalExamBindingRepo (0056)", () => {
  it("creates an active binding and resolves it by (issuer, exam key) per issuer namespace", async () => {
    const issuerA = await createIssuer("https://exam-a.example.com");
    const issuerB = await createIssuer("https://exam-b.example.com");
    const examId = await createExam("Exam binding resolve");

    const binding = await createBinding({
      issuerId: issuerA,
      externalExamKey: "MATH-2026",
      examId,
    });

    const resolved = await repo().findActiveByIssuerAndExamKey(
      ctx,
      issuerA,
      "MATH-2026",
    );
    expect(resolved?.id).toBe(binding);
    expect(resolved?.examId).toBe(examId);
    expect(resolved?.allowJitEnrollment).toBe(false);

    // Same key under a DIFFERENT issuer is an independent namespace.
    expect(
      await repo().findActiveByIssuerAndExamKey(ctx, issuerB, "MATH-2026"),
    ).toBeNull();
  });

  it("rejects a duplicate active key for the issuer by its named constraint", async () => {
    const issuerId = await createIssuer("https://key-dup.example.com");
    const examId = await createExam("Exam binding key dup");

    await createBinding({
      issuerId,
      externalExamKey: "KEY-DUP",
      examId,
    });

    const rejected = await repo()
      .create(ctx, {
        issuerId,
        externalExamKey: "KEY-DUP",
        examId,
        allowJitEnrollment: false,
        createdBy: staffId,
      })
      .then(
        () => null,
        (err) => err,
      );
    expect(pgCode(rejected)).toBe("23505");
    expect(pgConstraint(rejected)).toBe(
      "external_exam_bindings_org_issuer_key_active_unique",
    );
  });

  it("rejects a second active exam for the issuer under a different key by its named constraint", async () => {
    const issuerId = await createIssuer("https://exam-dup.example.com");
    const examId = await createExam("Exam binding exam dup");

    await createBinding({
      issuerId,
      externalExamKey: "EXAM-DUP-1",
      examId,
    });

    const rejected = await repo()
      .create(ctx, {
        issuerId,
        externalExamKey: "EXAM-DUP-2",
        examId,
        allowJitEnrollment: false,
        createdBy: staffId,
      })
      .then(
        () => null,
        (err) => err,
      );
    expect(pgCode(rejected)).toBe("23505");
    expect(pgConstraint(rejected)).toBe(
      "external_exam_bindings_org_issuer_exam_active_unique",
    );
  });

  it("lists active bindings by exam across issuers and drops revoked ones", async () => {
    const issuerA = await createIssuer("https://list-a.example.com");
    const issuerB = await createIssuer("https://list-b.example.com");
    const examId = await createExam("Exam binding clearance");

    // The revoked history row exists FIRST: one issuer+exam holds at most
    // one ACTIVE binding, so the revocation must free the slot before
    // LIST-A is created (that is exactly what the partial UNIQUE encodes).
    const revoked = await createBinding({
      issuerId: issuerA,
      externalExamKey: "LIST-REVOKED",
      examId,
    });
    await revokeBindingById(revoked);

    const activeA = await createBinding({
      issuerId: issuerA,
      externalExamKey: "LIST-A",
      examId,
    });
    const activeB = await createBinding({
      issuerId: issuerB,
      externalExamKey: "LIST-B",
      examId,
    });

    // Another exam must not leak into this exam's list.
    const otherExam = await createExam("Exam binding clearance other");
    await createBinding({
      issuerId: issuerA,
      externalExamKey: "LIST-OTHER",
      examId: otherExam,
    });

    const bindings = await repo().listActiveByExamId(ctx, examId);
    expect(bindings.map((row) => row.id).sort()).toEqual(
      [activeA, activeB].sort(),
    );
    expect(bindings.every((row) => row.status === "active")).toBe(true);
    expect(
      bindings.every((row) => row.externalExamKey !== "LIST-REVOKED"),
    ).toBe(true);
  });
});
