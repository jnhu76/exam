import { describe, expect, it } from "vitest";
import type { AccountRequestContext } from "@exam/domain";
import { SYSTEM_ACTOR_IDS, createSystemRequestContext } from "@exam/authz";
import type { TenantContext } from "@exam/db/types";
import type { CandidateActor } from "./../types/candidateActor.js";
import { resolveAuditActor } from "./auditWriter.js";

const ORG_ID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const CANDIDATE_ID = "6f0c1d3e-8a2b-4c5d-9e7f-102132435465";

describe("resolveAuditActor — single audit-actor projection (ADR-030 D4/D9.3)", () => {
  it("projects an account principal to actorId", () => {
    const ctx: AccountRequestContext = {
      kind: "user",
      actorId: "user-1",
      organizationId: ORG_ID,
      role: "Admin",
      permissions: [],
      sessionId: "session-1",
    };
    expect(resolveAuditActor(ctx)).toBe("user-1");
  });

  it("keeps the synthetic system identity unchanged", () => {
    const ctx = createSystemRequestContext(
      ORG_ID,
      SYSTEM_ACTOR_IDS.DeadlineScanner,
    );
    expect(resolveAuditActor(ctx)).toBe("system:deadline-scanner");
  });

  it("consumes the already-projected candidate auditActorId", () => {
    const actor: CandidateActor = {
      organizationId: ORG_ID,
      candidateId: CANDIDATE_ID,
      examScope: { kind: "single", examId: "exam-1" },
      eligibilityMode: "session_scoped",
      sessionRef: { kind: "admission_session", id: "session-2" },
      auditActorId: `candidate:${CANDIDATE_ID}`,
      capabilities: [],
    };
    expect(resolveAuditActor(actor)).toBe(`candidate:${CANDIDATE_ID}`);
  });

  it("accepts a bare TenantContext with a projected audit actor", () => {
    const tenant: TenantContext = {
      organizationId: ORG_ID,
      auditActorId: "system:heartbeat",
    };
    expect(resolveAuditActor(tenant)).toBe("system:heartbeat");
  });

  it("refuses to produce an empty audit actor", () => {
    const tenant: TenantContext = { organizationId: ORG_ID };
    expect(() => resolveAuditActor(tenant)).toThrow(/audit actor/);
  });
});
