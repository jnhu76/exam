import { describe, expect, it } from "vitest";
import type { Exam, RequestContext } from "@exam/domain";
import type { Database } from "@exam/db/types";
import { createAttemptLeaseGuard } from "./attemptLease.js";

const NOW = new Date("2026-01-01T01:00:00.000Z");
const ATTEMPT_ID = "attempt-1";

/** The guard reads only the frozen single-device policy flags off the exam. */
function makeExam(flags: Partial<Exam["controlFlags"]> = {}): Exam {
  return {
    controlFlags: {
      requireSingleActiveDevice: false,
      requireRosterAdmission: false,
      ...flags,
    },
    closeAt: null,
  } as Exam;
}

function accountContext(sessionId = "session-1"): RequestContext {
  return {
    kind: "user",
    organizationId: "org-1",
    actorId: "user-1",
    role: "Candidate",
    permissions: [],
    sessionId,
  };
}

/**
 * Database stand-in for the persistence boundary. The guard's policy-off
 * contract is that the handle is never touched, so every operation records
 * itself and rejects; a policy-on control can then prove the database IS
 * consulted where the holder decision depends on it.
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

function policyOffGuard(sessionId?: string) {
  const recorded = recordingDatabase();
  const guard = createAttemptLeaseGuard({
    db: recorded.db,
    ctx: accountContext(sessionId),
    exam: makeExam(),
    now: NOW,
    presentedToken: null,
  });
  return { guard, ...recorded };
}

describe("attempt lease guard — single-device policy off", () => {
  it("answers isHolder without consulting the database", async () => {
    const { guard, operations } = policyOffGuard();

    await expect(guard.isHolder(ATTEMPT_ID)).resolves.toBe(true);
    expect(operations).toEqual([]);
  });

  it("answers assertHolder without consulting the database and supplies no generation guard", async () => {
    const { guard, operations } = policyOffGuard();

    // `undefined` tells the restore command that no generation authority
    // participates, so it must not re-read the generation either.
    await expect(guard.assertHolder(ATTEMPT_ID)).resolves.toBeUndefined();
    expect(guard.takeToken()).toBeNull();
    expect(operations).toEqual([]);
  });

  it("leaves issueIfAbsent a no-op without consulting the database", async () => {
    const { guard, operations } = policyOffGuard();

    await expect(guard.issueIfAbsent(ATTEMPT_ID)).resolves.toBeUndefined();
    expect(guard.takeToken()).toBeNull();
    expect(operations).toEqual([]);
  });

  it("is built for a request context that carries no session id", async () => {
    const { guard, operations } = policyOffGuard("");

    await expect(guard.isHolder(ATTEMPT_ID)).resolves.toBe(true);
    await expect(guard.assertHolder(ATTEMPT_ID)).resolves.toBeUndefined();
    await expect(guard.issueIfAbsent(ATTEMPT_ID)).resolves.toBeUndefined();
    expect(operations).toEqual([]);
  });
});

describe("attempt lease guard — single-device policy on", () => {
  it.each([
    ["requireSingleActiveDevice", { requireSingleActiveDevice: true }],
    ["requireRosterAdmission", { requireRosterAdmission: true }],
  ] as const)(
    "still derives the holder decision from the database (%s)",
    async (_flag, flags) => {
      const { db, operations } = recordingDatabase();
      const guard = createAttemptLeaseGuard({
        db,
        ctx: accountContext(),
        exam: makeExam(flags),
        now: NOW,
        presentedToken: null,
      });

      await expect(guard.isHolder(ATTEMPT_ID)).rejects.toThrow(
        "unexpected database operation",
      );
      expect(operations).toContain("select");
    },
  );

  it("still refuses to issue a lease without a session id", () => {
    const { db } = recordingDatabase();

    expect(() =>
      createAttemptLeaseGuard({
        db,
        ctx: accountContext(""),
        exam: makeExam({ requireSingleActiveDevice: true }),
        now: NOW,
        presentedToken: null,
      }),
    ).toThrow("requires a non-empty session id");
  });
});
