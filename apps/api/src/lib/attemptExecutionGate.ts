import type { Exam, ExamAttempt } from "@exam/domain";
import {
  isTerminalAttemptStatus,
  requiresSingleDeviceAnswering,
} from "@exam/domain";
import type { Database } from "@exam/db/types";
import type { RestoreHolderGeneration } from "@exam/exam-engine";
import type { CandidateActor } from "../types/candidateActor.js";
import { createAttemptLeaseGuard } from "./attemptLease.js";

/** The frozen per-exam fields the lease regime needs. */
export type AttemptExecutionPolicy = Pick<Exam, "controlFlags" | "closeAt">;

/** Protected attempt entries the gate distinguishes (ADR-030 D8 table). */
export type AttemptExecutionEntry =
  | "start"
  | "load"
  | "take"
  | "save"
  | "heartbeat"
  | "restore"
  | "submit";

/**
 * Statuses exempt from holder proof. `submitted` is NOT universally exempt:
 * it is a crash-recovery grading WRITE on the submit entry (D8), so only the
 * read/other entries treat it as terminal.
 */
function isGateExemptStatus(
  status: ExamAttempt["status"],
  entry: AttemptExecutionEntry,
): boolean {
  if (status === "graded" || status === "voided") return true;
  return status === "submitted" && entry !== "submit";
}

/**
 * Single execution guard for every protected candidate attempt entry
 * (ADR-030 D8, 2026-12-10 revision).
 *
 * The gate owns the ONLY place that decides whether the answer-lease regime
 * participates. Entry points must not read `attempt_leases`, compare a lease
 * token, or branch on the lease policy themselves.
 *
 * ZERO-OVERHEAD SHORT-CIRCUIT (Acceptance 14): when the exam does not require
 * single-device answering, or the loaded attempt is terminal, the gate is
 * INACTIVE — every method is a no-op and issues ZERO additional
 * `exam_attempts` / `exams` / `attempt_leases` statements and no transaction.
 * The caller passes the attempt/exam it already loaded; the gate never reads
 * them itself.
 *
 * ENTRY-SPECIFIC INSERTION POINTS (D8): the gate does not move a check
 * earlier. Callers invoke `assertHolder` exactly at their documented seam
 * (under the A lock before reconciliation, in the save persistence witness,
 * before submit writes, ...). `createWriteWitness` exists so save's replay
 * and per-protocol rejections are decided before any holder query.
 */
export interface AttemptExecutionGate {
  /** True only when a lease actually participates for this attempt. */
  readonly active: boolean;
  /** True when a same-snapshot read is required for read linearization. */
  readonly requiresSnapshotRead: boolean;
  /** Holder proof at an entry's documented seam. */
  assertHolder(attemptId: string): Promise<RestoreHolderGeneration | undefined>;
  /**
   * Read-only holder decision for status-derivation surfaces (never mints).
   * Inactive gates answer `true` (nothing is withheld).
   */
  isHolder(attemptId: string): Promise<boolean>;
  /**
   * Save-only lazy witness: the returned closure performs the proof when the
   * persistence branch is reached; every earlier replay/rejection path never
   * calls it.
   */
  createWriteWitness(attemptId: string): () => Promise<void>;
  /**
   * Post-create issuance: mints the first lease for a NEW attempt in the same
   * transaction (generation-0 bootstrap). Idempotent for resume/restore.
   */
  afterAttemptCreated(
    attemptId: string,
    status: ExamAttempt["status"],
  ): Promise<void>;
  /** Raw token minted in THIS transaction attempt, or null. */
  takeToken(): string | null;
}

const INACTIVE_GATE: AttemptExecutionGate = {
  active: false,
  requiresSnapshotRead: false,
  assertHolder: async () => undefined,
  isHolder: async () => true,
  createWriteWitness: () => async () => {},
  afterAttemptCreated: async () => {},
  takeToken: () => null,
};

export interface AttemptExecutionGateInput {
  readonly db: Database;
  readonly actor: CandidateActor;
  /**
   * The attempt already loaded by the caller, or `null` for a start that has
   * not created one yet. Never read by the gate.
   */
  readonly attempt: Pick<ExamAttempt, "id" | "status"> | null;
  /** Frozen exam policy (already loaded; never re-read here). */
  readonly examPolicy: AttemptExecutionPolicy;
  readonly entry: AttemptExecutionEntry;
  /**
   * Holder proof for the attempt(s) this gate decides. Known-attempt entries
   * pass the token string; multi-attempt routes and the start transaction
   * (which discovers the attempt) pass a resolver so each attempt reads its
   * own scoped cookie.
   */
  readonly presentedToken:
    | string
    | null
    | ((attemptId: string) => string | null);
  readonly now: Date;
}

export function createAttemptExecutionGate(
  input: AttemptExecutionGateInput,
): AttemptExecutionGate {
  const { db, actor, attempt, examPolicy, entry, now } = input;
  const presentedToken = input.presentedToken;
  const presentedTokenFor =
    typeof presentedToken === "function"
      ? presentedToken
      : () => presentedToken;

  // Short-circuit BEFORE constructing the guard: policy-off and read-exempt
  // attempts must not even compute a holder identity. `submitted` is exempt
  // for read/restore/... but NOT for the submit crash-recovery write.
  if (
    !requiresSingleDeviceAnswering(examPolicy.controlFlags) ||
    (attempt !== null && isGateExemptStatus(attempt.status, entry))
  ) {
    return INACTIVE_GATE;
  }

  const guard = createAttemptLeaseGuard({
    db,
    actor,
    exam: examPolicy,
    now,
    presentedTokenFor,
  });

  return {
    active: true,
    requiresSnapshotRead: true,
    assertHolder: (attemptId: string) => guard.assertHolder(attemptId),
    isHolder: (attemptId: string) => guard.isHolder(attemptId),
    createWriteWitness(attemptId: string) {
      return async () => {
        await guard.assertHolder(attemptId);
      };
    },
    async afterAttemptCreated(attemptId, status) {
      if (!isTerminalAttemptStatus(status)) {
        await guard.issueIfAbsent(attemptId);
      }
    },
    takeToken: () => guard.takeToken(),
  };
}
