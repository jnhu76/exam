import { describe, expect, it } from "vitest";
import { InvalidStateTransitionError, ValidationError } from "./errors.js";
import {
  ROSTER_SNAPSHOT_MAX_BYTES,
  normalizeRosterRegistrationKey,
  planCandidateBindingTransition,
  validateRosterSnapshot,
  type CandidateBindingState,
} from "./admission.js";

// D13-8 (#645): the provenance union is widened ONCE to all four admission
// sources while `claim` stays roster-only (D2.6). The widening is a type
// contract, so its pin is evaluated by `tsc`, not by the vitest runtime.
type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
type Assert<T extends true> = T;
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type SourceIsFourValues = Assert<
  Equal<
    CandidateBindingState["source"],
    "account" | "roster" | "provisional" | "federated"
  >
>;

/**
 * ADR-030 D3 / D2 (#645) — pure domain invariants of the roster admission
 * slice: registration-key normalization (a locator, never a secret), the
 * Q10-a frozen-snapshot envelope, and the monotonic binding state machine
 * (bind/claim from UNBOUND only; unbind/rebind as the privileged exits).
 */

describe("normalizeRosterRegistrationKey", () => {
  it("trims, collapses whitespace and lowercases — two spellings converge", () => {
    expect(normalizeRosterRegistrationKey("  S-001  ")).toBe("s-001");
    expect(normalizeRosterRegistrationKey("StUdent   12-A")).toBe(
      "student 12-a",
    );
    expect(normalizeRosterRegistrationKey("S-001")).toBe("s-001");
  });

  it("rejects empty and over-long keys", () => {
    expect(() => normalizeRosterRegistrationKey("   ")).toThrow(
      ValidationError,
    );
    expect(() => normalizeRosterRegistrationKey("x".repeat(101))).toThrow(
      ValidationError,
    );
  });
});

describe("validateRosterSnapshot (Q10-a write-once frozen snapshot)", () => {
  it("accepts a minimal bounded snapshot", () => {
    const snapshot = validateRosterSnapshot({
      name: "张三",
      externalId: "S-001",
      seat: "12",
    });
    expect(snapshot).toEqual({ name: "张三", externalId: "S-001", seat: "12" });
  });

  it("rejects empty snapshots, too many fields, and oversized serialization", () => {
    expect(() => validateRosterSnapshot({})).toThrow(ValidationError);
    const tooMany: Record<string, unknown> = {};
    for (let i = 0; i < 51; i += 1) tooMany[`f${i}`] = i;
    expect(() => validateRosterSnapshot(tooMany)).toThrow(ValidationError);
    expect(() => validateRosterSnapshot({ blob: "x".repeat(4_096) })).toThrow(
      ValidationError,
    );
  });

  it("measures the serialized envelope in UTF-8 bytes, not UTF-16 code units", () => {
    // 1_400 CJK characters are 1_400 code units — UNDER the envelope if the
    // length were miscounted as code units — but 4_200 bytes serialized.
    const cjkBlob = "中".repeat(1_400);
    expect(cjkBlob.length).toBeLessThan(ROSTER_SNAPSHOT_MAX_BYTES);
    expect(() => validateRosterSnapshot({ blob: cjkBlob })).toThrow(
      ValidationError,
    );
    // The bound is inclusive in bytes: an ASCII blob sitting exactly on the
    // envelope (JSON quoting included) is still accepted.
    const quoting = JSON.stringify({ blob: "" }).length;
    expect(() =>
      validateRosterSnapshot({
        blob: "x".repeat(ROSTER_SNAPSHOT_MAX_BYTES - quoting),
      }),
    ).not.toThrow();
  });
});

describe("planCandidateBindingTransition (D2 monotonic binding)", () => {
  const UNBOUND_ROSTER = { userId: null, source: "roster" } as const;
  const UNBOUND_ACCOUNT = { userId: null, source: "account" } as const;
  const BOUND_A = { userId: "user-a", source: "roster" } as const;
  const B = "user-b";

  it("bind: UNBOUND → BOUND with a null before-pointer", () => {
    expect(planCandidateBindingTransition(UNBOUND_ROSTER, "bind", B)).toEqual({
      previousUserId: null,
      nextUserId: B,
    });
  });

  it("bind on a BOUND profile is refused — the ordinary path never rebinds", () => {
    expect(() => planCandidateBindingTransition(BOUND_A, "bind", B)).toThrow(
      InvalidStateTransitionError,
    );
  });

  it("claim: roster-source UNBOUND only — account-source profiles are never claimed", () => {
    expect(planCandidateBindingTransition(UNBOUND_ROSTER, "claim", B)).toEqual({
      previousUserId: null,
      nextUserId: B,
    });
    expect(() =>
      planCandidateBindingTransition(UNBOUND_ACCOUNT, "claim", B),
    ).toThrow(InvalidStateTransitionError);
  });

  it("claim refuses the Mode C/D sources at runtime, not only in the type", () => {
    expect(() =>
      planCandidateBindingTransition(
        { userId: null, source: "provisional" },
        "claim",
        B,
      ),
    ).toThrow(InvalidStateTransitionError);
    expect(() =>
      planCandidateBindingTransition(
        { userId: null, source: "federated" },
        "claim",
        B,
      ),
    ).toThrow(InvalidStateTransitionError);
  });

  it("unbind (Q5.1): BOUND → UNBOUND, pinning the removed account", () => {
    expect(planCandidateBindingTransition(BOUND_A, "unbind", null)).toEqual({
      previousUserId: "user-a",
      nextUserId: null,
    });
    expect(() =>
      planCandidateBindingTransition(UNBOUND_ROSTER, "unbind", null),
    ).toThrow(InvalidStateTransitionError);
  });

  it("rebind: BOUND(A) → BOUND(B) only from a bound, different account", () => {
    expect(planCandidateBindingTransition(BOUND_A, "rebind", B)).toEqual({
      previousUserId: "user-a",
      nextUserId: B,
    });
    // Same-account correction is a no-op event and is refused.
    expect(() =>
      planCandidateBindingTransition(BOUND_A, "rebind", "user-a"),
    ).toThrow(InvalidStateTransitionError);
    // Rebind from UNBOUND would bypass the bind/claim verification path.
    expect(() =>
      planCandidateBindingTransition(UNBOUND_ROSTER, "rebind", B),
    ).toThrow(InvalidStateTransitionError);
  });

  it("bind/claim/rebind require a target account", () => {
    expect(() =>
      planCandidateBindingTransition(UNBOUND_ROSTER, "bind", null),
    ).toThrow(ValidationError);
    expect(() =>
      planCandidateBindingTransition(UNBOUND_ROSTER, "rebind", null),
    ).toThrow(ValidationError);
  });
});
