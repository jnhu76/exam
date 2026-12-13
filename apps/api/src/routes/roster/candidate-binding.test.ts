import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { schema } from "@exam/db/schema/pg";
import { hashToken } from "@exam/auth/tokens";
import { createAdmissionCredentialRepo } from "@exam/db/repository/admissionCredentialRepo";
import { createAdmissionSessionRepo } from "@exam/db/repository/admissionSessionRepo";
import type { RequestContext } from "@exam/domain";
import type { TestContext } from "../testHelpers.js";
import { buildTestApp, createAssignedUserForTest } from "../testHelpers.js";
import candidateBindingRoutes from "../candidateBinding.js";

/**
 * S4-b candidate-binding API contract (ADR-030 D2 / ADR-031 D2.6, #645): the
 * staff binding commands over real PostgreSQL. The state machine's pure rules
 * are pinned in packages/domain/src/admission.test.ts and the CAS primitives
 * in packages/db/src/repository/candidateBindingRepo.test.ts; this file proves
 * the ROUTE contract: authorization boundary (Admin-only), org isolation via
 * the candidate resolver, the D2 identity-conflict rejection, the Q5.1 unbind
 * semantics (response projects the null binding the own-scope chain reads),
 * the C1-NO rebind semantics (no re-review gate — the corrected binding
 * simply becomes the live one), the binding-ledger audit rows, and the
 * Mode C rule that a provisional profile's first account binding requires the
 * holder's consumed ticket.
 */

let ctx: TestContext;
const FIXED_NOW = new Date("2026-06-01T09:00:00.000Z");
const HOUR_MS = 60 * 60 * 1_000;
let examId: string;

interface Fixture {
  profileId: string;
}

async function seedUser(
  name: string,
  role: "Candidate" | "Admin" = "Candidate",
  organizationId: string = ctx.org.id,
): Promise<string> {
  const id = randomUUID();
  const now = new Date();
  await ctx.db.insert(schema.users).values({
    id,
    organizationId,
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

async function seedProfile(
  userId: string | null,
  source?: "roster" | "provisional",
): Promise<Fixture> {
  const id = randomUUID();
  const now = new Date();
  await ctx.db.insert(schema.candidateProfiles).values({
    id,
    organizationId: ctx.org.id,
    userId,
    fields: {},
    source: source ?? (userId === null ? "roster" : "account"),
    createdAt: now,
    updatedAt: now,
  });
  return { profileId: id };
}

/** Tenant context for seeding admission rows through the repositories. */
function tenantContext(): RequestContext {
  return {
    actorId: ctx.admin.id,
    organizationId: ctx.org.id,
    role: "Admin",
    permissions: [],
    sessionId: "seed",
    targetOrganizationId: ctx.org.id,
  };
}

async function seedCourseAndExam(): Promise<string> {
  const courseId = randomUUID();
  await ctx.db.insert(schema.courses).values({
    id: courseId,
    organizationId: ctx.org.id,
    name: "Binding Ticket Course",
    code: `BT-${courseId.slice(0, 4)}`,
    description: "",
    createdAt: FIXED_NOW,
    updatedAt: FIXED_NOW,
  });
  const id = randomUUID();
  await ctx.db.insert(schema.exams).values({
    id,
    organizationId: ctx.org.id,
    title: `Binding Ticket Exam ${id.slice(0, 4)}`,
    description: "",
    courseId,
    status: "published",
    timingMode: "timed_window",
    durationMinutes: 60,
    openAt: FIXED_NOW,
    closeAt: new Date(FIXED_NOW.getTime() + 24 * HOUR_MS),
    passingScore: 60,
    totalScore: 100,
    questionSelectionMode: "manual",
    questionIds: [],
    questionSnapshot: [],
    controlFlags: {
      shuffleQuestions: false,
      shuffleOptions: false,
      detectTabSwitch: false,
      disableCopyPaste: false,
      requireQueue: false,
      batchSize: 10,
      batchInterval: 3,
      restrictIp: false,
      requireLockdown: false,
      showResultImmediately: true,
      requireRosterAdmission: false,
    },
    retakePolicy: "unlimited",
    scoreStrategy: "highest",
    maxAttempts: 1,
    latestStartOffsetMinutes: null,
    minSubmitAfterStartMinutes: null,
    resultPublicationMode: "immediate",
    resultsPublishedAt: null,
    interruptionTimePolicy: "strict",
    interruptionGracePerIncidentSeconds: null,
    interruptionGracePerAttemptSeconds: null,
    syncStartedAt: null,
    createdAt: FIXED_NOW,
    updatedAt: FIXED_NOW,
  } as never);
  return id;
}

/**
 * Seeds one provisional admission ticket with an optional session. A
 * provisional ticket's session is the ONLY link between the ticket and the
 * anonymous profile being bound (ADR-031 D2.6).
 */
async function seedTicket(options: {
  consumed: boolean;
  /** Undefined = no session was ever created from this ticket. */
  sessionProfileId?: string;
}): Promise<{ credentialId: string; token: string }> {
  const token = `ticket-${randomUUID()}`;
  const tokenDigest = hashToken(token);
  const credentialRepo = createAdmissionCredentialRepo(ctx.db);
  const issued = await credentialRepo.issue(tenantContext(), {
    examId,
    rosterEntryId: null,
    tokenDigest,
    issuedAt: FIXED_NOW,
    expiresAt: new Date(FIXED_NOW.getTime() + HOUR_MS),
    issuedBy: ctx.admin.id,
    operationId: `op-${randomUUID()}`,
  });
  if (options.consumed) {
    const consumed = await credentialRepo.consumeByTokenDigest(
      tenantContext(),
      { tokenDigest, now: FIXED_NOW },
    );
    expect(consumed, "seed ticket must be consumable").not.toBeNull();
  }
  if (options.sessionProfileId !== undefined) {
    await createAdmissionSessionRepo(ctx.db).create(tenantContext(), {
      examId,
      rosterEntryId: null,
      candidateProfileId: options.sessionProfileId,
      tokenDigest: hashToken(`session-${randomUUID()}`),
      issuedAt: FIXED_NOW,
      expiresAt: new Date(FIXED_NOW.getTime() + HOUR_MS),
      createdByCredentialId: issued.row.id,
    });
  }
  return { credentialId: issued.row.id, token };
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
  ctx.setNow(FIXED_NOW);
  examId = await seedCourseAndExam();
}, 120_000);

afterAll(async () => {
  ctx.setNow(null);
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
    const claimRows = await auditRows(
      "candidate.binding.claim",
      rosterProfileId,
    );
    expect(claimRows).toHaveLength(1);
    // ADR-031 D2.5/D13: the shared bind/claim payload carries the profile's
    // provenance, so the default (roster) claim path stays readable and legal.
    expect(claimRows[0]!.metadata).toMatchObject({ source: "roster" });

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
    const reviewer = (
      await createAssignedUserForTest(
        ctx.db,
        ctx.org.id,
        "Admin",
        "s4b-rebind-reviewer",
      )
    ).user.id;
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

  it("rebind verifies the reviewer is an active in-org account holding CandidateBindingRebind", async () => {
    const userA = await seedUser("复核前账号");
    const userC = await seedUser("复核目标账号");
    const { profileId } = await seedProfile(null);
    const bound = await ctx.app.inject({
      method: "POST",
      url: bindingUrl(profileId, "bind"),
      payload: { userId: userA, basis: "初始绑定" },
      ...adminCookies(),
    });
    expect(bound.statusCode, bound.body).toBe(200);

    const foreignOrgId = randomUUID();
    const now = new Date();
    await ctx.db.insert(schema.organizations).values({
      id: foreignOrgId,
      name: "Reviewer Foreign Org",
      displayName: "Reviewer Foreign Org",
      slug: `s4b-reviewer-foreign-${foreignOrgId.slice(0, 8)}`,
      createdAt: now,
      updatedAt: now,
    });
    const foreignAdmin = (
      await createAssignedUserForTest(
        ctx.db,
        foreignOrgId,
        "Admin",
        "s4b-foreign-admin",
      )
    ).user;
    const disabledAdmin = (
      await createAssignedUserForTest(
        ctx.db,
        ctx.org.id,
        "Admin",
        "s4b-disabled-admin",
      )
    ).user;
    await ctx.db
      .update(schema.users)
      .set({ isActive: false })
      .where(eq(schema.users.id, disabledAdmin.id));
    const candidateReviewer = (
      await createAssignedUserForTest(
        ctx.db,
        ctx.org.id,
        "Candidate",
        "s4b-candidate-reviewer",
      )
    ).user;

    // A reviewer id that does not resolve to an active same-org account with
    // the rebind capability is the SAME 403 (no cross-org existence oracle).
    for (const reviewerId of [
      randomUUID(),
      foreignAdmin.id,
      disabledAdmin.id,
      candidateReviewer.id,
    ]) {
      const res = await ctx.app.inject({
        method: "POST",
        url: bindingUrl(profileId, "rebind"),
        payload: { userId: userC, basis: "越权复核", reviewerId },
        ...adminCookies(),
      });
      expect(res.statusCode, res.body).toBe(403);
      expect(res.json().error.code).toBe("PERMISSION_DENIED");
      expect(
        await auditRows("candidate.binding.rebind", profileId),
      ).toHaveLength(0);
      const stored = await ctx.db
        .select()
        .from(schema.candidateProfiles)
        .where(eq(schema.candidateProfiles.id, profileId));
      expect(stored[0]!.userId).toBe(userA);
    }

    const validReviewer = (
      await createAssignedUserForTest(
        ctx.db,
        ctx.org.id,
        "Admin",
        "s4b-valid-reviewer",
      )
    ).user;
    const accepted = await ctx.app.inject({
      method: "POST",
      url: bindingUrl(profileId, "rebind"),
      payload: {
        userId: userC,
        basis: "合规复核",
        reviewerId: validReviewer.id,
      },
      ...adminCookies(),
    });
    expect(accepted.statusCode, accepted.body).toBe(200);
    const rows = await auditRows("candidate.binding.rebind", profileId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.metadata).toMatchObject({
      previousUserId: userA,
      userId: userC,
      reviewerId: validReviewer.id,
    });
  });

  it("bind/claim/rebind 404 an unknown or foreign-organization target account (never 500)", async () => {
    const foreignOrgId = randomUUID();
    const now = new Date();
    await ctx.db.insert(schema.organizations).values({
      id: foreignOrgId,
      name: "Target Foreign Org",
      displayName: "Target Foreign Org",
      slug: `s4b-target-foreign-${foreignOrgId.slice(0, 8)}`,
      createdAt: now,
      updatedAt: now,
    });
    const foreignUser = await seedUser(
      "外机构目标账号",
      "Candidate",
      foreignOrgId,
    );

    for (const userId of [randomUUID(), foreignUser]) {
      const { profileId } = await seedProfile(null);
      const res = await ctx.app.inject({
        method: "POST",
        url: bindingUrl(profileId, "bind"),
        payload: { userId, basis: "绑定目标校验" },
        ...adminCookies(),
      });
      expect(res.statusCode, res.body).toBe(404);
      expect(res.json().error.code).toBe("RESOURCE_NOT_FOUND");
      expect(await auditRows("candidate.binding.bind", profileId)).toHaveLength(
        0,
      );
      const stored = await ctx.db
        .select()
        .from(schema.candidateProfiles)
        .where(eq(schema.candidateProfiles.id, profileId));
      expect(stored[0]!.userId).toBeNull();
    }

    const { profileId: claimProfileId } = await seedProfile(null);
    const claim = await ctx.app.inject({
      method: "POST",
      url: bindingUrl(claimProfileId, "claim"),
      payload: { userId: randomUUID(), basis: "认领目标校验" },
      ...adminCookies(),
    });
    expect(claim.statusCode, claim.body).toBe(404);
    expect(claim.json().error.code).toBe("RESOURCE_NOT_FOUND");

    const userA = await seedUser("更正前账号");
    const reviewer = (
      await createAssignedUserForTest(
        ctx.db,
        ctx.org.id,
        "Admin",
        "s4b-rebind-target-reviewer",
      )
    ).user.id;
    const { profileId: rebindProfileId } = await seedProfile(null);
    const bound = await ctx.app.inject({
      method: "POST",
      url: bindingUrl(rebindProfileId, "bind"),
      payload: { userId: userA, basis: "初始绑定" },
      ...adminCookies(),
    });
    expect(bound.statusCode, bound.body).toBe(200);
    const rebind = await ctx.app.inject({
      method: "POST",
      url: bindingUrl(rebindProfileId, "rebind"),
      payload: {
        userId: randomUUID(),
        basis: "更正目标校验",
        reviewerId: reviewer,
      },
      ...adminCookies(),
    });
    expect(rebind.statusCode, rebind.body).toBe(404);
    expect(rebind.json().error.code).toBe("RESOURCE_NOT_FOUND");
    expect(
      await auditRows("candidate.binding.rebind", rebindProfileId),
    ).toHaveLength(0);
    const stored = await ctx.db
      .select()
      .from(schema.candidateProfiles)
      .where(eq(schema.candidateProfiles.id, rebindProfileId));
    expect(stored[0]!.userId).toBe(userA);
  });
});

describe("provisional profile binding requires the holder's consumed ticket (ADR-031 D2.6)", () => {
  async function storedProfile(profileId: string) {
    const rows = await ctx.db
      .select()
      .from(schema.candidateProfiles)
      .where(eq(schema.candidateProfiles.id, profileId));
    return rows[0]!;
  }

  it("rejects a provisional bind with no ticket (400) and writes nothing", async () => {
    const { profileId } = await seedProfile(null, "provisional");
    const userId = await seedUser("无票绑定目标账号");

    const res = await ctx.app.inject({
      method: "POST",
      url: bindingUrl(profileId, "bind"),
      payload: { userId, basis: "无持票证明" },
      ...adminCookies(),
    });

    expect(res.statusCode, res.body).toBe(400);
    expect(res.json().error.code).toBe("VALIDATION_ERROR");
    expect((await storedProfile(profileId)).userId).toBeNull();
    expect(await auditRows("candidate.binding.bind", profileId)).toHaveLength(
      0,
    );
  });

  it("returns the SAME 409 for unknown, unconsumed, session-less and foreign-profile tickets", async () => {
    const userId = await seedUser("持票核验目标账号");
    const otherProfile = await seedProfile(null, "provisional");

    const cases: Array<{
      label: string;
      profileId: string;
      token: string;
    }> = [];

    {
      const { profileId } = await seedProfile(null, "provisional");
      cases.push({
        label: "unknown ticket",
        profileId,
        token: `ticket-${randomUUID()}`,
      });
    }
    {
      const { profileId } = await seedProfile(null, "provisional");
      const ticket = await seedTicket({ consumed: false });
      cases.push({
        label: "unconsumed ticket",
        profileId,
        token: ticket.token,
      });
    }
    {
      const { profileId } = await seedProfile(null, "provisional");
      const ticket = await seedTicket({ consumed: true });
      cases.push({
        label: "consumed ticket without a session",
        profileId,
        token: ticket.token,
      });
    }
    {
      const { profileId } = await seedProfile(null, "provisional");
      const ticket = await seedTicket({
        consumed: true,
        sessionProfileId: otherProfile.profileId,
      });
      cases.push({
        label: "consumed ticket of another profile",
        profileId,
        token: ticket.token,
      });
    }

    const bodies: string[] = [];
    for (const testCase of cases) {
      const res = await ctx.app.inject({
        method: "POST",
        url: bindingUrl(testCase.profileId, "bind"),
        payload: {
          userId,
          basis: testCase.label,
          token: testCase.token,
        },
        ...adminCookies(),
      });
      expect(res.statusCode, `${testCase.label}: ${res.body}`).toBe(409);
      expect(res.json().error.code, testCase.label).toBe("RESOURCE_CONFLICT");
      bodies.push(res.json().error.message);
      // Fail-closed: no binding and no ledger row on any mismatch.
      expect((await storedProfile(testCase.profileId)).userId).toBeNull();
      expect(
        await auditRows("candidate.binding.bind", testCase.profileId),
      ).toHaveLength(0);
    }
    // "同形" (D2.6): every mismatch is indistinguishable.
    expect(new Set(bodies).size).toBe(1);
  });

  it("binds a provisional profile with its consumed ticket and audits the credential evidence", async () => {
    const { profileId } = await seedProfile(null, "provisional");
    const userId = await seedUser("持票绑定目标账号");
    const ticket = await seedTicket({
      consumed: true,
      sessionProfileId: profileId,
    });

    const res = await ctx.app.inject({
      method: "POST",
      url: bindingUrl(profileId, "bind"),
      payload: { userId, basis: "持已消费票据核验", token: ticket.token },
      ...adminCookies(),
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({
      candidateProfileId: profileId,
      userId,
      source: "provisional",
    });
    expect((await storedProfile(profileId)).userId).toBe(userId);

    const rows = await auditRows("candidate.binding.bind", profileId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.metadata).toMatchObject({
      candidateProfileId: profileId,
      userId,
      basis: "持已消费票据核验",
      source: "provisional",
      credentialId: ticket.credentialId,
    });
    // D12: the ticket plaintext and digest never enter the audit ledger.
    expect(rows[0]!.metadata).not.toHaveProperty("token");
    expect(rows[0]!.metadata).not.toHaveProperty("tokenDigest");

    // D2.6 monotonicity: BOUND(A) → BOUND(B) stays refused on the ordinary
    // path, even when the same consumed ticket is presented again.
    const userB = await seedUser("第二次绑定目标账号");
    const again = await ctx.app.inject({
      method: "POST",
      url: bindingUrl(profileId, "bind"),
      payload: {
        userId: userB,
        basis: "重复绑定",
        token: ticket.token,
      },
      ...adminCookies(),
    });
    expect(again.statusCode, again.body).toBe(409);
    expect((await storedProfile(profileId)).userId).toBe(userId);
    expect(await auditRows("candidate.binding.bind", profileId)).toHaveLength(
      1,
    );
  });

  it("rejects two provisional profiles binding to the same account (CANDIDATE_IDENTITY_CONFLICT)", async () => {
    const userId = await seedUser("被两个临时档案争用的账号");
    const { profileId: profileA } = await seedProfile(null, "provisional");
    const { profileId: profileB } = await seedProfile(null, "provisional");
    const ticketA = await seedTicket({
      consumed: true,
      sessionProfileId: profileA,
    });
    const ticketB = await seedTicket({
      consumed: true,
      sessionProfileId: profileB,
    });

    const first = await ctx.app.inject({
      method: "POST",
      url: bindingUrl(profileA, "bind"),
      payload: {
        userId,
        basis: "第一个临时档案持票绑定",
        token: ticketA.token,
      },
      ...adminCookies(),
    });
    expect(first.statusCode, first.body).toBe(200);

    const second = await ctx.app.inject({
      method: "POST",
      url: bindingUrl(profileB, "bind"),
      payload: {
        userId,
        basis: "第二个临时档案持票绑定",
        token: ticketB.token,
      },
      ...adminCookies(),
    });
    expect(second.statusCode, second.body).toBe(409);
    expect(second.json().error.code).toBe("CANDIDATE_IDENTITY_CONFLICT");
    // Never merge profiles: the rejected profile stays anonymous.
    expect((await storedProfile(profileB)).userId).toBeNull();
    expect(await auditRows("candidate.binding.bind", profileB)).toHaveLength(0);
  });

  it("claim remains roster-only: a provisional profile is never claimed", async () => {
    const { profileId } = await seedProfile(null, "provisional");
    const userId = await seedUser("认领临时档案的账号");
    const ticket = await seedTicket({
      consumed: true,
      sessionProfileId: profileId,
    });

    const res = await ctx.app.inject({
      method: "POST",
      url: bindingUrl(profileId, "claim"),
      payload: { userId, basis: "尝试认领临时档案", token: ticket.token },
      ...adminCookies(),
    });
    expect(res.statusCode, res.body).toBe(409);
    expect((await storedProfile(profileId)).userId).toBeNull();
    expect(await auditRows("candidate.binding.claim", profileId)).toHaveLength(
      0,
    );
  });
});
