/**
 * Auth-boundary DB failure mapping (#1109) — the single authoritative
 * classifier→envelope mapping for every authentication touchpoint.
 *
 * Three outcomes, no overlap:
 *   1. domain rejections        → 401/403 (produced OUTSIDE this module — a
 *      DB failure can never reach them);
 *   2. DB operational failures  → 503 AUTHZ_UNAVAILABLE (fail closed);
 *   3. anything else            → null (the caller keeps its 500
 *      INTERNAL_ERROR internal-defect surface).
 */
import { describe, expect, it } from "vitest";
import { DatabaseQueryDeadlineError } from "@exam/db/postgresBudget";
import { authDbFailureOrNull } from "./authDbFailure.js";
import type { AuthFailure } from "./auth.js";

describe("authDbFailureOrNull — auth-boundary DB failure mapping", () => {
  it("maps DB operational failures to 503 AUTHZ_UNAVAILABLE", () => {
    const cases: unknown[] = [
      new DatabaseQueryDeadlineError(15_000),
      Object.assign(new Error("connect ECONNREFUSED"), {
        code: "ECONNREFUSED",
      }),
      Object.assign(new Error("write CONNECTION_CLOSED"), {
        code: "CONNECTION_CLOSED",
      }),
      // Pool destroyed with queries in flight (sql.end/terminate) — the
      // dependency is gone at runtime; fail closed like every outage family.
      Object.assign(new Error("CONNECTION_DESTROYED"), {
        code: "CONNECTION_DESTROYED",
      }),
      Object.assign(new Error("query_canceled"), { code: "57014" }),
      Object.assign(new Error("undefined_table"), { code: "42P01" }),
      Object.assign(new Error("cannot_connect_now"), { code: "57P03" }),
    ];
    const expected: AuthFailure = {
      statusCode: 503,
      code: "AUTHZ_UNAVAILABLE",
    };
    for (const err of cases) {
      expect(authDbFailureOrNull(err)).toEqual(expected);
    }
  });

  it("maps operational failures nested in driver cause chains to 503", () => {
    const pgErr = Object.assign(new Error("connection refused"), {
      code: "08006",
    });
    const wrapped = Object.assign(new Error("Failed query"), {
      name: "DrizzleQueryError",
      cause: pgErr,
    });
    expect(authDbFailureOrNull(wrapped)).toEqual({
      statusCode: 503,
      code: "AUTHZ_UNAVAILABLE",
    });
  });

  it("returns null for non-DB internal defects so the 500 surface stays reserved", () => {
    expect(authDbFailureOrNull(new TypeError("bug"))).toBeNull();
    expect(authDbFailureOrNull(new Error("invariant violated"))).toBeNull();
    expect(authDbFailureOrNull(undefined)).toBeNull();
  });
});
