import { describe, expect, it } from "vitest";
import type { Exam, ExamAttempt } from "@exam/domain";
import type { Database } from "@exam/db/types";
import type { CandidateActor } from "../types/candidateActor.js";
import {
  createAttemptExecutionGate,
  type AttemptExecutionEntry,
} from "./attemptExecutionGate.js";

const NOW = new Date("2026-01-01T01:00:00.000Z");

function actor(): CandidateActor {
  return {
    organizationId: "org-1",
    candidateId: "candidate-1",
    examScope: { kind: "all" },
    eligibilityMode: "enrollment",
    sessionRef: { kind: "account_session", id: "session-1" },
    auditActorId: "user-1",
    capabilities: [],
  };
}

function policy(
  requireSingleActiveDevice: boolean,
): Pick<Exam, "controlFlags" | "closeAt"> {
  return {
    controlFlags: {
      requireSingleActiveDevice,
      requireRosterAdmission: false,
    } as Exam["controlFlags"],
    closeAt: null,
  };
}

/**
 * Database stand-in whose every operation records itself and rejects. The
 * gate's zero-overhead contract is that policy-off / read-exempt calls never
 * touch it; a policy-on control proves the database IS consulted where the
 * holder proof genuinely participates.
 */
function recordingDatabase(): { db: Database; operations: string[] } {
  const operations: string[] = [];
  const db = new Proxy(
    {},
    {
      get(_target, property) {
        if (typeof property === "symbol") return undefined;
        return () => {
          operations.push(property);
          throw new Error(`unexpected database operation: ${property}`);
        };
      },
    },
  ) as unknown as Database;
  return { db, operations };
}

function build(input: {
  requireSingleActiveDevice: boolean;
  attempt: { id: string; status: ExamAttempt["status"] } | null;
  entry: AttemptExecutionEntry;
}) {
  const recorded = recordingDatabase();
  const gate = createAttemptExecutionGate({
    db: recorded.db,
    actor: actor(),
    attempt: input.attempt,
    examPolicy: policy(input.requireSingleActiveDevice),
    entry: input.entry,
    presentedToken: null,
    now: NOW,
  });
  return { gate, ...recorded };
}

async function exercise(gate: ReturnType<typeof build>["gate"]) {
  await gate.assertHolder("attempt-1");
  await gate.isHolder("attempt-1");
  await gate.createWriteWitness("attempt-1")();
  await gate.afterAttemptCreated("attempt-1", "in_progress");
  gate.takeToken();
}

describe("attempt execution gate — zero-overhead short-circuit (Acceptance 14)", () => {
  it.each([
    ["start", null],
    ["load", { id: "attempt-1", status: "in_progress" as const }],
    ["take", { id: "attempt-1", status: "disrupted" as const }],
    ["save", { id: "attempt-1", status: "in_progress" as const }],
    ["heartbeat", { id: "attempt-1", status: "in_progress" as const }],
    ["restore", { id: "attempt-1", status: "disrupted" as const }],
    ["submit", { id: "attempt-1", status: "in_progress" as const }],
  ] as const)(
    "policy off: entry %s performs zero database operations",
    async (entry, attempt) => {
      const { gate, operations } = build({
        requireSingleActiveDevice: false,
        attempt,
        entry,
      });
      expect(gate.active).toBe(false);
      expect(gate.requiresSnapshotRead).toBe(false);
      await exercise(gate);
      expect(operations).toEqual([]);
    },
  );

  it.each([["graded" as const], ["voided" as const]])(
    "exempt terminal status %s performs zero database operations",
    async (status) => {
      const { gate, operations } = build({
        requireSingleActiveDevice: true,
        attempt: { id: "attempt-1", status },
        entry: "submit",
      });
      expect(gate.active).toBe(false);
      await exercise(gate);
      expect(operations).toEqual([]);
    },
  );

  it("treats submitted as read-exempt but NOT as submit-exempt", async () => {
    const read = build({
      requireSingleActiveDevice: true,
      attempt: { id: "attempt-1", status: "submitted" },
      entry: "load",
    });
    expect(read.gate.active).toBe(false);
    await exercise(read.gate);
    expect(read.operations).toEqual([]);

    const submit = build({
      requireSingleActiveDevice: true,
      attempt: { id: "attempt-1", status: "submitted" },
      entry: "submit",
    });
    expect(submit.gate.active).toBe(true);
    // Construction is still zero-query; the holder proof is where the guard
    // participates.
    expect(submit.operations).toEqual([]);
    await expect(submit.gate.assertHolder("attempt-1")).rejects.toThrow(
      "unexpected database operation",
    );
    expect(submit.operations).toContain("select");
  });
});

describe("attempt execution gate — policy on", () => {
  it("constructs without querying and delegates the holder proof to the guard", async () => {
    const { gate, operations } = build({
      requireSingleActiveDevice: true,
      attempt: { id: "attempt-1", status: "in_progress" },
      entry: "save",
    });
    expect(gate.active).toBe(true);
    expect(gate.requiresSnapshotRead).toBe(true);
    expect(operations).toEqual([]);

    await expect(gate.isHolder("attempt-1")).rejects.toThrow(
      "unexpected database operation",
    );
    expect(operations).toContain("select");
  });
});
