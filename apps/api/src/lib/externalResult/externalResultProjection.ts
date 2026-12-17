import type { ExternalResultProjection } from "@exam/contracts";

/**
 * The single canonical external-result projection assembler
 * (ADR-031 D8.2 :1511-1548, #645). The Webhook payload and the Pull
 * response are the SAME projection: both channels consume THIS function's
 * output — routes and the delivery loop never re-shape a payload of their
 * own.
 *
 * DATA SOURCE (D8.2 :1541-1546): the attempt's own graded columns plus the
 * external keys of the binding triple hit at enqueue time
 * (issuer_key / externalSubject / externalExamKey), frozen verbatim into
 * the snapshot. Field names follow ScoreResultSchema's totalScore/passed
 * naming (D8.2 :1546-1547); completedAt is the attempt's gradedAt — the
 * grading-completion server instant, NOT the assembly or send instant.
 * resultVersion is 1 today: there is no post-terminal regrading
 * (EXSEM-009), and a future correction must ship a NEW row at a NEW
 * version instead of rewriting a delivered payload (D8.2 :1553-1557).
 *
 * INVARIANT: the output parses against @exam/contracts
 * ExternalResultProjectionSchema (a strict nine-field object) — no
 * internal primary key (D8.2 :1529-1536) and no PII (D8.2 :1537-1540) can
 * appear because the source structurally carries none.
 */
export interface ExternalResultProjectionSource {
  /** The issuer lane hit at enqueue time — freezes `issuer_key`. */
  issuer: { issuerKey: string };
  /** The active exam binding hit at enqueue time. */
  examBinding: { externalExamKey: string };
  /** The active identity binding hit at enqueue time. */
  identityBinding: { externalSubject: string };
  /**
   * The graded attempt's projection facts. `score`/`passed`/`gradedAt` are
   * non-null by precondition: the scan calls this only after
   * resolveCandidateResultVisibility returned visible, which requires all
   * four graded fields to be present (candidateResultVisibility.ts:62-69).
   */
  attempt: {
    attemptNo: number;
    score: number;
    passed: boolean;
    gradedAt: Date;
  };
}

/**
 * Builds the canonical projection for one (attempt, issuer) delivery.
 * Pure: no clock, no database, no environment — every value comes from the
 * source rows, which is what makes the snapshot frozen at enqueue time.
 */
export function buildExternalResultProjection(
  source: ExternalResultProjectionSource,
): ExternalResultProjection {
  return {
    schemaVersion: 1,
    issuer: source.issuer.issuerKey,
    externalSubject: source.identityBinding.externalSubject,
    externalExamKey: source.examBinding.externalExamKey,
    attemptNo: source.attempt.attemptNo,
    totalScore: source.attempt.score,
    passed: source.attempt.passed,
    resultVersion: 1,
    completedAt: source.attempt.gradedAt.toISOString(),
  };
}
