import { describe, it, expect } from "vitest";
import { SYSTEM_ACTOR_IDS, createSystemRequestContext } from "./systemActor.js";
import { Role } from "./catalog.js";

describe("SYSTEM-M1 system actor — stable actor ids", () => {
  it("exposes the closed scanner/detector actor ids", () => {
    expect(SYSTEM_ACTOR_IDS.DeadlineScanner).toBe("system:deadline-scanner");
    expect(SYSTEM_ACTOR_IDS.Heartbeat).toBe("system:heartbeat");
    expect(SYSTEM_ACTOR_IDS.IncidentDetector).toBe("system:incident-detector");
  });

  it("actor ids are unique", () => {
    const ids = Object.values(SYSTEM_ACTOR_IDS);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("SYSTEM-M1 system actor — createSystemRequestContext", () => {
  it("returns role=System (NOT Admin) — the core SYSTEM-M1 invariant", () => {
    const ctx = createSystemRequestContext(
      "org-1",
      SYSTEM_ACTOR_IDS.DeadlineScanner,
    );
    expect(ctx.role).toBe(Role.System);
    expect(ctx.role).not.toBe("Admin");
  });

  it("anchors organizationId + sets actorId + sessionId = actorId", () => {
    const ctx = createSystemRequestContext(
      "org-7",
      SYSTEM_ACTOR_IDS.DeadlineScanner,
    );
    expect(ctx.organizationId).toBe("org-7");
    expect(ctx.actorId).toBe("system:deadline-scanner");
    expect(ctx.sessionId).toBe("system:deadline-scanner");
    expect(ctx.targetOrganizationId).toBe("org-7");
  });

  it("keeps legacy ctx.permissions empty (type-correct; system perms are dotted in the preset)", () => {
    const ctx = createSystemRequestContext("org-1", SYSTEM_ACTOR_IDS.Heartbeat);
    expect(ctx.permissions).toEqual([]);
  });

  it("rejects an arbitrary actor id at runtime (audit traceability, ADR sec.3.9 fail-loud)", () => {
    // The compile-time type narrows to SystemActorId, but a stray `as`-cast or
    // untyped input must still fail loud rather than produce an untracked actor.
    expect(() =>
      createSystemRequestContext(
        "org-1",
        "system:evil-scanner" as unknown as never,
      ),
    ).toThrow(/Unknown system actor id/);
  });
});

describe("ADR-031 D12 — external result delivery system actor (#645 PR-5)", () => {
  // D12 :1926-1930: dead-lettering and failed-basis disposition have no human
  // executor — the audit actor is a NEW closed-set synthetic identity. The
  // closed-set discipline (compile-time union + runtime throw) is unchanged.
  it("registers system:external-result-delivery in the closed set (D12 :1929-1933)", () => {
    expect(SYSTEM_ACTOR_IDS.ExternalResultDelivery).toBe(
      "system:external-result-delivery",
    );
  });

  it("builds a System-role context for the delivery actor (same closed-set factory, no second constructor)", () => {
    const ctx = createSystemRequestContext(
      "org-42",
      SYSTEM_ACTOR_IDS.ExternalResultDelivery,
    );
    expect(ctx.role).toBe(Role.System);
    expect(ctx.actorId).toBe("system:external-result-delivery");
    expect(ctx.sessionId).toBe("system:external-result-delivery");
    expect(ctx.organizationId).toBe("org-42");
    expect(ctx.targetOrganizationId).toBe("org-42");
    expect(ctx.permissions).toEqual([]);
  });

  it("keeps the out-of-set runtime rejection while the delivery actor is a member (fail-loud unchanged)", () => {
    // A near-miss id (truncated / misspelled member name) must still throw —
    // membership of the new actor never widens the runtime closed set.
    expect(() =>
      createSystemRequestContext(
        "org-1",
        "system:external-result-deliver" as unknown as never,
      ),
    ).toThrow(/Unknown system actor id/);
  });
});
