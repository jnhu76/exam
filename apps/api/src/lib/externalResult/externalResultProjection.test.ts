import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ExternalResultProjectionSchema } from "@exam/contracts";
import type { buildExternalResultProjection } from "./externalResultProjection.js";

/**
 * The single canonical external-result projection assembler
 * (ADR-031 D8.2 :1511-1548, Acceptance 9, #645).
 *
 * The Webhook payload and the Pull response MUST be this same projection:
 * the assembler is the only place that shapes it, so the tests pin the
 * output contract — it parses against the @exam/contracts schema (whose
 * `.strict()` object rejects any extra key), completedAt is the attempt's
 * grading-completion server instant (attempt.gradedAt, D8.2 :1526), the
 * binding hit at enqueue time is frozen verbatim (issuer/externalSubject/
 * externalExamKey, D8.2 :1544-1546), and no internal primary key can leak
 * (D8.2 :1529-1536) — the assembly source structurally carries none, and
 * the emitted payload contains no UUID-shaped value.
 *
 * Contract acquisition is a per-test dynamic import behind an explicit
 * missing-contract precondition assertion (see requireContractModule,
 * red-first): the module is being delivered by this very commit, so the
 * type-side import keeps every call type-checked while the red run fails
 * exactly at the missing-contract assertion.
 */

/** Fixed grading-completion instant — never equal to the assembly instant. */
const GRADED_AT = new Date("2026-06-30T12:00:00.000Z");

/**
 * Red-first contract precondition: the C5.5 implementation module must
 * exist before any behavior can be exercised against it. While it is
 * absent the suite fails with THIS explicit assertion — the deliberate
 * missing-contract red — never with a bare module-resolution error, which
 * would be indistinguishable from a broken import path. The guard is
 * scoped: only the truly-absent implementation file takes the branch; a
 * present-but-broken module propagates its real import error unchanged.
 */
function requireContractModule(
  contractName: string,
  relativePath: string,
): void {
  expect(
    existsSync(new URL(relativePath, import.meta.url)),
    `${contractName} is not implemented yet — C5.5 red-first (missing contract: ${relativePath})`,
  ).toBe(true);
}

async function loadProjectionModule(): Promise<{
  buildExternalResultProjection: typeof buildExternalResultProjection;
}> {
  requireContractModule(
    "buildExternalResultProjection",
    "./externalResultProjection.ts",
  );
  return import("./externalResultProjection.js");
}

function projectionSource() {
  return {
    issuer: { issuerKey: "upstream-academy" },
    examBinding: { externalExamKey: "academy/exams/safety-basic" },
    identityBinding: { externalSubject: "subject-7f3a2b" },
    attempt: {
      attemptNo: 2,
      score: 88.5,
      passed: true,
      gradedAt: GRADED_AT,
    },
  };
}

describe("buildExternalResultProjection", () => {
  it("assembles the nine-field snapshot and parses against the contracts schema", async () => {
    const mod = await loadProjectionModule();
    const projection = mod.buildExternalResultProjection(projectionSource());

    // The strict contracts schema is the wire authority: any extra or
    // missing field fails this parse.
    expect(ExternalResultProjectionSchema.parse(projection)).toEqual({
      schemaVersion: 1,
      issuer: "upstream-academy",
      externalSubject: "subject-7f3a2b",
      externalExamKey: "academy/exams/safety-basic",
      attemptNo: 2,
      totalScore: 88.5,
      passed: true,
      resultVersion: 1,
      completedAt: GRADED_AT.toISOString(),
    });
    expect(Object.keys(projection).sort()).toEqual(
      [
        "schemaVersion",
        "issuer",
        "externalSubject",
        "externalExamKey",
        "attemptNo",
        "totalScore",
        "passed",
        "resultVersion",
        "completedAt",
      ].sort(),
    );
  });

  it("freezes the enqueue-time binding hit verbatim", async () => {
    const mod = await loadProjectionModule();
    const projection = mod.buildExternalResultProjection({
      issuer: { issuerKey: "other-issuer" },
      examBinding: { externalExamKey: "other/exam/key" },
      identityBinding: { externalSubject: "other-subject" },
      attempt: {
        attemptNo: 1,
        score: 41,
        passed: false,
        gradedAt: GRADED_AT,
      },
    });

    expect(projection.issuer).toBe("other-issuer");
    expect(projection.externalSubject).toBe("other-subject");
    expect(projection.externalExamKey).toBe("other/exam/key");
    expect(projection.totalScore).toBe(41);
    expect(projection.passed).toBe(false);
    // EXSEM-009: no post-terminal regrading, so every attempt ships as
    // version 1; a future correction ships a NEW row at a NEW version.
    expect(projection.resultVersion).toBe(1);
    expect(projection.schemaVersion).toBe(1);
  });

  it("sets completedAt to the attempt's gradedAt, not the assembly instant", async () => {
    const mod = await loadProjectionModule();
    const projection = mod.buildExternalResultProjection(projectionSource());

    expect(projection.completedAt).toBe(GRADED_AT.toISOString());
    expect(projection.completedAt).not.toBe(new Date().toISOString());
    expect(
      ExternalResultProjectionSchema.shape.completedAt.parse(
        projection.completedAt,
      ),
    ).toBe(GRADED_AT.toISOString());
  });

  it("carries no internal primary keys and no UUID-shaped value", async () => {
    const mod = await loadProjectionModule();
    const projection = mod.buildExternalResultProjection(projectionSource());
    const serialized = JSON.stringify(projection);

    // No internal key can appear: the key set is the nine-field closed set.
    expect(Object.keys(projection).filter((key) => /Id$/.test(key))).toEqual(
      [],
    );
    expect(
      Object.keys(projection).filter((key) =>
        ["examId", "attemptId", "candidateId", "enrollmentId"].includes(key),
      ),
    ).toEqual([]);
    // And no internal identifier value can ride along inside any field.
    expect(serialized).not.toMatch(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
    );
  });
});
