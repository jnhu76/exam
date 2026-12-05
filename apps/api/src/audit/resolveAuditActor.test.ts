import { describe, expect, it } from "vitest";
import {
  createCandidateSessionRequestContext,
  type UserRequestContext,
} from "@exam/domain";
import { SYSTEM_ACTOR_IDS, createSystemRequestContext } from "@exam/authz";
import type { TenantContext } from "@exam/db/types";
import { resolveAuditActor } from "./auditWriter.js";

const ORG_ID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const CANDIDATE_ID = "6f0c1d3e-8a2b-4c5d-9e7f-102132435465";

describe("resolveAuditActor — single audit-actor projection (ADR-030 D4)", () => {
  it("projects a user principal to actorId", () => {
    const ctx: UserRequestContext = {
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

  it("projects a candidate session to candidate:<candidateId>, never the empty actorId", () => {
    const ctx = createCandidateSessionRequestContext({
      organizationId: ORG_ID,
      candidateId: CANDIDATE_ID,
      examId: "exam-1",
      sessionId: "session-2",
    });
    expect(ctx.actorId).toBe("");
    expect(resolveAuditActor(ctx)).toBe(`candidate:${CANDIDATE_ID}`);
  });

  it("accepts a bare TenantContext (system audit call sites)", () => {
    const tenant: TenantContext = {
      actorId: "system:heartbeat",
      organizationId: ORG_ID,
      role: "System",
      permissions: [],
    };
    expect(resolveAuditActor(tenant)).toBe("system:heartbeat");
  });
});
