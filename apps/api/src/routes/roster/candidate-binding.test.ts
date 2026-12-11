import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { schema } from "@exam/db/schema/pg";
import type { TestContext } from "../testHelpers.js";
import { buildTestApp } from "../testHelpers.js";
import candidateBindingRoutes from "../candidateBinding.js";

/**
 * S4-b candidate-binding API contract (ADR-030 D2, #645): the staff binding
 * commands over real PostgreSQL. The state machine's pure rules are pinned
 * in packages/domain/src/admission.test.ts and the CAS primitives in
 * packages/db/src/repository/candidateBindingRepo.test.ts; this file proves
 * the ROUTE contract: authorization boundary (Admin-only), org isolation via
 * the candidate resolver, the D2 identity-conflict rejection, the Q5.1 unbind
 * semantics (response projects the null binding the own-scope chain reads),
 * the C1-NO rebind semantics (no re-review gate — the corrected binding
 * simply becomes the live one), and the binding-ledger audit rows.
 */

let ctx: TestContext;

interface Fixture {
  profileId: string;
}

async function seedUser(
  name: string,
  role: "Candidate" | "Admin" = "Candidate",
): Promise<string> {
  const id = randomUUID();
  const now = new Date();
  await ctx.db.insert(schema.users).values({
    id,
    organizationId: ctx.org.id,
    username: `s4b-bind-${id.slice(0, 8)}`,
    passwordHash: "x",
    name,
    role,
    isActive: true,
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

async function seedProfile(userId: string | null): Promise<Fixture> {
  const id = randomUUID();
  const now = new Date();
  await ctx.db.insert(schema.candidateProfiles).values({
    id,
    organizationId: ctx.org.id,
    userId,
    fields: {},
    source: userId === null ? "roster" : "account",
    createdAt: now,
    updatedAt: now,
  });
  return { profileId: id };
}

function adminCookies() {
  return { cookies: { "auth-token": ctx.adminToken } };
}

async function auditRows(action: string, targetId?: string) {
  await ctx.drainAuditWritesStrict();
  return ctx.db
    .select()
    .from(schema.auditLogs)
    .where(
      targetId === undefined
        ? eq(schema.auditLogs.action, action)
        : and(
            eq(schema.auditLogs.action, action),
            eq(schema.auditLogs.targetId, targetId),
          ),
    );
}

function bindingUrl(profileId: string, command: string): string {
  return `/api/candidates/${profileId}/binding/${command}`;
}

beforeAll(async () => {
  ctx = await buildTestApp(async (fastify) => {
    await fastify.register(candidateBindingRoutes);
  });
}, 120_000);

afterAll(async () => {
  await ctx.cleanup();
}, 60_000);

describe("candidate binding commands (candidate-scoped, Admin-only)", () => {
  it("binds an unbound profile and writes the ledger row (basis + target)", async () => {
    const { profileId } = await seedProfile(null);
    const userA = await seedUser("账号甲");

    const res = await ctx.app.inject({
      method: "POST",
      url: bindingUrl(profileId, "bind"),
      payload: { userId: userA, basis: "现场核验身份证" },
      ...adminCookies(),
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({
      candidateProfileId: profileId,
      userId: userA,
      source: "roster",
    });

    const rows = await auditRows("candidate.binding.bind", profileId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.targetType).toBe("candidate");
    expect(rows[0]!.targetId).toBe(profileId);
    expect(rows[0]!.metadata).toMatchObject({
      candidateProfileId: profileId,
      userId: userA,
      basis: "现场核验身份证",
    });

    // Monotonic: a second bind on the now-bound profile fails closed.
    const userB = await seedUser("账号乙");
    const again = await ctx.app.inject({
      method: "POST",
      url: bindingUrl(profileId, "bind"),
      payload: { userId: userB, basis: "重复绑定" },
      ...adminCookies(),
    });
    expect(again.statusCode).toBe(409);
  });

  it("claim is the roster-source path; an account-source profile is never claimed", async () => {
    const userB = await seedUser("认领账号");

    const { profileId: rosterProfileId } = await seedProfile(null);
    const claim = await ctx.app.inject({
      method: "POST",
      url: bindingUrl(rosterProfileId, "claim"),
      payload: { userId: userB, basis: "核验名册身份后认领" },
      ...adminCookies(),
    });
    expect(claim.statusCode, claim.body).toBe(200);
    expect(
      (await auditRows("candidate.binding.claim", rosterProfileId)).length,
    ).toBe(1);

    // An account-source profile is created WITH its account: no claim path.
    const boundUserId = await seedUser("已绑定账号");
    const { profileId: accountProfileId } = await seedProfile(boundUserId);
    const denied = await ctx.app.inject({
      method: "POST",
      url: bindingUrl(accountProfileId, "unbind"),
      payload: { basis: "先解绑" },
      ...adminCookies(),
    });
    expect(denied.statusCode).toBe(200);
    const rebindAttempt = await ctx.app.inject({
      method: "POST",
      url: bindingUrl(accountProfileId, "claim"),
      payload: { userId: userB, basis: "错误路径" },
      ...adminCookies(),
    });
    expect(rebindAttempt.statusCode).toBe(409);
  });

  it("rejects binding to an account that already owns a profile (CANDIDATE_IDENTITY_CONFLICT)", async () => {
    const takenUser = await seedUser("已有档案的账号");
    await seedProfile(takenUser);
    const { profileId } = await seedProfile(null);

    const res = await ctx.app.inject({
      method: "POST",
      url: bindingUrl(profileId, "bind"),
      payload: { userId: takenUser, basis: "尝试绑定已占用账号" },
      ...adminCookies(),
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("CANDIDATE_IDENTITY_CONFLICT");
    // No auto-unbind, no merge: the taken profile keeps its binding.
    const stored = await ctx.db
      .select()
      .from(schema.candidateProfiles)
      .where(eq(schema.candidateProfiles.id, profileId));
    expect(stored[0]!.userId).toBeNull();
  });

  it("rebind is a privileged correction: reviewer must differ from the operator; C1 = no re-review gate", async () => {
    const userA = await seedUser("原账号");
    const userC = await seedUser("新账号");
    const reviewer = await seedUser("复核管理员", "Admin");
    const { profileId } = await seedProfile(null);
    await ctx.app.inject({
      method: "POST",
      url: bindingUrl(profileId, "bind"),
      payload: { userId: userA, basis: "初始绑定" },
      ...adminCookies(),
    });

    // Operator == reviewer: refused (operator/reviewer separation, D2).
    const selfReviewed = await ctx.app.inject({
      method: "POST",
      url: bindingUrl(profileId, "rebind"),
      payload: {
        userId: userC,
        basis: "绑错账号更正",
        reviewerId: ctx.admin.id,
      },
      ...adminCookies(),
    });
    expect(selfReviewed.statusCode).toBe(403);

    // Same-account correction is a no-op event and is refused.
    const sameAccount = await ctx.app.inject({
      method: "POST",
      url: bindingUrl(profileId, "rebind"),
      payload: {
        userId: userA,
        basis: "同账号更正",
        reviewerId: reviewer,
      },
      ...adminCookies(),
    });
    expect(sameAccount.statusCode).toBe(409);

    const corrected = await ctx.app.inject({
      method: "POST",
      url: bindingUrl(profileId, "rebind"),
      payload: {
        userId: userC,
        basis: "特权更正：误绑了 A，应为 C",
        reviewerId: reviewer,
      },
      ...adminCookies(),
    });
    expect(corrected.statusCode, corrected.body).toBe(200);
    // C1 ruling = NO: the corrected binding IS the live one — the response
    // carries it directly and no re-review flag/gate exists anywhere.
    expect(corrected.json()).toEqual({
      candidateProfileId: profileId,
      userId: userC,
      source: "roster",
    });
    const rows = await auditRows("candidate.binding.rebind", profileId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.metadata).toMatchObject({
      candidateProfileId: profileId,
      previousUserId: userA,
      userId: userC,
      reviewerId: reviewer,
      basis: "特权更正：误绑了 A，应为 C",
    });
  });

  it("unbind (Q5.1) removes the binding — the original account's view access ends with the live user_id", async () => {
    const userA = await seedUser("将被解绑");
    const { profileId } = await seedProfile(null);
    await ctx.app.inject({
      method: "POST",
      url: bindingUrl(profileId, "bind"),
      payload: { userId: userA, basis: "待解绑绑定" },
      ...adminCookies(),
    });

    const res = await ctx.app.inject({
      method: "POST",
      url: bindingUrl(profileId, "unbind"),
      payload: { basis: "机构核验后解除绑定" },
      ...adminCookies(),
    });
    expect(res.statusCode, res.body).toBe(200);
    // Q5.1 semantics: the profile is back to the no-account state; the
    // own-scope chain reads this live user_id, so the original account's
    // historical-answer view access is gone with the same fact.
    expect(res.json()).toEqual({
      candidateProfileId: profileId,
      userId: null,
      source: "roster",
    });
    const rows = await auditRows("candidate.binding.unbind", profileId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.metadata).toMatchObject({
      candidateProfileId: profileId,
      previousUserId: userA,
      basis: "机构核验后解除绑定",
    });

    // Unbind on the now-unbound profile fails closed.
    const again = await ctx.app.inject({
      method: "POST",
      url: bindingUrl(profileId, "unbind"),
      payload: { basis: "重复解绑" },
      ...adminCookies(),
    });
    expect(again.statusCode).toBe(409);
  });

  it("404s a foreign-organization profile and 403s a candidate token (Admin-only)", async () => {
    const foreignOrgId = randomUUID();
    const now = new Date();
    await ctx.db.insert(schema.organizations).values({
      id: foreignOrgId,
      name: "Foreign Org",
      displayName: "Foreign Org",
      slug: `s4b-bind-foreign-${foreignOrgId.slice(0, 8)}`,
      createdAt: now,
      updatedAt: now,
    });
    const foreignProfileId = randomUUID();
    await ctx.db.insert(schema.candidateProfiles).values({
      id: foreignProfileId,
      organizationId: foreignOrgId,
      userId: null,
      fields: {},
      source: "roster",
      createdAt: now,
      updatedAt: now,
    });

    const crossOrg = await ctx.app.inject({
      method: "POST",
      url: bindingUrl(foreignProfileId, "bind"),
      payload: { userId: randomUUID(), basis: "跨机构" },
      ...adminCookies(),
    });
    expect(crossOrg.statusCode).toBe(404);

    const { profileId } = await seedProfile(null);
    const forbidden = await ctx.app.inject({
      method: "POST",
      url: bindingUrl(profileId, "bind"),
      payload: { userId: randomUUID(), basis: "无权" },
      cookies: { "auth-token": ctx.candidateToken },
    });
    expect(forbidden.statusCode).toBe(403);
  });
});
